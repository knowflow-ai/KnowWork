"""宿主替用户装个人插件（plugins/host_uploads.py）：带这段对话的工具令牌，按令牌里的人和空间当作他自己上传——同一条管道、
同样的检查；只认这个人自己的个人插件（问、列、取别人的当作没有）；改已有插件时列出、取回压缩包，同名再装是升级；
空间不允许成员装个人插件时照样拒；令牌不对 401。个人插件只给本机对话用（只有一个共享宿主，网页端没有个人插件）：问云端
的一律不能装；本机宿主走公开入口，装插件照样记审计。"""

import io
import json
import tarfile
import uuid
from types import SimpleNamespace

import httpx
import pytest
from fastapi import FastAPI

from knowwork_server.access.service import AccessService
from knowwork_server.audit.middleware import AuditMiddleware
from knowwork_server.plugins import build_plugins
from knowwork_server.plugins.host_uploads import PUBLIC_PREFIX, build_host_uploads_router
from knowwork_server.plugins.uploads import PluginSettings
from knowwork_server.skills.blobstore import LocalBlobStore

pytestmark = pytest.mark.anyio
URL = "/internal/extensions/plugin-uploads"


def tgz(name: str = "kw-made-desk") -> bytes:
    manifest = {"name": name, "version": "1.0.0", "dsh": {"bundle": {"patch": "./cordis.patch.yml"}},
                "knowwork": {"tools": ["desk_status"], "ui": [
                    {"id": "desk", "title": "台账", "placement": "panel", "app": "ui/desk.jsx"}]}}
    files = {"package.json": json.dumps(manifest).encode(), "cordis.patch.yml": f"- insert:\n    - id: '{name}:main'\n      name: '{name}'\n".encode(),
             "index.js": b"export function apply() {}\n", "ui/desk.jsx": b"export default function App() { return null; }\n"}
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
        for path, content in files.items():
            info = tarfile.TarInfo(f"package/{path}")
            info.size = len(content)
            archive.addfile(info, io.BytesIO(content))
    return buffer.getvalue()


@pytest.fixture
async def env(sessionmaker, tmp_path):
    ws = "ws_" + uuid.uuid4().hex[:10]
    access = AccessService(sessionmaker)
    assert await access.reload()
    await access.create_workspace(workspace_id=ws, name="造插件", owner_user_id="boss")
    for user in ("alice", "bob"):
        await access.add_member("boss", ws, user, "editor")
    plugins = build_plugins(sessionmaker, access, LocalBlobStore(tmp_path))

    def verify(token: str):
        if not token.startswith("tok-"):
            raise ValueError("bad token")
        return SimpleNamespace(workspace_id=ws, session_id="c1", user_id=token.removeprefix("tok-"))

    app = FastAPI()
    app.include_router(build_host_uploads_router(plugins.uploads, verify))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://kw") as http:
        yield ws, http, plugins


def as_user(user: str, **extra) -> dict:
    return {"authorization": f"Bearer tok-{user}", **extra}


async def test_the_host_installs_a_personal_plugin_for_the_tokens_owner(env):
    _ws, http, _plugins = env
    made = await http.post(f"{URL}/install?targets=device", content=tgz(),
                           headers=as_user("alice", **{"content-type": "application/gzip"}))
    assert made.status_code == 201, made.text
    body = made.json()
    assert (body["scope"], body["owner"], body["name"]) == ("personal", "alice", "kw-made-desk")
    assert body["ui"][0]["placement"] == "panel", "界面清单照常读出来"
    plugin_id = body["id"]

    mine = await http.get(f"{URL}/{plugin_id}", headers=as_user("alice"))
    assert mine.status_code == 200 and mine.json()["enabled"] is True
    assert (await http.get(f"{URL}/{plugin_id}", headers=as_user("bob"))).status_code == 404, "别人的当作没有"


async def test_lists_and_returns_own_plugins_for_editing(env):
    ws, http, plugins = env
    made = await http.post(f"{URL}/install", content=tgz(), headers=as_user("alice", **{"content-type": "application/gzip"}))
    plugin_id = made.json()["id"]
    listed = (await http.get(URL, headers=as_user("alice"))).json()["items"]
    assert [(item["id"], item["name"]) for item in listed] == [(plugin_id, "kw-made-desk")]
    assert "components" not in listed[0], "大字段不给"
    assert (await http.get(URL, headers=as_user("bob"))).json()["items"] == [], "只列自己的"
    # 云端对话里没有个人插件：问云端的开工前就说清楚
    listed_now = (await http.get(URL, headers=as_user("alice"))).json()
    assert listed_now["can_install"] is False and "只给桌面端的本机对话用" in listed_now["reason"]

    got = await http.get(f"{URL}/{plugin_id}/archive", headers=as_user("alice"))
    assert got.status_code == 200 and got.headers["content-type"] == "application/gzip"
    with tarfile.open(fileobj=io.BytesIO(got.content), mode="r:gz") as archive:
        assert "package/index.js" in archive.getnames()
    assert (await http.get(f"{URL}/{plugin_id}/archive", headers=as_user("bob"))).status_code == 404, "别人的取不到"

    # 关着的也能取回来改；同名再装一次是升级，还是那一个插件
    await plugins.uploads.switch("alice", ws, plugin_id, False)
    assert (await http.get(f"{URL}/{plugin_id}/archive", headers=as_user("alice"))).status_code == 200
    again = await http.post(f"{URL}/install", content=tgz(), headers=as_user("alice", **{"content-type": "application/gzip"}))
    assert again.json()["id"] == plugin_id


