"""插件界面的接口（plugins/ui_api.py、ui_service.py）。
- 列出：这段对话这种执行地方（云端、本机）对他生效、带界面的插件；
- 取界面：从插件包里取界面源码，不生效的、没有的界面 404；
- 调操作：对话要归他、插件要对他生效、工具要在清单里，才交给共享宿主上的这段对话；本机对话、网页嵌入的不走这里。"""

import io
import json
import tarfile
import uuid
from types import SimpleNamespace

import httpx
import pytest
from fastapi import FastAPI, Header

from knowwork_server.access.service import AccessService
from knowwork_server.auth.principal import Principal
from knowwork_server.conversations.api import Actor
from knowwork_server.conversations.constants import DEVICE_SOURCE
from knowwork_server.conversations.service import ConversationNotFound
from knowwork_server.db.base import in_workspace
from knowwork_server.kernel.contract import PluginsUnavailable, PluginToolResult
from knowwork_server.plugins import build_my_uploads_router, build_plugins
from knowwork_server.plugins.models import PluginInstallation
from knowwork_server.plugins.ui_api import build_plugin_ui_router
from knowwork_server.plugins.ui_service import PluginUis, UiNetwork
from knowwork_server.skills.blobstore import LocalBlobStore

pytestmark = pytest.mark.anyio
APP = "export default function App() { return <div>审查台</div>; }\n"
KNOWWORK = {"tools": ["desk_status", "desk_confirm"], "appOnlyTools": ["desk_confirm"],
            "ui": [{"id": "desk", "title": "审查台", "placement": "panel", "app": "ui/desk.jsx"}]}


def tgz(name: str = "@kw-demo/desk", knowwork: dict | None = KNOWWORK, extra: dict | None = None) -> bytes:
    manifest = {"name": name, "version": "1.0.0", "dsh": {"bundle": {"patch": "./cordis.patch.yml"}},
                **({"knowwork": knowwork} if knowwork is not None else {})}
    files = {"package.json": json.dumps(manifest).encode(), "cordis.patch.yml": f"- insert:\n    - id: '{name}:main'\n      name: '{name}'\n".encode(),
             "index.js": b"export function apply() {}\n", "ui/desk.jsx": APP.encode(), **(extra or {})}
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
        for path, content in files.items():
            info = tarfile.TarInfo(f"package/{path}")
            info.size = len(content)
            archive.addfile(info, io.BytesIO(content))
    return buffer.getvalue()


class FakeConversations:
    """对话服务里接口用到的三样：取对话（归他才有）、能不能用插件、调操作（记下来）。"""

    def __init__(self) -> None:
        self.rows = {"c_cloud": ("alice", ""), "c_device": ("alice", DEVICE_SOURCE), "c_shared": ("alice", "")}
        self.calls: list[tuple] = []

    async def get(self, *, conversation_id: str, workspace_id: str, user_id: str):
        owner = self.rows.get(conversation_id)
        if owner is None or owner[0] != user_id:
            raise ConversationNotFound(conversation_id)
        return SimpleNamespace(id=conversation_id, source=owner[1], workspace_id=workspace_id, user_id=user_id)

    async def call_plugin_tool(self, conversation, plugin, tool, arguments):
        if conversation.id == "c_shared":
            raise PluginsUnavailable("plugin_unavailable", "这个插件是这段对话开着时才启用的，发一句话后这段对话里就能用", 409)
        self.calls.append((conversation.id, plugin, tool, arguments))
        return PluginToolResult(content=({"type": "text", "text": "{\"ok\":true}"},), structured_content={"ok": True})


@pytest.fixture
async def env(sessionmaker, tmp_path):
    ws = "ws_" + uuid.uuid4().hex[:10]
    access = AccessService(sessionmaker)
    assert await access.reload()
    await access.create_workspace(workspace_id=ws, name="插件", owner_user_id="boss")
    for user in ("alice", "bob"):
        await access.add_member("boss", ws, user, "editor")
    plugins = build_plugins(sessionmaker, access, LocalBlobStore(tmp_path))
    conversations = FakeConversations()

    async def principal(x_user: str = Header()) -> Principal:
        return Principal(user_id=x_user, auth_method="session")

    async def actor(workspace_id: str, x_user: str = Header(), x_channel: str | None = Header(default=None)) -> Actor:
        return Actor(user_id=x_user, workspace_id=workspace_id, channel_id=x_channel)

    app = FastAPI()
    app.include_router(build_my_uploads_router(plugins.uploads, principal))
    app.include_router(build_plugin_ui_router(PluginUis(plugins.uploads), conversations, actor))
    # 云端对话里装着的是进共享宿主的空间插件（方案 tech-design-shared-host-plugins）：管理员上传、全员启用、试装通过
    installed = await plugins.uploads.install("boss", ws, "workspace", tgz(), ["cloud", "device"])
    await plugins.uploads.update("boss", ws, installed.id, mode="on", grants={"user:alice": "use"})
    with in_workspace(ws):
        async with sessionmaker.begin() as session:
            row = await session.get(PluginInstallation, installed.id)
            row.trialed_digest = row.archive_digest
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://kw") as http:
        yield ws, http, conversations, installed.id


