"""插件的后端与页面（plugins/page_manifest.py、page_service.py、page_api.py）：
- 上传时读出后端、页面位置、外部地址，写错的当场说明；只在浏览器里跑的代码不算宿主的能力；
- 列页面、取代码、调后端只给插件对他生效的人，网页嵌入的不给；令牌签给调用的这个人；
- 试装读出后端给页面用的方法，服务名写错的不通过（真起宿主）。"""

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
from knowwork_server.hosts import HostPlugin, ProcessLauncher
from knowwork_server.hosts.trial import PluginTrial
from knowwork_server.kernel.contract import PluginPageResult, PluginsUnavailable
from knowwork_server.plugins import build_plugins, build_uploads_router
from knowwork_server.plugins.archive import ArchiveInvalid, inspect_archive
from knowwork_server.plugins.models import PluginInstallation
from knowwork_server.plugins.page_api import build_plugin_pages_router
from knowwork_server.plugins.page_service import PluginPages
from knowwork_server.skills.blobstore import LocalBlobStore

from .support import NODE_BIN, RUNTIME_HOST

pytestmark = pytest.mark.anyio
NAME = "kw-demo-desk"
CLIENT = """window.__ModuleLoader__.load({ id: 'kw-demo-desk', factory(require) { return { inject: ['slots'], apply(ctx) {
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: 'desk' }, () => null))
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'desk' }, () => null))
  ctx.slots.inject('conversation.composer.dock', () => {})
  fetch('https://OA.corp.com:8443/todo'); const ns = 'http://www.w3.org/2000/svg'
} } } })
"""
SERVICE = """import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
export default class Desk extends TypertRemoteService {
  constructor(ctx) {
    super(ctx, 'desk')
    for (const name of ['list', 'add']) Remote(this[name], { kind: 'method', name, static: false, private: false,
      addInitializer: mark => mark.call(this) })
  }
  async list() { return [] }
  async add() { return 1 }
  async secret() {}
}
"""


def tgz(*, backend: object = None, client: bool = True, service: str = SERVICE, version: str = "1.0.0", files=None,
        knowwork: dict | None = None) -> bytes:
    manifest = {
        "name": NAME, "version": version, "type": "module",
        "exports": {"./service": "./service.mjs", "./client": {"default": "./lib/client.js"}, "./package.json": "./package.json"},
        "peerDependencies": {"@deepseek-ai/dsh-typert-protocol": "*"},
        "dsh": {"bundle": {"patch": "./cordis.patch.yml"}, **({"client": {"platform": "web", "external": ["antd"]}} if client else {})},
        "knowwork": knowwork if knowwork is not None else {"backend": backend if backend is not None else {"module": f"{NAME}/service", "service": "desk"}}}
    content = {"package.json": json.dumps(manifest), "cordis.patch.yml": f"- insert:\n    - id: service\n      name: '{NAME}/service'\n",
               "service.mjs": service, "lib/client.js": CLIENT, **(files or {})}
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
        for path, text in content.items():
            if text is None:
                continue
            info = tarfile.TarInfo(f"package/{path}")
            info.size = len(text.encode())
            archive.addfile(info, io.BytesIO(text.encode()))
    return buffer.getvalue()


def test_reads_the_backend_the_places_and_the_addresses_in_the_page_code():
    found = inspect_archive(tgz())
    assert found.page.to_json() == {
        "backend": {"module": f"{NAME}/service", "service": "desk"},
        "client": {"file": "lib/client.js", "external": ["antd"], "places": ["page"],
                   "ignored": ["conversation.composer.dock"], "hosts": ["oa.corp.com:8443"]}}
    assert "network" not in found.capabilities, "页面里的 fetch 在浏览器里跑，不算宿主能力"
    assert inspect_archive(tgz(client=False)).page.client is None


