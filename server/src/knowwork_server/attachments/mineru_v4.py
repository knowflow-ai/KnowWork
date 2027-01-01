"""自部署 MinerU 4.5.8 的 Tasks 接口。地址由管理员配置，回执只能引用同一服务的本次文件。"""

import asyncio
import io
import json
import logging
import re
import zipfile
import zlib
from dataclasses import dataclass

import httpx

from .mineru import (
    MinerUError,
    MinerUOptions,
    MinerUResult,
    bad_protocol,
    corrupt,
    task_failure,
    timed_out,
    unavailable,
    unsupported,
)

log = logging.getLogger(__name__)

VERSION = "4.5.8"
TIERS = ("flash", "basic", "standard", "advanced")
# 官方省略 tier 时优先 Standard，所以默认 Advanced 必须随创建任务显式提交。
DEFAULT_TIER = "advanced"
NATIVE = frozenset({"doc", "docx", "ppt", "pptx", "xls", "xlsx", "csv"})
MAX_ZIP = 256 << 20
MAX_UNPACKED = 512 << 20


@dataclass(frozen=True)
class Capabilities:
    version: str
    tiers: tuple[str, ...]


async def discover(http: httpx.AsyncClient, base_url: str, headers: dict | None = None) -> Capabilities | None:
    """旧服务没有 v1。只根据健康接口的发布版本识别，OpenAPI info.version 是协议号。"""
    async def get(path: str):
        return await http.get(base_url.rstrip("/") + path, headers=headers, timeout=10, follow_redirects=False)

    health = await get("/v1/health")
    if health.status_code in (404, 405):
        return None
    _check(health)
    try:
        body = health.json()
        if not isinstance(body, dict) or not isinstance(body.get("version"), str):
            return None
        version = body["version"]
        if version.startswith("3."):
            return None
        if version != VERSION:
            raise MinerUError("parser_protocol", "该解析服务版本未经验证，请使用 MinerU 4.5.8 或 3.x", retryable=False)
        if body.get("status") != "ok":
            raise unavailable()
        response = await get("/v1/tiers")
        _check(response)
        available = {item["id"] for item in response.json()["data"]}
        tiers = tuple(t for t in TIERS if t in available)
        if not tiers:
            raise bad_protocol()
        return Capabilities(version, tiers)
    except (ValueError, TypeError, KeyError) as error:
        raise bad_protocol() from error


def _failure(error: object) -> MinerUError:
    """HTTP 错误与任务内的逐文件错误采用相同的 ErrorDetail。只在明确不支持时才走兼容转换。"""
    if not isinstance(error, dict):
        return bad_protocol()
    code = error.get("code")
    if code in ("file_type_unsupported", "format_not_supported"):
        return unsupported()
    if code in ("file_encrypted", "file_corrupted"):
        return corrupt()
    if code == "file_too_large":
        return MinerUError("too_large", "文件超过解析服务的大小限制", retryable=False)
    if code in ("parse_timeout", "parse_wait_timeout", "upstream_timeout"):
        return timed_out()
    if (code in ("quality_tier_unavailable", "tier_mismatch", "tier_unsupported_for_file_type",
                 "tier_unsupported_for_remote") or error.get("param") == "tier"):
        return MinerUError("parser_tier", "解析服务未开放所选档位，请重新测试连接并选择可用档位", retryable=False)
    if code == "invalid_api_key":
        return MinerUError("parser_auth", "解析服务要求令牌，或令牌不对", retryable=False)
    # Router 在后端重启、任务记录丢失时返回逐文件错误，需要重新建任务。
    if code in ("upstream_task_lost", "upstream_unavailable", "worker_restarted", "worker_not_found",
                "job_not_found", "upload_expired", "upload_not_found", "rate_limit_exceeded",
                "engine_unavailable", "engine_dead", "internal_error"):
        return unavailable()
    if code == "parse_failed":
        message = str(error.get("message", ""))
        if message.lower().startswith("unsupported file type:"):
            return unsupported()
        return task_failure(error)
    return bad_protocol()


def _check(response: httpx.Response) -> None:
    status = response.status_code
    if response.is_success:
        return
    if status in (401, 403):
        raise _failure({"code": "invalid_api_key"})
    if status == 429 or status >= 500:
        raise unavailable()
    if status == 413:
        raise _failure({"code": "file_too_large"})
    if status == 415:
        raise unsupported()
    if response.is_stream_consumed:
        try:
            payload = response.json()
        except ValueError:
            raise bad_protocol() from None
        if isinstance(payload, dict) and "error" in payload:
            raise _failure(payload["error"])
    raise bad_protocol()


def _identifier(value: object) -> str:
    if not isinstance(value, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,160}", value):
        raise bad_protocol()
    return value


def _file(payload: dict) -> dict:
    if not isinstance(payload, dict) or not isinstance(payload.get("files"), list) or len(payload["files"]) != 1:
        raise bad_protocol()
    item = payload["files"][0]
    if not isinstance(item, dict):
        raise bad_protocol()
    return item


