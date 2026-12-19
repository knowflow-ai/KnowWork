"""云端对话的文件页：按会话列目录、全工作区搜索（业务服务转给共享宿主上的官方工作区文件，读的是会话容器）。
- 容器没起时不为列目录、搜索去起它（started=False）：工作区不挂卷，回收后只剩交付过的文件，按它们的路径拼出目录来列、
  在它们里面搜；
- 起了就转给宿主（宿主上没开着这段对话时先开起来，见 ConversationService）；
- 按当前用户核对对话归属；在用户电脑上执行的对话由桌面端读本机，不走这里。
"""
import httpx
import pytest
from fastapi import FastAPI
from sqlalchemy import update

from knowwork_server.access.rls import set_workspace
from knowwork_server.artifacts import build_artifacts
from knowwork_server.artifacts.models import Artifact
from knowwork_server.artifacts.service import DeliveredFile
from knowwork_server.conversations.constants import DEVICE_SOURCE
from knowwork_server.conversations.models import Conversation
from knowwork_server.documents import ConversationFiles, PreviewService, WorkspaceBrowser, build_router
from knowwork_server.documents.workspace import delivered_listing, delivered_search
from knowwork_server.kernel.contract import (
    KernelError,
    WorkspaceEntry,
    WorkspaceFileStat,
    WorkspaceListing,
    WorkspaceMatch,
    WorkspaceSearch,
    WorkspaceSearchResult,
)
from knowwork_server.sessionfiles import local_session_stores

from ..fake_sandbox import FakeSandbox
from ..fakes import token_actor
from .test_files import deliver

CONV = "/api/workspaces/default/conversations"
pytestmark = pytest.mark.anyio
TOKEN = "w" * 48
AUTH = {"authorization": f"Bearer {TOKEN}"}


class Host:
    """扮演经对话服务转给宿主的那一步：记下问了什么，按设好的回答"""

    def __init__(self) -> None:
        self.listed: list[tuple[str, str]] = []
        self.searched: list[tuple[str, WorkspaceSearch]] = []
        self.stated: list[tuple[str, str]] = []
        self.fail: Exception | None = None

    async def list(self, conversation, path: str) -> WorkspaceListing:
        self.listed.append((conversation.id, path))
        if self.fail is not None:
            raise self.fail
        return WorkspaceListing(path=path or ".", truncated=False, entries=(
            WorkspaceEntry(name="output", type="directory"),
            WorkspaceEntry(name="报告.md", type="file", size=12),
        ))

    async def stat(self, conversation, path: str) -> WorkspaceFileStat:
        self.stated.append((conversation.id, path))
        if self.fail is not None:
            raise self.fail
        return WorkspaceFileStat(version="v7", size=3)

    async def search(self, conversation, request: WorkspaceSearch) -> WorkspaceSearchResult:
        self.searched.append((conversation.id, request))
        return WorkspaceSearchResult(matches=(WorkspaceMatch(path="output/报告.md", type="file"),),
                                     truncated=False, incomplete=False)


def setup(files_db, tmp_path, *, user="alice"):
    sandbox, stores = FakeSandbox(), local_session_stores(tmp_path)
    artifacts = build_artifacts(files_db.sessionmaker, stores, sandbox)
    previews = PreviewService(artifacts.service, sandbox)
    files = ConversationFiles(artifacts.service, sandbox, previews)
    host = Host()
    workspace = WorkspaceBrowser(sandbox, host.list, host.search, stater=host.stat,
                                 delivered=artifacts.service.delivered_files)
    app = FastAPI()
    app.include_router(build_router(previews, files_db.lookup, token_actor(TOKEN, user, "ws1"), files=files,
                                    workspace=workspace))
    http = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://public")
    return http, sandbox, host, artifacts


SEARCH = {"query": "报告", "excludedPaths": [], "includeHidden": False, "respectGitignore": True}


async def test_no_container_yet_lists_nothing_without_starting_one(files_db, tmp_path):
    conv = await files_db.conversation()
    http, _, host, _ = setup(files_db, tmp_path)
    async with http:
        listed = await http.get(f"{CONV}/{conv.id}/files/list", params={"path": ""}, headers=AUTH)
        found = await http.post(f"{CONV}/{conv.id}/files/search", json=SEARCH, headers=AUTH)
    assert listed.status_code == 200
    assert listed.json() == {"path": "", "entries": [], "truncated": False, "started": False}
    assert found.json() == {"matches": [], "truncated": False, "incomplete": False, "started": False}
    assert host.listed == [] and host.searched == [], "容器没起时不去问宿主（宿主那边会把容器拉起来）"