async def test_list_and_fetch_plugin_uis(env):
    ws, http, _, plugin_id = env
    listed = (await http.get(f"/api/workspaces/{ws}/conversations/c_cloud/plugin-uis", headers={"x-user": "alice"})).json()
    assert listed["onDevice"] is False and "available" not in listed
    [plugin] = listed["plugins"]
    assert (plugin["id"], plugin["name"], plugin["tools"]) == (plugin_id, "@kw-demo/desk", ["desk_status", "desk_confirm"])
    assert len(plugin["digest"]) == 64, "带上包的摘要：页面按它缓存界面源码，同名装回去版本号不变也能换上新的"
    assert plugin["ui"] == [{"id": "desk", "title": "审查台", "app": "ui/desk.jsx", "placement": "panel"}]
    device = (await http.get(f"/api/workspaces/{ws}/conversations/c_device/plugin-uis", headers={"x-user": "alice"})).json()
    assert device["onDevice"] is True and device["plugins"], "本机对话照本机的生效插件列"
    assert (await http.get(f"/api/workspaces/{ws}/conversations/c_cloud/plugin-uis",
                           headers={"x-user": "bob"})).status_code == 404, "别人的对话"

    app = await http.get(f"/api/workspaces/{ws}/plugin-uis/{plugin_id}/desk", headers={"x-user": "alice"})
    assert app.json() == {"app": APP, "path": "ui/desk.jsx", "files": {}}
    assert (await http.get(f"/api/workspaces/{ws}/plugin-uis/{plugin_id}/nope", headers={"x-user": "alice"})).status_code == 404
    assert (await http.get(f"/api/workspaces/{ws}/plugin-uis/{plugin_id}/desk", headers={"x-user": "bob"})).status_code == 404, \
        "插件没对 bob 启用"


async def test_a_ui_comes_with_its_own_files_and_declared_domains(env):
    """界面带的库、样式随源码一起给页面（入口按相对路径 import）；声明的地址原样列给页面，页面按它生成内容安全策略。"""
    ws, http, *_ = env
    knowwork = {"tools": ["desk2_status"], "ui": [{**KNOWWORK["ui"][0], "connectDomains": ["https://api.example.com"],
                                                   "resourceDomains": ["*"]}]}
    extra = {"ui/lib/parse.js": b"module.exports = 1;\n", "ui/desk.css": b".desk{}", "ui/notes.txt": b"x"}
    upgraded = await http.post(f"/api/workspaces/{ws}/me/plugins/uploads", content=tgz("@kw-demo/desk-2", knowwork, extra),
                               headers={"x-user": "alice", "content-type": "application/gzip"})
    assert upgraded.status_code in (200, 201), upgraded.text
    mine = upgraded.json()["id"]
    app = (await http.get(f"/api/workspaces/{ws}/plugin-uis/{mine}/desk", headers={"x-user": "alice"})).json()
    assert app == {"app": APP, "path": "ui/desk.jsx",
                   "files": {"ui/desk.css": ".desk{}", "ui/lib/parse.js": "module.exports = 1;\n"}}
    listed = (await http.get(f"/api/workspaces/{ws}/conversations/c_device/plugin-uis", headers={"x-user": "alice"})).json()
    [desk] = [item for item in listed["plugins"] if item["id"] == mine]
    assert "connectDomains" not in desk["ui"][0] and "resourceDomains" not in desk["ui"][0], \
        "部署没开插件界面联网（默认）：声明的地址不交给页面，界面什么都连不了"


def test_the_deployment_decides_which_declared_domains_reach_the_page():
    """部署开关（KNOWWORK_PLUGIN_UI_NETWORK、KNOWWORK_PLUGIN_UI_DOMAINS）：关着一律不给；开着按清单；设了允许的地址就只给落在里面的，
    清单写 * 的只给允许的那几个。"""
    entry = {"id": "desk", "title": "审查台", "app": "ui/desk.jsx",
             "connectDomains": ["https://api.corp.com", "https://evil.example.com", "https://*.corp.com"],
             "resourceDomains": ["*"]}
    assert UiNetwork().ui(entry) == {"id": "desk", "title": "审查台", "app": "ui/desk.jsx"}
    assert UiNetwork.parse("on", "").ui(entry)["connectDomains"] == entry["connectDomains"]
    fenced = UiNetwork.parse("on", "https://*.corp.com, https://cdn.corp.com")
    assert fenced.ui(entry)["connectDomains"] == ["https://api.corp.com", "https://*.corp.com"]
    assert fenced.ui(entry)["resourceDomains"] == ["https://*.corp.com", "https://cdn.corp.com"]
    assert fenced.domains(["http://api.corp.com"]) == [], "协议也要对上"
    assert fenced.domains(["https://corp.com.evil.com"]) == []
    assert fenced.domains(["https://*.a.corp.com", "https://corp.com"]) == ["https://*.a.corp.com"], \
        "更深一层的通配在里面，主域本身不在（同 CSP）"


