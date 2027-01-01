"""4.5.8 自部署单文件任务合同，覆盖带前缀的网关与原件直传。"""

import io
import json
import zipfile

import httpx
import pytest

from knowwork_server.attachments.mineru import MinerUError, MinerUOptions
from knowwork_server.attachments.mineru_v4 import MinerU45Client, discover

pytestmark = pytest.mark.anyio
ROOT = "https://parser.test/prefix/"
UPLOAD = ROOT + "v1/tasks/job_a/uploads/file-b"
RESULT = ROOT + "v1/files/file-b/content"


def package():
    data = io.BytesIO()
    with zipfile.ZipFile(data, "w") as z:
        z.writestr("markdown.md", "# 报告")
        z.writestr("middle_json.json", json.dumps({"pages": [{"page_idx": 0, "blocks": []}]}))
        z.writestr("images/plot.jpg", b"picture")
        z.writestr("images/../secret.jpg", b"no")
    return data.getvalue()


@pytest.mark.parametrize(("name", "tier"), [("旧版.PPT", "flash"), ("扫描.pdf", "advanced"), ("旧.xls", "flash")])
async def test_submit_original_and_read_zip(name, tier):
    seen = []
    item = {"file_id": "file-b", "file_name": name}
    payload = {"task_id": "job_a", "files": [item]}

    def handler(request):
        assert request.headers["authorization"] == "Bearer key"
        seen.append(request.method)
        if request.method == "POST":
            assert str(request.url) == ROOT + "v1/tasks"
            assert json.loads(request.content) == {"files": [{"bytes": 3, "file_name": name}], "tier": tier}
            item.update(status="waiting-file", upload={"url": UPLOAD,
                                                      "headers": {"Content-Type": "application/octet-stream"}})
            return httpx.Response(202, json=payload)
        if request.method == "PUT":
            assert str(request.url) == UPLOAD and request.content == b"raw"
            return httpx.Response(200)
        if str(request.url) == RESULT:
            return httpx.Response(200, content=package())
        assert str(request.url) == ROOT + "v1/tasks/job_a"
        status = "running" if len(seen) == 3 else "completed"
        item.update(status=status, result_url=RESULT)
        return httpx.Response(200, json={**payload, "status": status})

    async with httpx.AsyncClient(base_url=ROOT, transport=httpx.MockTransport(handler),
                                 headers={"Authorization": "Bearer key"}) as http:
        client = MinerU45Client(http, MinerUOptions(poll_interval_seconds=0), "advanced")
        result = await client.parse_full(name, b"raw", "application/octet-stream")
        assert result.images == {"plot.jpg": b"picture"}
        assert result.markdown == "# 报告" and len(result.middle["pages"]) == 1
        assert seen == ["POST", "PUT", "GET", "GET", "GET"]


@pytest.mark.parametrize("url", ["https://elsewhere.test/upload", ROOT + "v1/tasks/other/uploads/file-b"])
async def test_reject_untrusted_upload(url):
    def handler(request):
        assert request.method == "POST"
        return httpx.Response(202, json={"task_id": "job_a", "files": [{
            "file_id": "file-b", "file_name": "a.doc", "upload": {"url": url, "headers": {}},
        }]})

    async with httpx.AsyncClient(base_url=ROOT, transport=httpx.MockTransport(handler)) as http:
        with pytest.raises(MinerUError) as error:
            await MinerU45Client(http, MinerUOptions()).parse("a.doc", b"raw", "application/msword")
        assert error.value.code == "parser_protocol"


async def test_never_assume_every_v1_server_is_supported():
    async with httpx.AsyncClient(transport=httpx.MockTransport(
            lambda r: httpx.Response(200, json={"version": "4.0.0", "status": "ok"}))) as http:
        with pytest.raises(MinerUError, match="未经验证"):
            await discover(http, ROOT)


@pytest.mark.parametrize(("code", "expected", "retry"), [
    ("file_type_unsupported", "unsupported_format", False),
    ("file_corrupted", "file_corrupt", False),
    ("file_encrypted", "file_corrupt", False),
    ("file_too_large", "too_large", False),
    ("parse_timeout", "timeout", True),
    ("engine_unavailable", "service_unavailable", True),
    ("upstream_task_lost", "service_unavailable", True),
    ("upstream_timeout", "timeout", True),
    ("worker_restarted", "service_unavailable", True),
    ("quality_tier_unavailable", "parser_tier", False),
])
async def test_native_file_error_codes(code, expected, retry):
    item = {"file_name": "x.doc", "file_id": "file-x"}

    def handler(request):
        if request.method == "POST":
            return httpx.Response(202, json={"task_id": "job_1", "files": [item]})
        return httpx.Response(200, json={"task_id": "job_1", "status": "failed",
                                         "files": [{**item, "status": "failed", "error": {"code": code}}]})

    async with httpx.AsyncClient(base_url=ROOT, transport=httpx.MockTransport(handler)) as http:
        with pytest.raises(MinerUError) as error:
            await MinerU45Client(http, MinerUOptions()).parse("x.doc", b"test", "application/msword")
        assert (error.value.code, error.value.retryable) == (expected, retry)


