"""备份恢复里的文件部分：对象存储（部署里是 RustFS）的一个桶，经 S3 接口整桶导出成 tar、再导回去。

    python -m knowwork_server.ops.objects export > files.tar     桶里全部对象打成 tar 写到标准输出
    python -m knowwork_server.ops.objects import < files.tar     从标准输入读 tar，写回桶（没有桶先建），按索引核对
    python -m knowwork_server.ops.objects size                   只数桶里一共多少字节（备份前估要多大地方）

为什么经 S3 接口、不直接打包 RustFS 的数据卷：纠删码的分片与元数据文件在写入中途拷会对不上，S3 接口拿到的每个对象都是完整的。
不用停机；部署里由 deploy/backup.sh、restore.sh 借 worker 的配置起临时容器调（同一套 KNOWWORK_S3_* 配置）。

- tar 成员：`objects/<对象键>`（PAX 格式，长键、中文键都行），最后一个成员是索引 `index.json`（每个对象的键、大小、sha256）；
- 导回时边写边算 sha256，读完和索引逐个比：内容改过、少了、多了、没有索引都报错；最后再列一遍桶，确认索引里的都在、大小对；
- 大文件不整个进内存：导出按块从 S3 读、按块写进 tar，导回经 upload_fileobj 分块上传。
"""

import hashlib
import io
import json
import sys
import tarfile
from dataclasses import dataclass
from typing import Any, BinaryIO

from pydantic import SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict

from ..skills.blobstore import make_s3_client

PREFIX = "objects/"
INDEX_NAME = "index.json"
INDEX_VERSION = 1


class ObjectsError(Exception):
    """导出导入失败（给人看的原因）。"""


@dataclass(frozen=True)
class Summary:
    count: int
    bytes: int


class _Hashing:
    """边读边算 sha256、数字节：导出时包着 S3 的响应体，导回时包着 tar 成员。"""

    def __init__(self, raw: Any) -> None:
        self._raw = raw
        self.digest = hashlib.sha256()
        self.size = 0

    def read(self, size: int = -1) -> bytes:
        data = self._raw.read(size)
        self.digest.update(data)
        self.size += len(data)
        return data


def _listing(client: Any, bucket: str) -> list[tuple[str, int]]:
    found = []
    for page in client.get_paginator("list_objects_v2").paginate(Bucket=bucket):
        found.extend((item["Key"], int(item["Size"])) for item in page.get("Contents", []))
    return found


def bucket_size(client: Any, bucket: str) -> Summary:
    """只列不读：桶里对象的个数与总字节数。"""
    listing = _listing(client, bucket)
    return Summary(count=len(listing), bytes=sum(size for _, size in listing))


def export_objects(client: Any, bucket: str, out: BinaryIO) -> Summary:
    """桶里全部对象写成 tar（最后附索引）。导出过程中对象被删掉的报错，重跑一遍即可。"""
    index = []
    with tarfile.open(fileobj=out, mode="w|", format=tarfile.PAX_FORMAT) as tar:
        for key, size in _listing(client, bucket):
            body = _Hashing(client.get_object(Bucket=bucket, Key=key)["Body"])
            info = tarfile.TarInfo(PREFIX + key)
            info.size = size
            info.mode = 0o600
            try:
                tar.addfile(info, body)
            except OSError as error:  # 读到的比列表里写的少：tarfile 先报「数据不够」
                raise ObjectsError(f"对象 {key} 没读全：导出期间被改过或删了，重跑一遍") from error
            if body.size != size:
                raise ObjectsError(f"对象 {key} 读到 {body.size} 字节，列表里写的是 {size}：导出期间被改过，重跑一遍")
            index.append({"key": key, "size": size, "sha256": body.digest.hexdigest()})
        data = json.dumps({"version": INDEX_VERSION, "bucket": bucket, "objects": index}, ensure_ascii=False).encode()
        info = tarfile.TarInfo(INDEX_NAME)
        info.size = len(data)
        info.mode = 0o600
        tar.addfile(info, io.BytesIO(data))
    return Summary(count=len(index), bytes=sum(item["size"] for item in index))


