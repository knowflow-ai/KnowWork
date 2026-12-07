"""备份恢复里的文件部分（ops/objects.py）：桶里全部对象经 S3 接口导出成 tar（带索引），再导回另一个桶；导回时按索引核对
每个对象的大小与 sha256、再列一遍桶对条数；tar 被改过、缺了对象、索引对不上都报错。"""

import hashlib
import io
import json
import tarfile

import pytest
from botocore.exceptions import ClientError

from knowwork_server.ops.objects import INDEX_NAME, ObjectsError, bucket_size, export_objects, import_objects, main


class Paginator:
    def __init__(self, s3: "FakeS3") -> None:
        self.s3 = s3

    def paginate(self, Bucket: str, **_: object):
        keys = sorted(self.s3.buckets[Bucket])
        for at in range(0, len(keys), 2):  # 每页两个：测分页
            yield {"Contents": [{"Key": key, "Size": len(self.s3.buckets[Bucket][key])} for key in keys[at:at + 2]]}
        if not keys:
            yield {}


class FakeS3:
    """内存里的 S3：只实现导出导入用到的几个调用（参数名照 boto3）。"""

    def __init__(self, **buckets: dict[str, bytes]) -> None:
        self.buckets = {name: dict(objects) for name, objects in buckets.items()}

    def head_bucket(self, Bucket: str) -> None:
        if Bucket not in self.buckets:
            raise ClientError({"Error": {"Code": "404"}}, "HeadBucket")

    def create_bucket(self, Bucket: str) -> None:
        self.buckets.setdefault(Bucket, {})

    def get_paginator(self, name: str) -> Paginator:
        assert name == "list_objects_v2"
        return Paginator(self)

    def get_object(self, Bucket: str, Key: str) -> dict:
        return {"Body": io.BytesIO(self.buckets[Bucket][Key])}

    def upload_fileobj(self, Fileobj, Bucket: str, Key: str) -> None:
        self.buckets[Bucket][Key] = Fileobj.read()


OBJECTS = {
    "sha256/ab/cdef": b"skill package",
    "session-files/ws_1/c_1/report.pdf": b"%PDF-1.7 " + bytes(range(256)) * 300,  # 七十多 KB：跨多次读
    "library/ws_1/kb_1/文档.docx": b"",  # 空文件、中文键
    "plugins/" + "x" * 150: b"long key",  # 超过 tar 老格式 100 字符的名字
}


def exported(source: FakeS3) -> bytes:
    out = io.BytesIO()
    summary = export_objects(source, "knowwork", out)
    assert (summary.count, summary.bytes) == (len(OBJECTS), sum(map(len, OBJECTS.values())))
    return out.getvalue()


def test_every_object_goes_out_and_comes_back_byte_for_byte():
    archive = exported(FakeS3(knowwork=OBJECTS))
    target = FakeS3()
    summary = import_objects(target, "knowwork", io.BytesIO(archive))
    assert target.buckets["knowwork"] == OBJECTS, "空桶先建出来，对象原样写回"
    assert (summary.count, summary.bytes) == (len(OBJECTS), sum(map(len, OBJECTS.values())))


def test_the_archive_ends_with_an_index_of_sizes_and_hashes():
    with tarfile.open(fileobj=io.BytesIO(exported(FakeS3(knowwork=OBJECTS))), mode="r:") as tar:
        names = tar.getnames()
        index = json.loads(tar.extractfile(INDEX_NAME).read())
    assert names[-1] == INDEX_NAME and len(names) == len(OBJECTS) + 1
    assert {item["key"]: (item["size"], item["sha256"]) for item in index["objects"]} == \
        {key: (len(data), hashlib.sha256(data).hexdigest()) for key, data in OBJECTS.items()}


def test_an_empty_bucket_still_makes_a_valid_archive():
    archive = io.BytesIO()
    assert export_objects(FakeS3(knowwork={}), "knowwork", archive).count == 0
    target = FakeS3()
    assert import_objects(target, "knowwork", io.BytesIO(archive.getvalue())).count == 0
    assert target.buckets == {"knowwork": {}}