def _unpack(data: bytes, layout: bool) -> MinerUResult:
    """只在内存里读取需要的文件，不解压到文件系统。"""
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        entries = archive.infolist()
        if len(entries) > 10000 or sum(item.file_size for item in entries) > MAX_UNPACKED:
            raise bad_protocol()
        names = {item.filename for item in entries}
        if len(names) != len(entries):
            raise bad_protocol()
        markdown = archive.read("markdown.md").decode("utf-8")
        middle = json.loads(archive.read("middle_json.json")) if layout else None
        images = {}
        if layout:
            # 附件、知识库都直接使用页面和块。错误回执在协议层处理，避免任务中途抛 KeyError。
            if not isinstance(middle, dict) or not isinstance(middle.get("pages"), list):
                raise bad_protocol()
            for page in middle["pages"]:
                if not isinstance(page, dict) or not isinstance(page.get("blocks"), list):
                    raise bad_protocol()
                if any(not isinstance(block, dict) or not isinstance(block.get("type"), str)
                       for block in page["blocks"]):
                    raise bad_protocol()
            for name in names:
                if re.fullmatch(r"images/[^./\\][^/\\]*", name):
                    images[name.removeprefix("images/")] = archive.read(name)
        return MinerUResult(markdown=markdown, middle=middle, images=images)


class MinerU45Client:
    native_formats = NATIVE | {"pdf"}
    version = VERSION

    def __init__(self, http: httpx.AsyncClient, options: MinerUOptions, tier: str = DEFAULT_TIER, *,
                 tiers: tuple[str, ...] = TIERS) -> None:
        self._http = http
        self._options = options
        self._tier = tier
        self._tiers = tiers

    def _link(self, url: str, path: str) -> httpx.URL:
        # 只允许官方同源上传和下载路径，拒绝向其他域名、端口或任务转发原件和令牌。
        expected = self._http.base_url.join(path)
        if not isinstance(url, str) or self._http.base_url.join(url) != expected:
            raise bad_protocol()
        return expected

    async def parse(self, filename: str, data: bytes, mime: str) -> str:
        return (await self.parse_full(filename, data, mime, layout=False)).markdown

    async def parse_full(self, filename: str, data: bytes, mime: str, *, layout: bool = True,
                         image_analysis: bool | None = None) -> MinerUResult:
        try:
            async with asyncio.timeout(self._options.parse_timeout_seconds):
                result = await self._submit(filename, data)
                return await asyncio.to_thread(_unpack, result, layout)
        except (TimeoutError, httpx.TimeoutException) as error:
            raise timed_out() from error
        except httpx.TransportError as error:
            raise unavailable() from error
        except (ValueError, KeyError, TypeError, httpx.InvalidURL, zipfile.BadZipFile, zlib.error, AttributeError, RuntimeError) as error:
            raise bad_protocol() from error

    async def _submit(self, filename: str, data: bytes) -> bytes:
        payload: dict[str, object] = {"files": [{"file_name": filename, "bytes": len(data)}]}
        if filename.rsplit(".", 1)[-1].lower() in NATIVE:
            payload["tier"] = "flash"
        elif self._tier != "auto":
            if self._tier not in self._tiers:
                raise _failure({"code": "quality_tier_unavailable"})
            payload["tier"] = self._tier
        response = await self._http.post("v1/tasks", json=payload, follow_redirects=False)
        _check(response)
        created = response.json()
        item = _file(created)
        task = _identifier(created["task_id"])
        file_id = _identifier(item["file_id"])
        upload = item.get("upload")
        if item.get("file_name") != filename:
            raise bad_protocol()
        try:
            item = await self._wait(task, file_id, filename, upload, data)
        except (asyncio.CancelledError, httpx.TransportError):
            # 已拿到回执才有可取消的任务。远端清理失败不能覆盖原始超时或取消信号。
            try:
                async with asyncio.timeout(2):
                    await self._http.post(f"v1/tasks/{task}/cancel", follow_redirects=False)
            except (TimeoutError, httpx.HTTPError):
                log.warning("无法确认远端解析任务是否取消")
            raise
        url = self._link(item["result_url"], f"v1/files/{file_id}/content")
        async with self._http.stream("GET", url, follow_redirects=False) as response:
            _check(response)
            result = bytearray()
            async for chunk in response.aiter_bytes():
                if len(result) + len(chunk) > MAX_ZIP:
                    raise bad_protocol()
                result.extend(chunk)
            return bytes(result)

    async def _wait(self, task: str, file_id: str, filename: str, upload: object, data: bytes) -> dict:
        if upload is not None:
            if not isinstance(upload, dict):
                raise bad_protocol()
            url = self._link(upload["url"], f"v1/tasks/{task}/uploads/{file_id}")
            if not isinstance(upload.get("headers"), dict):
                raise bad_protocol()
            headers = {k.lower(): v for k, v in upload["headers"].items()}
            if headers != {"content-type": "application/octet-stream"}:
                raise bad_protocol()
            _check(await self._http.put(url, content=data, headers=headers, follow_redirects=False))
        delay = self._options.poll_interval_seconds
        while True:
            response = await self._http.get(f"v1/tasks/{task}", follow_redirects=False)
            _check(response)
            state = response.json()
            item = _file(state)
            if state["task_id"] != task or item["file_id"] != file_id or item.get("file_name") != filename:
                raise bad_protocol()
            if item["status"] == "completed":
                details = item.get("parse") or {}
                if details.get("parser_version") not in (None, VERSION):
                    raise bad_protocol()
                expected = "flash" if filename.rsplit(".", 1)[-1].lower() in NATIVE else self._tier
                if expected != "auto" and details.get("tier", expected) != expected:
                    raise _failure({"code": "tier_mismatch"})
                return item
            if state["status"] in ("failed", "canceled", "partial") or item["status"] in ("failed", "canceled"):
                raise _failure(item.get("error") or state.get("error"))
            if item["status"] not in ("pending", "running", "waiting-file"):
                raise bad_protocol()
            await asyncio.sleep(delay)
            delay = min(delay * 1.5, self._options.poll_max_interval_seconds)