def _ensure_bucket(client: Any, bucket: str) -> None:
    from botocore.exceptions import ClientError

    try:
        client.head_bucket(Bucket=bucket)
    except ClientError as error:
        if str(error.response.get("Error", {}).get("Code")) not in ("404", "NoSuchBucket", "NotFound"):
            raise ObjectsError(f"对象存储不可用：{error}") from error
        client.create_bucket(Bucket=bucket)


def import_objects(client: Any, bucket: str, source: BinaryIO) -> Summary:
    """读 tar、逐个写回桶，最后按索引核对。同名对象覆盖（恢复中途失败可以重跑）。"""
    _ensure_bucket(client, bucket)
    written: dict[str, tuple[int, str]] = {}
    index = None
    with tarfile.open(fileobj=source, mode="r|") as tar:
        for member in tar:
            if member.name == INDEX_NAME:
                index = json.loads(tar.extractfile(member).read())
                continue
            if not member.isfile() or not member.name.startswith(PREFIX) or len(member.name) == len(PREFIX):
                raise ObjectsError(f"备份里有不认识的成员：{member.name}")
            key = member.name[len(PREFIX):]
            body = _Hashing(tar.extractfile(member))
            client.upload_fileobj(body, Bucket=bucket, Key=key)
            written[key] = (body.size, body.digest.hexdigest())
    if index is None:
        raise ObjectsError("备份里没有索引（index.json）：文件不完整，换一份备份")
    _check(index, written)
    _check_listing(index, dict(_listing(client, bucket)))
    return Summary(count=len(written), bytes=sum(size for size, _ in written.values()))


def _check(index: dict[str, Any], written: dict[str, tuple[int, str]]) -> None:
    expected = {item["key"]: (item["size"], item["sha256"]) for item in index.get("objects", [])}
    missing = sorted(set(expected) - set(written))
    if missing:
        raise ObjectsError(f"备份里缺 {len(missing)} 个对象（例如 {missing[0]}）：文件不完整")
    extra = sorted(set(written) - set(expected))
    if extra:
        raise ObjectsError(f"备份里多出 {len(extra)} 个索引里没有的对象（例如 {extra[0]}）")
    bad = sorted(key for key, value in written.items() if value != expected[key])
    if bad:
        raise ObjectsError(f"{len(bad)} 个对象的大小或 sha256 和索引对不上（例如 {bad[0]}）：备份文件损坏")


def _check_listing(index: dict[str, Any], listing: dict[str, int]) -> None:
    lost = [item["key"] for item in index.get("objects", []) if listing.get(item["key"]) != item["size"]]
    if lost:
        raise ObjectsError(f"写回以后桶里有 {len(lost)} 个对象不在或大小不对（例如 {lost[0]}）")


class ObjectsSettings(BaseSettings):
    """只读 S3 这几项（和业务服务同名）：恢复时 api 还没起、别的配置不全，也能跑。"""

    model_config = SettingsConfigDict(env_prefix="KNOWWORK_S3_", extra="ignore", hide_input_in_errors=True)

    endpoint_url: str = ""
    bucket: str = "knowwork"
    access_key: SecretStr = SecretStr("")
    secret_key: SecretStr = SecretStr("")


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if args not in (["export"], ["import"], ["size"]):
        print("用法：python -m knowwork_server.ops.objects export|import|size（tar 走标准输出或标准输入）", file=sys.stderr)
        return 2
    settings = ObjectsSettings()
    if not settings.endpoint_url:
        print("没有配置对象存储（KNOWWORK_S3_ENDPOINT_URL）：只有用 S3 兼容存储的部署才用得上", file=sys.stderr)
        return 2
    client = make_s3_client(endpoint_url=settings.endpoint_url, access_key=settings.access_key.get_secret_value(),
                            secret_key=settings.secret_key.get_secret_value())
    try:
        if args == ["size"]:
            print(bucket_size(client, settings.bucket).bytes)
        elif args == ["export"]:
            summary = export_objects(client, settings.bucket, sys.stdout.buffer)
            print(f"导出对象 {summary.count} 个，共 {summary.bytes} 字节", file=sys.stderr)
        else:
            summary = import_objects(client, settings.bucket, sys.stdin.buffer)
            print(f"写回对象 {summary.count} 个，共 {summary.bytes} 字节，和索引逐个核对过", file=sys.stderr)
    except ObjectsError as error:
        print(f"失败：{error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