@pytest.mark.parametrize(("change", "message"), [
    ({"backend": "service"}, "要写成"),
    ({"backend": {"module": f"{NAME}/service", "service": "Contract-Desk"}}, "小写字母开头"),
    ({"backend": {"module": f"{NAME}/other", "service": "desk"}}, "插入的一行"),
    ({"files": {"lib/client.js": None}}, "不在压缩包里"),
    ({"knowwork": {"ui": [{"id": "desk", "app": "ui/desk.jsx"}]}}, "旧写法"),
    ({"knowwork": {"tools": ["a_b"], "appOnlyTools": ["a_b"]}}, "旧写法"),
    ({"knowwork": {"tools": ["Bad-Name"]}}, "工具名"),
    ({"knowwork": {"tools": ["a_b", "a_b"]}}, "重复"),
])
def test_wrong_declarations_say_what_to_change(change, message):
    with pytest.raises(ArchiveInvalid, match=message):
        inspect_archive(tgz(**change))


class FakeKernel:
    def __init__(self) -> None:
        self.calls = []

    async def call_plugin_page(self, call):
        self.calls.append(call)
        if call.method == "gone":
            raise PluginsUnavailable("method_unavailable", "插件没有给页面用的方法 gone", 404)
        return PluginPageResult(error="已经处理过了") if call.method == "fail" else PluginPageResult(value={"args": list(call.args)})


@pytest.fixture
async def env(sessionmaker, tmp_path):
    ws = "ws_" + uuid.uuid4().hex[:10]
    access = AccessService(sessionmaker)
    assert await access.reload()
    await access.create_workspace(workspace_id=ws, name="插件", owner_user_id="boss")
    for user in ("alice", "bob"):
        await access.add_member("boss", ws, user, "editor")
    plugins = build_plugins(sessionmaker, access, LocalBlobStore(tmp_path))
    kernel = FakeKernel()

    async def actor(workspace_id: str, x_user: str = Header(), x_channel: str | None = Header(default=None)) -> Actor:
        return Actor(user_id=x_user, workspace_id=workspace_id, channel_id=x_channel)

    async def principal(x_user: str = Header()) -> Principal:
        return Principal(user_id=x_user, auth_method="session")

    class Conversations:
        async def get(self, *, conversation_id: str, workspace_id: str, user_id: str):
            if user_id != "alice" or conversation_id not in ("cloud", "device"):
                raise ConversationNotFound(conversation_id)
            return SimpleNamespace(source=DEVICE_SOURCE if conversation_id == "device" else "")

    app = FastAPI()
    app.include_router(build_plugin_pages_router(PluginPages(plugins.uploads, kernel, lambda w, u: f"{w}/{u}"),
                                                 Conversations(), actor))
    app.include_router(build_uploads_router(plugins.uploads, principal))
    installed = await plugins.uploads.install("boss", ws, "workspace", tgz(), ["cloud", "device"])
    await plugins.uploads.update("boss", ws, installed.id, mode="on", grants={"user:alice": "use"})

    async def trialed(value: bool) -> str:
        with in_workspace(ws):
            async with sessionmaker.begin() as session:
                row = await session.get(PluginInstallation, installed.id)
                row.trialed_digest = row.archive_digest if value else None
                return row.archive_digest
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://kw") as http:
        yield f"/api/workspaces/{ws}/plugin-pages", ws, http, kernel, installed.id, trialed