async def test_same_checks_as_a_users_own_upload(env):
    ws, http, plugins = env
    assert (await http.post(f"{URL}/install", content=tgz(), headers={"content-type": "application/gzip"})).status_code == 401
    assert (await http.post(f"{URL}/install", content=tgz(),
                            headers={"authorization": "Bearer nope", "content-type": "application/gzip"})).status_code == 401
    assert (await http.post(f"{URL}/install", content=b"not a tarball",
                            headers=as_user("alice", **{"content-type": "application/gzip"}))).status_code == 422
    await plugins.uploads.set_settings("boss", ws, PluginSettings(allow_personal=False))
    listed = (await http.get(URL, headers=as_user("alice"))).json()
    assert listed["can_install"] is False and "没有开放成员安装个人插件" in listed["reason"], "开工前就说清楚"
    refused = await http.post(f"{URL}/install", content=tgz(), headers=as_user("alice", **{"content-type": "application/gzip"}))
    assert refused.status_code in (403, 422), refused.text
    assert (await http.get(f"{URL}/pi_{'0' * 32}", headers=as_user("alice"))).status_code == 404


async def test_personal_plugins_are_for_device_conversations_only(env):
    """个人插件只给本机对话用：问云端的不能装；装给本机看空间允不允许给本机对话装；不给适用于的默认装给本机，
    明说只要云端的拒绝。"""
    ws, http, plugins = env
    cloud = (await http.get(URL, headers=as_user("alice"))).json()
    device = (await http.get(f"{URL}?target=device", headers=as_user("alice"))).json()
    assert cloud["can_install"] is False
    assert (device["can_install"], device["reason"]) == (True, "")
    assert (await http.get(f"{URL}?target=moon", headers=as_user("alice"))).status_code == 422

    made = await http.post(f"{URL}/install", content=tgz(), headers=as_user("alice", **{"content-type": "application/gzip"}))
    assert made.status_code == 201 and made.json()["targets"] == ["device"]
    assert [item.name for item in await plugins.uploads.effective(ws, "alice", "device")] == ["kw-made-desk"]
    assert await plugins.uploads.effective(ws, "alice", "cloud") == ()
    cloud_only = await http.post(f"{URL}/install?targets=cloud", content=tgz(),
                                 headers=as_user("alice", **{"content-type": "application/gzip"}))
    assert cloud_only.status_code == 422 and "本机对话" in cloud_only.json()["detail"]

    await plugins.uploads.set_settings("boss", ws, PluginSettings(allow_personal=True, allow_personal_device=False))
    device = (await http.get(f"{URL}?target=device", headers=as_user("alice"))).json()
    assert device["can_install"] is False and "本机对话" in device["reason"]
    refused = await http.post(f"{URL}/install?targets=device", content=tgz(),
                              headers=as_user("alice", **{"content-type": "application/gzip"}))
    assert refused.status_code == 422 and "本机对话" in refused.json()["detail"]


async def test_the_public_entry_records_the_install_for_the_person_and_space(sessionmaker, tmp_path):
    """本机宿主经公开入口装插件：同一套接口；公开应用的审计记下谁在哪个空间装的（路径上没有空间，取令牌里的）。"""
    ws = "ws_" + uuid.uuid4().hex[:10]
    access = AccessService(sessionmaker)
    assert await access.reload()
    await access.create_workspace(workspace_id=ws, name="造插件", owner_user_id="boss")
    await access.add_member("boss", ws, "alice", "editor")
    plugins = build_plugins(sessionmaker, access, LocalBlobStore(tmp_path))

    def verify(token: str):
        return SimpleNamespace(workspace_id=ws, session_id="c_local", user_id=token.removeprefix("tok-"))

    class Sink:
        def __init__(self) -> None:
            self.events: list = []

        async def record(self, event):
            self.events.append(event)

    sink = Sink()
    app = FastAPI()
    app.add_middleware(AuditMiddleware, sink=sink, default_workspace_id="default")
    app.include_router(build_host_uploads_router(plugins.uploads, verify, path_prefix=PUBLIC_PREFIX))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://kw") as http:
        made = await http.post(f"{PUBLIC_PREFIX}/install?targets=device", content=tgz(),
                               headers=as_user("alice", **{"content-type": "application/gzip"}))
        assert made.status_code == 201, made.text
        assert (await http.get(f"{PUBLIC_PREFIX}?target=device", headers=as_user("alice"))).json()["can_install"]
    [event] = sink.events
    assert (event.workspace_id, event.actor_id, event.action) == (ws, "alice", "plugin.upload_personal")
    assert (event.resource_type, event.resource_id) == ("plugin", made.json()["id"])
    assert event.detail["conversation"] == "c_local"
