"""对话里的文件按路径读（方案 7.7.3：网页与桌面同一套）：回答里的文件链接、交付卡片在云端对话里都走这里。

- 路径照模型写的样子收：相对路径、/workspace/...、宿主路径 /sessions/<本会话>/...；越出工作目录的拒绝；
- 交付过的读收好的那份（沙箱回收了也在）；没交付过的从会话沙箱现读，不为读文件新建容器，沙箱不在时说明已随执行环境回收；
- 转 PDF：交付过的复用产物预览（转一次、缓存），没交付过的现转；PDF 原样；不能转的 415；
- 按当前用户核对对话归属；在用户电脑上执行的对话，文件不在服务端。
"""

import httpx
import pytest
from fastapi import FastAPI
from sqlalchemy import update

from knowwork_server.access.rls import set_workspace
from knowwork_server.artifacts import build_artifacts
from knowwork_server.artifacts.models import Artifact
from knowwork_server.conversations.constants import DEVICE_SOURCE
from knowwork_server.documents import ConversationFiles, PreviewService, build_router
from knowwork_server.sessionfiles import local_session_stores

from ..fake_sandbox import FakeSandbox
from ..fakes import token_actor

CONV = "/api/workspaces/default/conversations"

pytestmark = pytest.mark.anyio
TOKEN = "t" * 48
AUTH = {"authorization": f"Bearer {TOKEN}"}


def setup(files_db, tmp_path, *, user="alice", inputs=None):
    sandbox, stores = FakeSandbox(), local_session_stores(tmp_path)
    artifacts = build_artifacts(files_db.sessionmaker, stores, sandbox)
    previews = PreviewService(artifacts.service, sandbox)
    files = ConversationFiles(artifacts.service, sandbox, previews, inputs=inputs)
    app = FastAPI()
    app.include_router(build_router(previews, files_db.lookup, token_actor(TOKEN, user, "ws1"), files=files))
    http = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://public")
    return http, artifacts, sandbox


async def deliver(artifacts, sandbox, conv, path, data):
    """模型写了文件并用 present 交付：回合结束时收进存储。"""
    sandbox.write_output("ws1", conv.id, path, data)
    await artifacts.collector.collect("ws1", conv.id, paths=[f"/sessions/{conv.id}/{path}"])


def content(conv, path):
    return {"url": f"{CONV}/{conv.id}/files/content", "params": {"path": path}}


def preview(conv, path):
    return {"url": f"{CONV}/{conv.id}/files/preview", "params": {"path": path}}


async def test_paths_as_the_model_writes_them(files_db, tmp_path):
    conv = await files_db.conversation()
    http, _, sandbox = setup(files_db, tmp_path)
    sandbox.write_output("ws1", conv.id, "out/报告.md", b"# report")
    async with http:
        for path in ("out/报告.md", "./out/报告.md", "/workspace/out/报告.md", f"/sessions/{conv.id}/out/报告.md"):
            response = await http.get(**content(conv, path), headers=AUTH)
            assert response.status_code == 200, path
            assert response.content == b"# report"
        outside = await http.get(**content(conv, "../etc/passwd"), headers=AUTH)
        other = await http.get(**content(conv, "/sessions/c_other/a.md"), headers=AUTH)
    assert outside.status_code == 400 and other.status_code == 400
    assert outside.json()["detail"] == "只能读这段对话工作目录里的文件"


async def test_delivered_files_stay_readable_after_the_sandbox_is_recycled(files_db, tmp_path):
    conv = await files_db.conversation()
    http, artifacts, sandbox = setup(files_db, tmp_path)
    await deliver(artifacts, sandbox, conv, "out/报告.md", b"# delivered")
    sandbox.write_output("ws1", conv.id, "draft.md", b"# not delivered")
    sandbox.recycle("ws1", conv.id)
    async with http:
        delivered = await http.get(**content(conv, "out/报告.md"), headers=AUTH)
        gone = await http.get(**content(conv, "draft.md"), headers=AUTH)
    assert delivered.status_code == 200 and delivered.content == b"# delivered"
    assert "attachment" in delivered.headers["content-disposition"]
    assert gone.status_code == 410
    assert gone.json()["detail"] == "文件已随执行环境回收，交付过的文件仍可在交付卡片里打开"


async def test_attachments_are_read_from_attachment_storage_even_after_the_sandbox_is_recycled(files_db, tmp_path):
    """附件目录 input/ 里的文件先从附件存储读（和放进沙箱的是同一份，沙箱回收了也在）；不是附件放进去的
    （例如知识库取来的文档）照旧从沙箱现读；附件目录外的不去问附件存储。"""
    conv = await files_db.conversation()
    asked: list[str] = []

    async def inputs(conversation, name):
        asked.append(name)
        return b"PK-attached" if (conversation.id, name) == (conv.id, "合同.docx") else None

    http, _, sandbox = setup(files_db, tmp_path, inputs=inputs)
    sandbox.write_output("ws1", conv.id, "input/知识库文档.md", b"# fetched")
    sandbox.write_output("ws1", conv.id, "out.md", b"# out")
    async with http:
        attached = await http.get(**content(conv, "/workspace/input/合同.docx"), headers=AUTH)
        fetched = await http.get(**content(conv, "input/知识库文档.md"), headers=AUTH)
        outside = await http.get(**content(conv, "out.md"), headers=AUTH)
        sandbox.recycle("ws1", conv.id)
        after = await http.get(**content(conv, "input/合同.docx"), headers=AUTH)
        converted = await http.get(**preview(conv, "input/合同.docx"), headers=AUTH)
    assert attached.content == b"PK-attached" and after.content == b"PK-attached"
    assert fetched.content == b"# fetched" and outside.content == b"# out"
    assert converted.status_code == 200 and converted.content.startswith(b"%PDF-")
    assert "out.md" not in asked and "input/合同.docx" not in sandbox.reads