async def test_pages_are_only_for_people_the_plugin_is_on_for(env):
    base, ws, http, _, plugin_id, trialed = env
    alice, bob = {"x-user": "alice"}, {"x-user": "bob"}
    assert (await http.get(base, headers=alice)).json() == {"plugins": []}, "没试装通过的不加载"
    digest = await trialed(True)
    [page] = (await http.get(base, headers=alice)).json()["plugins"]
    assert page == {"id": plugin_id, "name": NAME, "title": NAME, "digest": digest, "service": "desk", "external": ["antd"],
                    "on_device": False, "default_hidden": True}
    code = await http.get(f"{base}/{digest}/client.js", headers=alice)
    assert code.text == CLIENT and "javascript" in code.headers["content-type"] and "immutable" in code.headers["cache-control"]

    assert (await http.get(base, headers=bob)).json() == {"plugins": []}
    assert (await http.get(f"{base}/{digest}/client.js", headers=bob)).status_code == 404
    assert (await http.get(f"{base}/{'0' * 64}/client.js", headers=alice)).status_code == 404
    assert (await http.get(base, headers={**alice, "x-channel": "ch"})).status_code == 403

    listed = (await http.get(f"/api/workspaces/{ws}/plugins/uploads", headers={"x-user": "boss"})).json()["plugins"][0]
    assert listed["page"]["client"]["places"] == ["page"], "上架的人看得到它占哪些位置"


@pytest.mark.parametrize("legacy", [False, True])
async def test_upgrade_keeps_existing_menu_default(env, sessionmaker, legacy):
    base, ws, http, _, plugin_id, _ = env
    if legacy:
        with in_workspace(ws):
            async with sessionmaker.begin() as session:
                row = await session.get(PluginInstallation, plugin_id)
                row.page = {key: value for key, value in row.page.items() if key != "default_hidden"}

    upgrade = await http.post(f"/api/workspaces/{ws}/plugins/uploads",
                              headers={"x-user": "boss", "content-type": "application/gzip"},
                              content=tgz(version="1.1.0"), params={"targets": "cloud,device"})
    assert upgrade.status_code == 201
    for params, user in [({"device": "true"}, "alice"), ({"shelf": "true"}, "boss")]:
        [page] = (await http.get(base, params=params, headers={"x-user": user})).json()["plugins"]
        assert page["id"] == plugin_id
        assert page["default_hidden"] is not legacy


async def test_the_desktop_app_also_gets_what_only_runs_on_this_computer(env):
    base, _ws, http, kernel, plugin_id, trialed = env
    alice = {"x-user": "alice"}
    listed = lambda user="alice": http.get(base, params={"device": "true"}, headers={"x-user": user})
    [page] = (await listed()).json()["plugins"]
    assert page["on_device"], "云端还没试装通过，这台电脑上照样能用"
    assert (await http.get(f"{base}/{page['digest']}/client.js", headers=alice)).text == CLIENT
    assert (await http.post(f"{base}/{plugin_id}/call", json={"method": "add"}, headers=alice)).status_code == 404
    assert kernel.calls == [], "后端在他电脑上，不去云端宿主"
    await trialed(True)
    [page] = (await listed()).json()["plugins"]
    assert not page["on_device"], "两边都能跑的用云端那份"
    assert (await listed("bob")).json() == {"plugins": []}


async def test_admins_arrange_menus_of_every_plugin_on_the_shelf(env, sessionmaker):
    """排左栏菜单时要列出空间里上架的全部插件页面，管理员自己没装也在；不是管理员、已停用、不是空间的都不列，后端也调不到。"""
    base, ws, http, kernel, plugin_id, trialed = env
    boss = {"x-user": "boss"}
    shelf = lambda user="boss": http.get(base, params={"shelf": "true"}, headers={"x-user": user})
    mode = lambda value: http.put(f"/api/workspaces/{ws}/plugins/uploads/{plugin_id}", json={"mode": value}, headers=boss)
    digest = await trialed(True)
    assert (await mode("optional")).status_code == 200
    assert (await http.get(base, headers=boss)).json() == {"plugins": []}, "上架了、自己没装"
    [page] = (await shelf()).json()["plugins"]
    assert (page["id"], page["digest"], page["on_device"]) == (plugin_id, digest, False)
    assert (await http.get(f"{base}/{digest}/client.js", headers=boss)).text == CLIENT
    assert (await http.post(f"{base}/{plugin_id}/call", json={"method": "add"}, headers=boss)).status_code == 404
    assert kernel.calls == []

    with in_workspace(ws):
        async with sessionmaker.begin() as session:
            (await session.get(PluginInstallation, plugin_id)).targets = ["device"]
    assert (await shelf()).json()["plugins"][0]["on_device"], "试装成功但只选择了本机，也不能标成能在网页端用"
    assert (await shelf("bob")).json() == {"plugins": []}
    assert (await http.get(f"{base}/{digest}/client.js", headers={"x-user": "bob"})).status_code == 404
    with in_workspace(ws):
        async with sessionmaker.begin() as session:
            (await session.get(PluginInstallation, plugin_id)).owner_user_id = "boss"
    assert (await shelf()).json() == {"plugins": []}, "个人插件只归自己，不进空间的菜单设置"
    with in_workspace(ws):
        async with sessionmaker.begin() as session:
            (await session.get(PluginInstallation, plugin_id)).owner_user_id = ""
    assert (await mode("off")).status_code == 200
    assert (await shelf()).json() == {"plugins": []}
    assert (await http.get(f"{base}/{digest}/client.js", headers=boss)).status_code == 404