def rebuilt(archive: bytes, change) -> bytes:
    """按原样重打一份 tar，change(名字, 内容) 返回新内容（None 表示去掉这个成员）。"""
    out = io.BytesIO()
    with tarfile.open(fileobj=io.BytesIO(archive), mode="r:") as source, \
            tarfile.open(fileobj=out, mode="w:", format=tarfile.PAX_FORMAT) as target:
        for member in source.getmembers():
            data = change(member.name, source.extractfile(member).read())
            if data is not None:
                info = tarfile.TarInfo(member.name)
                info.size = len(data)
                target.addfile(info, io.BytesIO(data))
    return out.getvalue()


@pytest.mark.parametrize(("case", "change", "message"), [
    ("改了内容", lambda name, data: data[:-1] + b"!" if name.endswith("cdef") else data, "sha256"),
    ("少了对象", lambda name, data: None if name.endswith("cdef") else data, "缺"),
    ("没有索引", lambda name, data: None if name == INDEX_NAME else data, "索引"),
])
def test_a_damaged_archive_is_refused(case, change, message):
    archive = rebuilt(exported(FakeS3(knowwork=OBJECTS)), change)
    with pytest.raises(ObjectsError, match=message):
        import_objects(FakeS3(), "knowwork", io.BytesIO(archive))


def test_members_outside_the_objects_folder_are_refused():
    archive = rebuilt(exported(FakeS3(knowwork=OBJECTS)), lambda name, data: data)
    out = io.BytesIO(archive[:-1024])  # 去掉结尾的两个空块，接着补一个怪成员
    with tarfile.open(fileobj=out, mode="a:", format=tarfile.PAX_FORMAT) as tar:
        info = tarfile.TarInfo("../etc/passwd")
        info.size = 1
        tar.addfile(info, io.BytesIO(b"x"))
    with pytest.raises(ObjectsError, match="不认识的成员"):
        import_objects(FakeS3(), "knowwork", io.BytesIO(out.getvalue()))


def test_the_command_line_reads_the_s3_settings_from_the_environment(monkeypatch, capsysbinary):
    source = FakeS3(files=OBJECTS)
    made = []

    def client(**kwargs):
        made.append(kwargs)
        return source

    monkeypatch.setattr("knowwork_server.ops.objects.make_s3_client", client)
    for key, value in {"ENDPOINT_URL": "http://rustfs:9000", "BUCKET": "files", "ACCESS_KEY": "ak",
                       "SECRET_KEY": "sk"}.items():
        monkeypatch.setenv(f"KNOWWORK_S3_{key}", value)
    assert main(["export"]) == 0
    out, err = capsysbinary.readouterr()
    assert made == [{"endpoint_url": "http://rustfs:9000", "access_key": "ak", "secret_key": "sk"}]
    assert "4 个" in err.decode()
    with tarfile.open(fileobj=io.BytesIO(out), mode="r:") as tar:
        assert len(tar.getnames()) == len(OBJECTS) + 1


def test_the_command_line_needs_an_s3_endpoint(monkeypatch, capsys):
    monkeypatch.delenv("KNOWWORK_S3_ENDPOINT_URL", raising=False)
    assert main(["export"]) == 2
    assert "KNOWWORK_S3_ENDPOINT_URL" in capsys.readouterr().err


def test_the_size_of_a_bucket_is_counted_without_reading_the_objects(monkeypatch, capsys):
    source = FakeS3(knowwork=OBJECTS)
    summary = bucket_size(source, "knowwork")
    assert (summary.count, summary.bytes) == (len(OBJECTS), sum(map(len, OBJECTS.values())))
    monkeypatch.setattr("knowwork_server.ops.objects.make_s3_client", lambda **_: source)
    for key, value in {"ENDPOINT_URL": "http://rustfs:9000", "BUCKET": "knowwork", "ACCESS_KEY": "a", "SECRET_KEY": "s"}.items():
        monkeypatch.setenv(f"KNOWWORK_S3_{key}", value)
    assert main(["size"]) == 0
    assert capsys.readouterr().out.strip() == str(sum(map(len, OBJECTS.values()))), "标准输出只有字节数，脚本直接拿去算"