async def test_router_tier_error_is_not_an_invalid_file():
    def handler(request):
        return httpx.Response(400, json={"error": {"code": "invalid_request", "param": "tier",
                                                   "message": "Tier 'advanced' is not available"}})

    async with httpx.AsyncClient(base_url=ROOT, transport=httpx.MockTransport(handler)) as http:
        with pytest.raises(MinerUError, match="档位") as error:
            await MinerU45Client(http, MinerUOptions(), "advanced").parse("x.pdf", b"pdf", "application/pdf")
        assert not error.value.retryable


async def test_poll_timeout_requests_remote_cancel_with_original_prefix():
    calls = []

    def handler(request):
        calls.append((request.method, request.url.path))
        if request.url.path.endswith("/cancel"):
            return httpx.Response(409)
        if request.method == "GET":
            raise httpx.ReadTimeout("等结果超时")
        return httpx.Response(202, json={"task_id": "job_x", "files": [{"file_name": "x.pdf", "file_id": "file-x"}]})

    async with httpx.AsyncClient(base_url=ROOT, transport=httpx.MockTransport(handler)) as http:
        with pytest.raises(MinerUError) as error:
            await MinerU45Client(http, MinerUOptions()).parse("x.pdf", b"raw", "application/pdf")
        assert error.value.code == "timeout"
        assert calls[-1] == ("POST", "/prefix/v1/tasks/job_x/cancel")


async def test_invalid_result_url_does_not_send_bearer_credentials_elsewhere():
    def handler(request):
        assert request.url.host == "parser.test"
        item = {"file_name": "x.pdf", "file_id": "file-x", "status": "completed",
                "result_url": "https://other.example/v1/files/file-x/content"}
        return httpx.Response(200, json={"task_id": "job_x", "status": "completed", "files": [item]})

    async with httpx.AsyncClient(base_url=ROOT, headers={"Authorization": "Bearer private"},
                                 transport=httpx.MockTransport(handler)) as http:
        with pytest.raises(MinerUError) as error:
            await MinerU45Client(http, MinerUOptions()).parse("x.pdf", b"raw", "application/pdf")
        assert error.value.code == "parser_protocol"


async def test_unavailable_tier_blocks_pdf_before_upload_but_not_native_office():
    calls = []

    def handler(req):
        calls.append(req.method)
        item = {"file_id": "file-b", "file_name": "x.ppt", "status": "completed", "result_url": RESULT,
                "parse": {"tier": "flash", "parser_version": "4.5.8"}}
        if str(req.url) == RESULT:
            return httpx.Response(200, content=package())
        if req.method == "POST":
            assert json.loads(req.content)["tier"] == "flash"
        return httpx.Response(200, json={"task_id": "job_a", "status": "completed", "files": [item]})

    async with httpx.AsyncClient(base_url=ROOT, transport=httpx.MockTransport(handler)) as http:
        client = MinerU45Client(http, MinerUOptions(), "advanced", tiers=("flash",))
        with pytest.raises(MinerUError, match="档位"):
            await client.parse("x.pdf", b"abc", "application/pdf")
        assert calls == []
        assert await client.parse("x.ppt", b"abc", "application/vnd.ms-powerpoint") == "# 报告"
        assert calls == ["POST", "GET", "GET"]


@pytest.mark.parametrize(("name", "tier"), [
    ("文件.pdf", "advanced"), ("拍照.jpg", "advanced"), ("扫描.png", "advanced"),
    ("原版.ppt", "flash"), ("合同.docx", "flash"), ("数据.xls", "flash"), ("明细.csv", "flash"),
])
async def test_default_tier_is_in_the_wire_request(name, tier):
    bodies = []

    def handler(request):
        bodies.append(json.loads(request.content))
        return httpx.Response(413)

    async with httpx.AsyncClient(base_url=ROOT, transport=httpx.MockTransport(handler)) as http:
        with pytest.raises(MinerUError, match="大小限制"):
            await MinerU45Client(http, MinerUOptions()).parse(name, b"raw", "application/octet-stream")
    assert bodies == [{"files": [{"bytes": 3, "file_name": name}], "tier": tier}]


async def test_explicit_auto_can_still_defer_to_server():
    bodies = []

    def handler(req):
        bodies.append(json.loads(req.content))
        return httpx.Response(413)

    async with httpx.AsyncClient(base_url=ROOT, transport=httpx.MockTransport(handler)) as http:
        with pytest.raises(MinerUError, match="大小限制"):
            await MinerU45Client(http, MinerUOptions(), "auto").parse("x.pdf", b"abc", "application/pdf")
    assert len(bodies) == 1 and "tier" not in bodies[0]


@pytest.mark.parametrize("page", [None, {}, {"blocks": None}, {"blocks": [None]}, {"blocks": [{}]}])
async def test_invalid_layout_is_reported_as_a_protocol_error(page):
    from knowwork_server.attachments.mineru_v4 import _unpack

    data = io.BytesIO()
    with zipfile.ZipFile(data, "w") as archive:
        archive.writestr("markdown.md", "# 报告")
        archive.writestr("middle_json.json", json.dumps({"pages": [page]}))
    with pytest.raises(MinerUError) as error:
        _unpack(data.getvalue(), True)
    assert error.value.code == "parser_protocol"