async def test_a_conversation_lists_the_plugins_it_can_use(env):
    _base, ws, http, _kernel, plugin_id, trialed = env
    listed = lambda cid, user="alice", **extra: http.get(f"/api/workspaces/{ws}/conversations/{cid}/plugins",
                                                         headers={"x-user": user, **extra})
    mine = {"id": plugin_id, "name": NAME, "title": NAME, "tools": []}
    assert (await listed("cloud")).json() == {"plugins": []}, "没试装通过的云端对话里没有"
    assert (await listed("device")).json() == {"plugins": [mine]}
    await trialed(True)
    assert (await listed("cloud")).json() == {"plugins": [mine]}
    assert (await listed("cloud", "bob")).status_code == 404, "别人的对话"
    assert (await listed("cloud", **{"x-channel": "ch"})).status_code == 403


async def test_calls_go_to_the_host_as_the_signed_in_person(env):
    base, ws, http, kernel, plugin_id, trialed = env
    digest = await trialed(True)
    call = lambda user, method="add", **extra: http.post(
        f"{base}/{plugin_id}/call", json={"method": method, "args": ["1", {"a": 2}]}, headers={"x-user": user, **extra})
    assert (await call("alice")).json() == {"value": {"args": ["1", {"a": 2}]}}
    [sent] = kernel.calls
    assert (sent.plugin.digest, sent.owner.workspace_id, sent.owner.user_id, sent.token) == (digest, ws, "alice", f"{ws}/alice")
    assert sent.token not in repr(sent), "令牌不进日志"
    assert (await call("alice", "fail")).json() == {"error": "已经处理过了"}
    refused = await call("alice", "gone")
    assert refused.status_code == 409 and "gone" in refused.json()["detail"]
    assert (await call("alice", "__proto__")).status_code == 422
    kernel.calls.clear()
    assert (await call("bob")).status_code == 404
    assert (await call("alice", **{"x-channel": "ch"})).status_code == 403
    await trialed(False)
    assert (await call("alice")).status_code == 404
    assert kernel.calls == [], "没生效的都到不了宿主"


async def test_a_real_trial_lists_the_methods_for_pages(tmp_path):
    trial = PluginTrial(ProcessLauncher(runtime_dir=RUNTIME_HOST, root=tmp_path, node_bin=str(NODE_BIN), env={
        "KNOWWORK_MODEL": "deepseek-chat", "KNOWWORK_MODEL_BASE_URL": "http://127.0.0.1:1/x"}))

    async def run(label: str, service: str):
        async def load() -> bytes:
            return tgz()
        return await trial.run(label, HostPlugin(name=NAME, digest=label[0] * 64, load=load), [f"{NAME}/service"], service)

    good = await run("a-good", "desk")
    assert good.ok and good.methods == ("add", "list"), good
    wrong = await run("b-wrong", "deskk")
    assert not wrong.ok and "没有提供服务 deskk" in wrong.reason