async def test_started_container_is_listed_and_searched_through_the_host(files_db, tmp_path):
    conv = await files_db.conversation()
    http, sandbox, host, _ = setup(files_db, tmp_path)
    sandbox.write_output("ws1", conv.id, "output/报告.md", b"# r")
    async with http:
        listed = await http.get(f"{CONV}/{conv.id}/files/list", params={"path": "output"}, headers=AUTH)
        found = await http.post(f"{CONV}/{conv.id}/files/search", json=SEARCH, headers=AUTH)
    assert listed.json() == {"path": "output", "truncated": False, "started": True, "entries": [
        {"name": "output", "type": "directory"}, {"name": "报告.md", "type": "file", "size": 12},
    ]}
    assert host.listed == [(conv.id, "output")]
    assert found.json() == {"matches": [{"path": "output/报告.md", "type": "file"}], "truncated": False,
                            "incomplete": False, "started": True}
    assert host.searched[0][1] == WorkspaceSearch(query="报告", excluded_paths=(), include_hidden=False,
                                                  respect_gitignore=True)


async def test_recycled_container_counts_as_not_started(files_db, tmp_path):
    conv = await files_db.conversation()
    http, sandbox, host, _ = setup(files_db, tmp_path)
    sandbox.write_output("ws1", conv.id, "a.md", b"x")
    sandbox.recycle("ws1", conv.id)
    async with http:
        listed = await http.get(f"{CONV}/{conv.id}/files/list", headers=AUTH)
    assert listed.json()["started"] is False and host.listed == []


async def test_only_the_owner_and_only_cloud_conversations(files_db, tmp_path):
    conv = await files_db.conversation()
    http, sandbox, _, _ = setup(files_db, tmp_path, user="bob")
    async with http:
        other = await http.get(f"{CONV}/{conv.id}/files/list", headers=AUTH)
    assert other.status_code == 404
    device = await files_db.conversation()
    async with files_db.sessionmaker() as session:
        await set_workspace(session, "ws1")
        await session.execute(update(Conversation).where(Conversation.id == device.id).values(source=DEVICE_SOURCE))
        await session.commit()
    http, sandbox, _, _ = setup(files_db, tmp_path)
    sandbox.write_output("ws1", device.id, "a.md", b"x")
    async with http:
        local = await http.get(f"{CONV}/{device.id}/files/list", headers=AUTH)
    assert local.status_code == 409 and local.json()["detail"] == "这段对话在创建它的电脑上执行，文件在那台电脑上"


async def test_bad_requests_and_host_errors(files_db, tmp_path):
    conv = await files_db.conversation()
    http, sandbox, host, _ = setup(files_db, tmp_path)
    sandbox.write_output("ws1", conv.id, "a.md", b"x")
    async with http:
        empty = await http.post(f"{CONV}/{conv.id}/files/search", json={**SEARCH, "query": ""}, headers=AUTH)
        host.fail = KernelError("workspace-file/outside-workspace", "outside", 400)
        outside = await http.get(f"{CONV}/{conv.id}/files/list", params={"path": "../x"}, headers=AUTH)
        host.fail = KernelError("workspace-file/not-directory", "file", 400)
        not_folder = await http.get(f"{CONV}/{conv.id}/files/list", params={"path": "a.md"}, headers=AUTH)
        host.fail = KernelError("gateway/internal", "boom", 500)
        broken = await http.get(f"{CONV}/{conv.id}/files/list", headers=AUTH)
    assert empty.status_code == 422
    assert outside.status_code == 400 and outside.json()["detail"] == "只能看这段对话工作目录里的文件"
    assert not_folder.status_code == 400 and not_folder.json()["detail"] == "这不是一个文件夹"
    # 宿主那边的内部错误不说成「路径不对」
    assert broken.status_code == 502 and broken.json()["detail"] == "工作文件暂时列不出来，请稍后再试"