async def test_artifacts_delivered_before_paths_were_recorded_are_found_by_name(files_db, tmp_path):
    """早先收的产物没记路径（source_path 为空）：按文件名认出来，旧对话的交付卡片在沙箱回收后照样打得开。"""
    conv = await files_db.conversation()
    http, artifacts, sandbox = setup(files_db, tmp_path)
    await deliver(artifacts, sandbox, conv, "out/旧报告.md", b"# old")
    async with files_db.sessionmaker() as session, session.begin():
        await set_workspace(session, "ws1")
        await session.execute(update(Artifact).values(source_path=None))
    sandbox.recycle("ws1", conv.id)
    async with http:
        found = await http.get(**content(conv, f"/sessions/{conv.id}/out/旧报告.md"), headers=AUTH)
    assert found.status_code == 200 and found.content == b"# old"


async def test_missing_and_unreadable_files_are_explained(files_db, tmp_path):
    conv = await files_db.conversation()
    http, _, sandbox = setup(files_db, tmp_path)
    sandbox.write_output("ws1", conv.id, "a.md", b"x")
    async with http:
        missing = await http.get(**content(conv, "nope.md"), headers=AUTH)
    assert missing.status_code == 404 and missing.json()["detail"] == "找不到这个文件，可能已经移走或删掉了"


async def test_previews_reuse_delivered_conversions_and_convert_live_files(files_db, tmp_path):
    conv = await files_db.conversation()
    http, artifacts, sandbox = setup(files_db, tmp_path)
    await deliver(artifacts, sandbox, conv, "简报.docx", b"PK-docx")
    sandbox.write_output("ws1", conv.id, "草稿.pptx", b"PK-pptx")
    sandbox.write_output("ws1", conv.id, "原件.pdf", b"%PDF-1.4 original")
    sandbox.write_output("ws1", conv.id, "说明.md", b"# notes")
    async with http:
        first = await http.get(**preview(conv, "简报.docx"), headers=AUTH)
        again = await http.get(**preview(conv, "简报.docx"), headers=AUTH)
        live = await http.get(**preview(conv, "草稿.pptx"), headers=AUTH)
        pdf = await http.get(**preview(conv, "原件.pdf"), headers=AUTH)
        unsupported = await http.get(**preview(conv, "说明.md"), headers=AUTH)
    assert first.status_code == 200 and first.content.startswith(b"%PDF-") and again.content == first.content
    assert live.status_code == 200 and live.headers["content-type"] == "application/pdf"
    assert pdf.content == b"%PDF-1.4 original"
    assert unsupported.status_code == 415
    assert sandbox.conversions == [(conv.id, "docx"), (conv.id, "pptx")], "交付过的只转一次，现读的现转"


async def test_only_the_owner_reads_and_device_conversations_have_no_server_files(files_db, tmp_path):
    conv = await files_db.conversation()
    device = await files_db.conversation(source=DEVICE_SOURCE)
    _, _, sandbox = setup(files_db, tmp_path)
    sandbox.write_output("ws1", conv.id, "a.md", b"x")
    bob, *_ = setup(files_db, tmp_path, user="bob")
    alice, *_ = setup(files_db, tmp_path)
    async with bob, alice:
        other = await bob.get(**content(conv, "a.md"), headers=AUTH)
        anonymous = await bob.get(**content(conv, "a.md"))
        local = await alice.get(**content(device, "a.md"), headers=AUTH)
    assert other.status_code == 404 and anonymous.status_code == 401
    assert local.status_code == 409 and local.json()["detail"] == "这段对话在创建它的电脑上执行，文件在那台电脑上"


async def test_pdf_ranges_are_versioned_and_authorized(files_db, tmp_path):
    conv = await files_db.conversation()
    http, artifacts, sandbox = setup(files_db, tmp_path)
    sandbox.write_output("ws1", conv.id, "draft.pdf", b"%PDF-example")
    await deliver(artifacts, sandbox, conv, "deck.pptx", b"PK example")
    headers = {**AUTH, "range": "bytes=0-3"}
    async with http:
        first = await http.get(**preview(conv, "draft.pdf"), headers=headers)
        assert first.status_code == 206 and first.content == b"%PDF"
        assert first.headers["content-range"] == "bytes 0-3/12"
        assert first.headers["accept-ranges"] == "bytes"
        original = await http.get(**content(conv, "draft.pdf"), headers=headers)
        assert original.status_code == 206 and original.content == first.content
        assert original.headers["etag"] == first.headers["etag"]
        assert first.headers["x-content-type-options"] == "nosniff"
        follow = {**AUTH, "range": "bytes=-3", "if-match": first.headers["etag"]}
        tail = await http.get(**preview(conv, "draft.pdf"), headers=follow)
        assert tail.content == b"ple"
        sandbox.write_output("ws1", conv.id, "draft.pdf", b"%PDF-changed")
        changed = await http.get(**preview(conv, "draft.pdf"), headers=follow)
        assert changed.status_code == 412 and not changed.content
        invalid = await http.get(**preview(conv, "draft.pdf"), headers={**AUTH, "range": "bytes=12-"})
        assert invalid.status_code == 416 and invalid.headers["content-range"] == "bytes */12"
        assert (await http.get(**preview(conv, "../draft.pdf"), headers=headers)).status_code == 400
        assert (await http.get(**preview(conv, "draft.pdf"), headers={"range": "bytes=0-3"})).status_code == 401
        for _ in range(2):
            partial = await http.get(**preview(conv, "deck.pptx"), headers=headers)
            assert partial.status_code == 206 and partial.content == b"%PDF"
        assert sandbox.conversions == [(conv.id, "pptx")]
