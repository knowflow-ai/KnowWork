"""左栏菜单的空间设置（sidebar_menu/）：没设过是空的；空间所有者、管理员能存能恢复默认，成员只能读；一个空间一份，
互不影响；只收站内地址，同一个菜单只能出现一次。"""

import uuid

import httpx
import pytest
from fastapi import FastAPI, Header

from knowwork_server.access.service import AccessService
from knowwork_server.auth.principal import Principal
from knowwork_server.sidebar_menu import SidebarMenuService, build_router

pytestmark = pytest.mark.anyio
ITEMS = [{"key": "/library", "place": "main"}, {"key": "/skills", "place": "more"},
         {"key": "/metrics", "place": "hidden"}]


@pytest.fixture
async def env(sessionmaker):
    ws, other = ("ws_" + uuid.uuid4().hex[:10] for _ in range(2))
    access = AccessService(sessionmaker)
    assert await access.reload()
    for workspace in (ws, other):
        await access.create_workspace(workspace_id=workspace, name="菜单", owner_user_id="boss")
        await access.add_member("boss", workspace, "alice", "editor")
        await access.add_member("boss", workspace, "admin", "admin")

    async def principal(x_user: str = Header()) -> Principal:
        return Principal(user_id=x_user, auth_method="session")

    app = FastAPI()
    app.include_router(build_router(SidebarMenuService(sessionmaker, access), principal, principal))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://kw") as http:
        yield f"/api/workspaces/{ws}/menu", f"/api/workspaces/{other}/menu", http


def by(user: str) -> dict:
    return {"x-user": user}


async def test_admin_saves_and_resets_for_one_workspace(env):
    path, other, http = env
    assert (await http.get(path, headers=by("alice"))).json() == {"items": None}
    for actor, items in (("boss", ITEMS), ("admin", ITEMS[::-1])):
        saved = await http.put(path, json={"items": items}, headers=by(actor))
        assert (saved.status_code, saved.json()) == (200, {"items": items})
        assert (await http.get(path, headers=by("alice"))).json() == {"items": items}
    assert (await http.get(other, headers=by("alice"))).json() == {"items": None}, "别的空间不受影响"
    assert (await http.delete(path, headers=by("boss"))).status_code == 204
    assert (await http.get(path, headers=by("alice"))).json() == {"items": None}


async def test_names_belong_to_workspace_and_survive_reordering(env):
    path, other, http = env
    items = [{"key": "@new-chat", "place": "main", "label": "开始会话"},
             {"key": "/p/report", "place": "more", "label": "报表"},
             {"key": "@more", "place": "main", "label": "更多应用"}, *ITEMS]
    body = [{**items[0], "label": "  开始会话  "}, *items[1:]]
    saved = await http.put(path, json={"items": body}, headers=by("admin"))
    assert saved.json() == {"items": items}
    assert (await http.get(path, headers=by("alice"))).json() == {"items": items}
    assert (await http.get(other, headers=by("alice"))).json() == {"items": None}
    assert (await http.delete(path, headers=by("admin"))).status_code == 204
    assert (await http.get(path, headers=by("alice"))).json() == {"items": None}


async def test_members_cannot_change_it(env):
    path, _, http = env
    await http.put(path, json={"items": ITEMS}, headers=by("boss"))
    assert (await http.put(path, json={"items": []}, headers=by("alice"))).status_code == 403
    assert (await http.delete(path, headers=by("alice"))).status_code == 403
    assert (await http.get(path, headers=by("alice"))).json() == {"items": ITEMS}


@pytest.mark.parametrize("items", [
    [ITEMS[0], ITEMS[0]], [{"key": "//evil.example", "place": "main"}], [{"key": "https://evil.example", "place": "main"}],
    [{"key": "/library", "place": "top"}], [{"key": "/library"}],
    [{"key": "@more", "place": "hidden", "label": "更多应用"}],
    [{"key": "@new-chat", "place": "main"}], [{"key": "@unknown", "place": "main", "label": "菜单"}],
    *[[{**ITEMS[0], "label": label}] for label in ("  ", "a\nb", "a\x00b", "字" * 25)],
    [{"key": f"/x{n}", "place": "main"} for n in range(201)]])
async def test_bad_settings_are_rejected(env, items):
    path, _, http = env
    assert (await http.put(path, json={"items": items}, headers=by("boss"))).status_code == 422
    assert (await http.get(path, headers=by("boss"))).json() == {"items": None}