async def test_cached_ui_bundles_are_capped_by_total_size(monkeypatch):
    """界面包最大 16MB 多：缓存按条数之外再按内容总量限，超了先丢最久没用的，最近取的那个总留着。"""
    from knowwork_server.plugins import ui_service

    monkeypatch.setattr(ui_service, "CACHE_BYTES", 10)
    uis = PluginUis(SimpleNamespace())
    bundles = {name: ui_service.UiBundle(app="x" * 6, path="ui/app.jsx", files={}) for name in ("a", "b")}

    async def row(_workspace, _user, plugin_id):
        return SimpleNamespace(ui=[{"id": "desk", "app": "ui/app.jsx"}], archive_digest=plugin_id)

    async def blob(digest):
        return digest.encode()

    monkeypatch.setattr(uis, "_row", row)
    monkeypatch.setattr(uis._uploads, "blob", blob, raising=False)
    monkeypatch.setattr(ui_service, "_bundle", lambda data, _app: bundles[data.decode()])
    await uis.app("ws", "u", "a", "desk")
    await uis.app("ws", "u", "b", "desk")
    assert list(uis._files) == [("b", "ui/app.jsx")] and uis._cached == 6


async def test_ui_calls_only_tools_in_the_manifest_of_an_effective_plugin(env):
    ws, http, conversations, plugin_id = env
    url = f"/api/workspaces/{ws}/conversations/c_cloud/plugin-tools"
    ok = await http.post(url, json={"pluginId": plugin_id, "tool": "desk_confirm", "arguments": {"id": "c1"}},
                         headers={"x-user": "alice"})
    assert ok.json() == {"content": [{"type": "text", "text": "{\"ok\":true}"}], "isError": False, "structuredContent": {"ok": True}}
    assert conversations.calls == [("c_cloud", "@kw-demo/desk", "desk_confirm", {"id": "c1"})], "只给界面的工具界面照样能调"

    outside = await http.post(url, json={"pluginId": plugin_id, "tool": "bash"}, headers={"x-user": "alice"})
    assert outside.status_code == 403 and "插件清单" in outside.json()["detail"]
    wrong = await http.post(url, json={"pluginId": "pi_nope", "tool": "desk_status"}, headers={"x-user": "alice"})
    assert wrong.status_code == 403
    device = await http.post(f"/api/workspaces/{ws}/conversations/c_device/plugin-tools",
                             json={"pluginId": plugin_id, "tool": "desk_status"}, headers={"x-user": "alice"})
    assert device.status_code == 409, "本机对话由桌面端交本机宿主"
    shared = await http.post(f"/api/workspaces/{ws}/conversations/c_shared/plugin-tools",
                             json={"pluginId": plugin_id, "tool": "desk_status"}, headers={"x-user": "alice"})
    assert shared.status_code == 409 and "发一句话后" in shared.json()["detail"]
    embedded = await http.post(url, json={"pluginId": plugin_id, "tool": "desk_status"},
                               headers={"x-user": "alice", "x-channel": "ch_1"})
    assert embedded.status_code == 403, "网页嵌入的会话没有插件界面"
    assert len(conversations.calls) == 1


async def test_host_client_posts_per_conversation_and_maps_errors():
    """界面调操作按对话调（宿主带这段会话的智能体执行）；这段会话里没有这个工具翻成 PluginsUnavailable。"""
    from knowwork_server.kernel.host_client import HostKernel

    seen = []

    def handle(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        seen.append((request.method, request.url.path, body))
        if body["plugin"] == "@kw-demo/gone":
            return httpx.Response(404, json={"error": {"code": "tool_unavailable", "message": "这段对话里没有 desk_status"}})
        return httpx.Response(200, json={"content": [{"type": "text", "text": "{}"}], "isError": False,
                                         "structuredContent": {"n": 1}})

    client = httpx.AsyncClient(base_url="http://host", transport=httpx.MockTransport(handle))
    kernel = HostKernel("http://host", "t" * 40, client=client, stream_client=client)
    result = await kernel.call_plugin_tool("c_1", "@kw-demo/desk", "desk_status", {"batch": "b1"})
    assert result == PluginToolResult(content=({"type": "text", "text": "{}"},), structured_content={"n": 1})
    body = {"plugin": "@kw-demo/desk", "tool": "desk_status", "arguments": {"batch": "b1"}}
    assert seen == [("POST", "/v1/sessions/c_1/plugin-tools", body)]
    with pytest.raises(PluginsUnavailable):
        await kernel.call_plugin_tool("c_1", "@kw-demo/gone", "desk_status", {})
    await client.aclose()