def test_delivered_files_make_folders_and_can_be_searched():
    files = (DeliveredFile("四季度总结.docx", 10), DeliveredFile("output/报告.md", 3), DeliveredFile("output/图/a.png", 5),
             DeliveredFile(".cache/x.md", 1))
    assert delivered_listing(files, "") == WorkspaceListing(path="", entries=(
        WorkspaceEntry(name=".cache", type="directory"), WorkspaceEntry(name="output", type="directory"),
        WorkspaceEntry(name="四季度总结.docx", type="file", size=10)))
    assert delivered_listing(files, "output").entries == (
        WorkspaceEntry(name="图", type="directory"), WorkspaceEntry(name="报告.md", type="file", size=3))
    assert delivered_listing(files, "没有") == WorkspaceListing(path="没有")
    search = lambda query, **kw: [m.path for m in delivered_search(files, WorkspaceSearch(query=query, **kw)).matches]
    assert search("报告") == ["output/报告.md"]
    assert search("OUTPUT/图") == ["output/图/a.png"], "带 / 时比相对路径，不分大小写"
    assert search("output") == [], "不带 / 时只比文件名"
    assert search("x.md") == [] and search("x.md", include_hidden=True) == [".cache/x.md"]
    assert search("a.png", excluded_paths=("output",)) == []


async def test_recycled_workspace_still_lists_the_files_delivered_in_it(files_db, tmp_path):
    """容器回收了：列、搜的是这段对话交付过的文件（同一路径只算最新一版，早先没记路径的按文件名算在根上），点开读收好的那份。"""
    conv = await files_db.conversation()
    http, sandbox, host, artifacts = setup(files_db, tmp_path)
    await deliver(artifacts, sandbox, conv, "旧.md", b"# old")
    async with files_db.sessionmaker() as session, session.begin():
        await set_workspace(session, "ws1")
        await session.execute(update(Artifact).values(source_path=None))
    await deliver(artifacts, sandbox, conv, "output/报告.md", b"# v1")
    await deliver(artifacts, sandbox, conv, "output/报告.md", b"# v2 longer")
    sandbox.recycle("ws1", conv.id)
    async with http:
        root = (await http.get(f"{CONV}/{conv.id}/files/list", headers=AUTH)).json()
        output = (await http.get(f"{CONV}/{conv.id}/files/list", params={"path": "output"}, headers=AUTH)).json()
        found = (await http.post(f"{CONV}/{conv.id}/files/search", json=SEARCH, headers=AUTH)).json()
        opened = await http.get(f"{CONV}/{conv.id}/files/content", params={"path": "output/报告.md"}, headers=AUTH)
    assert root == {"path": "", "truncated": False, "started": False, "entries": [
        {"name": "output", "type": "directory"}, {"name": "旧.md", "type": "file", "size": 5}]}
    assert output["entries"] == [{"name": "报告.md", "type": "file", "size": len(b"# v2 longer")}]
    assert found["matches"] == [{"path": "output/报告.md", "type": "file"}] and found["started"] is False
    assert opened.status_code == 200 and opened.content == b"# v2 longer"
    assert host.listed == [] and host.searched == [], "不为列目录去起容器"


async def test_file_version_for_tabs_without_starting_a_container(files_db, tmp_path):
    """文件标签看文件变没变：容器没起时没有版本号、不去问宿主；起了就是宿主上官方 stat 的版本号与大小；找不到回 404。"""
    conv = await files_db.conversation()
    http, sandbox, host, _ = setup(files_db, tmp_path)
    async with http:
        idle = await http.get(f"{CONV}/{conv.id}/files/stat", params={"path": "报告.md"}, headers=AUTH)
        assert idle.status_code == 200
        assert idle.json() == {"started": False}
        assert host.stated == []
        sandbox.write_output("ws1", conv.id, "报告.md", b"# r")
        live = await http.get(f"{CONV}/{conv.id}/files/stat", params={"path": "报告.md"}, headers=AUTH)
        assert live.json() == {"started": True, "version": "v7", "size": 3}
        assert host.stated == [(conv.id, "报告.md")]
        host.fail = KernelError("workspace-file/not-found", "gone", 404)
        gone = await http.get(f"{CONV}/{conv.id}/files/stat", params={"path": "报告.md"}, headers=AUTH)
        assert gone.status_code == 404
        assert gone.json()["detail"] == "文件不存在，可能已被移动或删除"
