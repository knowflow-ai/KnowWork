"""个人助理（assistant/）：员工只看、只动自己的；空间开关关着时不能新接；管理员看全空间、开关、停用移除任何一个；
扫码进度只给发起人看；填已有应用的凭据接的先待绑定、给绑定码，只有主人能重新要码；官方就绪检查换成和渠道检查一样的中文；宿主没挂官方 IM 时 503；人被移出空间时他的机器人停用。
宿主那边用假的内核（真实宿主的管理接口见 runtime-host/tests/im-admin.test.mjs）。"""

import uuid

import httpx
import pytest
from fastapi import FastAPI, Header

from knowwork_server.access.service import AccessService
from knowwork_server.assistant import AssistantService, build_assistant_admin_router, build_my_assistant_router
from knowwork_server.auth.principal import Principal
from knowwork_server.kernel.contract import (
    ImBinding,
    ImBot,
    ImBotState,
    ImConflict,
    ImIssue,
    ImNotFound,
    ImOwner,
    ImProvision,
    ImReadiness,
    ImUnavailable,
)

pytestmark = pytest.mark.anyio


class FakeKernel:
    def __init__(self) -> None:
        self.bots: dict[str, ImBot] = {}
        self.provisions: dict[str, ImProvision] = {}
        self.down = False
        self.started: list[tuple[ImOwner, str]] = []
        self.created: list[tuple[ImOwner, str, str, str]] = []
        self.codes = 0

    def _up(self) -> None:
        if self.down:
            raise ImUnavailable("im_unavailable", "宿主没有挂官方 IM", 503)

    def add_bot(self, bot_id: str, owner: ImOwner, *, enabled: bool = True) -> None:
        self.bots[bot_id] = ImBot(id=bot_id, label=f"{owner.user_id}的助理", platform="lark", app_id=f"cli_{bot_id}",
                                  enabled=enabled, owner=owner, created_at=1,
                                  state=ImBotState(kind="running" if enabled else "stopped"))

    async def im_start_provision(self, owner: ImOwner, label: str) -> ImProvision:
        self._up()
        self.started.append((owner, label))
        run = ImProvision(id=f"p-{len(self.provisions) + 1}", state="waiting", owner=owner,
                          url="https://open.feishu.cn/page/x", code="ABCD")
        self.provisions[run.id] = run
        return run

    def _code(self) -> ImBinding:
        self.codes += 1
        return ImBinding(code=f"{self.codes:06d}", expires_at=600_000)

    async def im_create_bot(self, owner: ImOwner, label: str, app_id: str, secret: str) -> tuple[ImBot, ImBinding]:
        self._up()
        if any(bot.app_id == app_id for bot in self.bots.values()):
            raise ImConflict("bot_conflict", "这个飞书应用已经接成机器人了", 409)
        self.created.append((owner, label, app_id, secret))
        bot = ImBot(id=f"bot-{len(self.bots) + 1}", label=label, platform="lark", app_id=app_id, enabled=True,
                    owner=owner, created_at=1, state=ImBotState(kind="running"), bound=False)
        self.bots[bot.id] = bot
        return bot, self._code()

    async def im_issue_binding(self, bot_id: str) -> ImBinding:
        bot = await self.im_bot(bot_id)
        if bot.bound:
            raise ImConflict("bot_bound", "这个个人助理已经绑定主人了", 409)
        return self._code()

    async def im_provision(self, provision_id: str) -> ImProvision:
        self._up()
        if provision_id not in self.provisions:
            raise ImNotFound("provision_not_found", "这次扫码不存在或已过期", 404)
        return self.provisions[provision_id]

    async def im_cancel_provision(self, provision_id: str) -> None:
        run = await self.im_provision(provision_id)
        self.provisions[provision_id] = run.model_copy(update={"state": "cancelled"})

    async def im_bots(self, workspace_id: str, user_id: str | None = None) -> tuple[ImBot, ...]:
        self._up()
        return tuple(bot for bot in self.bots.values() if bot.owner.workspace_id == workspace_id
                     and (user_id is None or bot.owner.user_id == user_id))

    async def im_bot(self, bot_id: str) -> ImBot:
        self._up()
        if bot_id not in self.bots:
            raise ImNotFound("bot_not_found", "没有这个个人助理", 404)
        return self.bots[bot_id]

    async def im_check(self, bot_id: str) -> ImReadiness:
        await self.im_bot(bot_id)
        return ImReadiness(kind="incomplete", issues=(
            ImIssue(code="scopes", message="missing scopes", items=("im:chat:read",), url="https://open.feishu.cn/app/x"),
            ImIssue(code="something-new", message="Official message"),
        ))

    async def im_set_enabled(self, bot_id: str, enabled: bool) -> ImBot:
        bot = await self.im_bot(bot_id)
        self.bots[bot_id] = bot.model_copy(update={
            "enabled": enabled, "state": ImBotState(kind="running" if enabled else "stopped")})
        return self.bots[bot_id]

    async def im_remove(self, bot_id: str) -> None:
        await self.im_bot(bot_id)
        del self.bots[bot_id]


@pytest.fixture
async def env(sessionmaker):
    ws = "ws_" + uuid.uuid4().hex[:10]
    access = AccessService(sessionmaker)
    assert await access.reload()
    await access.create_workspace(workspace_id=ws, name="个人助理", owner_user_id="boss")
    for user in ("alice", "bob"):
        await access.add_member("boss", ws, user, "editor")
    kernel = FakeKernel()
    service = AssistantService(sessionmaker, access, kernel)

    async def principal(x_user: str = Header()) -> Principal:
        return Principal(user_id=x_user, auth_method="session")

    app = FastAPI()
    app.include_router(build_my_assistant_router(service, principal))
    app.include_router(build_assistant_admin_router(service, principal))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://kw") as http:
        yield ws, http, kernel, service, access


def by(user: str) -> dict:
    return {"x-user": user}


async def test_switch_is_off_by_default_and_only_admins_turn_it_on(env):
    ws, http, kernel, _, _ = env
    assert (await http.get(f"/api/workspaces/{ws}/me/assistant", headers=by("alice"))).json() == {"enabled": False, "bots": []}
    refused = await http.post(f"/api/workspaces/{ws}/me/assistant/provisions", json={"label": "alice的助理"}, headers=by("alice"))
    assert refused.status_code == 409 and kernel.started == [], "关着时不能新接"
    assert (await http.put(f"/api/workspaces/{ws}/assistant/settings", json={"enabled": True},
                           headers=by("alice"))).status_code == 403
    assert (await http.put(f"/api/workspaces/{ws}/assistant/settings", json={"enabled": True},
                           headers=by("boss"))).json() == {"enabled": True}
    assert (await http.get(f"/api/workspaces/{ws}/me/assistant", headers=by("alice"))).json()["enabled"] is True


async def test_scan_progress_is_only_for_who_started_it(env):
    ws, http, kernel, _, _ = env
    await http.put(f"/api/workspaces/{ws}/assistant/settings", json={"enabled": True}, headers=by("boss"))
    started = await http.post(f"/api/workspaces/{ws}/me/assistant/provisions", json={"label": "  alice 的 助理 "},
                              headers=by("alice"))
    assert started.status_code == 201
    run = started.json()
    assert (run["state"], run["url"], run["code"]) == ("waiting", "https://open.feishu.cn/page/x", "ABCD")
    assert kernel.started == [(ImOwner(workspace_id=ws, user_id="alice"), "alice 的 助理")]
    url = f"/api/workspaces/{ws}/me/assistant/provisions/{run['id']}"
    assert (await http.get(url, headers=by("alice"))).json()["state"] == "waiting"
    assert (await http.get(url, headers=by("bob"))).status_code == 404, "别人发起的扫码看不到"
    assert (await http.delete(url, headers=by("bob"))).status_code == 404
    assert (await http.delete(url, headers=by("alice"))).status_code == 204
    assert kernel.provisions[run["id"]].state == "cancelled"
    assert (await http.get(f"/api/workspaces/{ws}/me/assistant/provisions/p-404", headers=by("alice"))).status_code == 404


async def test_existing_app_starts_unbound_with_a_code_only_its_owner_can_renew(env):
    ws, http, kernel, _, _ = env
    url = f"/api/workspaces/{ws}/me/assistant/bots"
    body = {"label": " alice 的助理 ", "app_id": " cli_a ", "app_secret": " s3cret "}
    assert (await http.post(url, json=body, headers=by("alice"))).status_code == 409, "空间没开放时不能新接"
    await http.put(f"/api/workspaces/{ws}/assistant/settings", json={"enabled": True}, headers=by("boss"))
    created = await http.post(url, json=body, headers=by("alice"))
    assert created.status_code == 201
    result = created.json()
    assert kernel.created == [(ImOwner(workspace_id=ws, user_id="alice"), "alice 的助理", "cli_a", "s3cret")]
    assert (result["bot"]["id"], result["bot"]["bound"]) == ("bot-1", False)
    assert result["binding"] == {"code": "000001", "expires_at": 600_000}
    assert "s3cret" not in created.text, "密钥不回给页面"
    mine = (await http.get(f"/api/workspaces/{ws}/me/assistant", headers=by("alice"))).json()["bots"]
    assert [(bot["id"], bot["bound"]) for bot in mine] == [("bot-1", False)]

    renew = f"{url}/bot-1/binding"
    assert (await http.post(renew, headers=by("bob"))).status_code == 404, "别人的机器人要不了码"
    assert (await http.post(renew, headers=by("alice"))).json() == {"code": "000002", "expires_at": 600_000}
    kernel.bots["bot-1"] = kernel.bots["bot-1"].model_copy(update={"bound": True})
    bound = await http.post(renew, headers=by("alice"))
    assert bound.status_code == 409 and "已经绑定" in bound.json()["detail"]

    again = await http.post(url, json={**body, "label": "再接一次"}, headers=by("bob"))
    assert again.status_code == 409 and "已经接成个人助理" in again.json()["detail"]
    for bad in ({**body, "app_id": "cli a"}, {**body, "app_secret": "   "}, {**body, "extra": 1}):
        assert (await http.post(url, json=bad, headers=by("alice"))).status_code == 422, bad
    assert len(kernel.created) == 1


async def test_members_see_and_change_only_their_own_bots(env):
    ws, http, kernel, _, _ = env
    kernel.add_bot("bot-a", ImOwner(workspace_id=ws, user_id="alice"))
    kernel.add_bot("bot-b", ImOwner(workspace_id=ws, user_id="bob"))
    kernel.add_bot("bot-x", ImOwner(workspace_id="ws_other", user_id="alice"))
    mine = (await http.get(f"/api/workspaces/{ws}/me/assistant", headers=by("alice"))).json()["bots"]
    assert [(bot["id"], bot["state"], bot["user_id"]) for bot in mine] == [("bot-a", "running", "alice")]
    for method, suffix in (("GET", "/check"), ("PATCH", ""), ("DELETE", "")):
        for bot_id in ("bot-b", "bot-x"):
            response = await http.request(method, f"/api/workspaces/{ws}/me/assistant/bots/{bot_id}{suffix}",
                                          json={"enabled": False} if method == "PATCH" else None, headers=by("alice"))
            assert response.status_code == 404, (method, bot_id)
    stopped = await http.patch(f"/api/workspaces/{ws}/me/assistant/bots/bot-a", json={"enabled": False}, headers=by("alice"))
    assert (stopped.json()["enabled"], stopped.json()["state"]) == (False, "stopped")
    assert (await http.delete(f"/api/workspaces/{ws}/me/assistant/bots/bot-a", headers=by("alice"))).status_code == 204
    assert set(kernel.bots) == {"bot-b", "bot-x"}


async def test_admins_see_the_whole_workspace_and_can_stop_anyone(env):
    ws, http, kernel, _, _ = env
    kernel.add_bot("bot-a", ImOwner(workspace_id=ws, user_id="alice"))
    kernel.add_bot("bot-b", ImOwner(workspace_id=ws, user_id="bob"))
    kernel.add_bot("bot-x", ImOwner(workspace_id="ws_other", user_id="carol"))
    assert (await http.get(f"/api/workspaces/{ws}/assistant", headers=by("alice"))).status_code == 403
    listed = (await http.get(f"/api/workspaces/{ws}/assistant", headers=by("boss"))).json()
    assert sorted((bot["id"], bot["user_id"]) for bot in listed["bots"]) == [("bot-a", "alice"), ("bot-b", "bob")]
    assert (await http.patch(f"/api/workspaces/{ws}/assistant/bots/bot-b", json={"enabled": False},
                             headers=by("boss"))).json()["enabled"] is False
    assert (await http.patch(f"/api/workspaces/{ws}/assistant/bots/bot-x", json={"enabled": False},
                             headers=by("boss"))).status_code == 404, "别的空间的不归这里的管理员管"
    assert (await http.delete(f"/api/workspaces/{ws}/assistant/bots/bot-a", headers=by("boss"))).status_code == 204
    assert set(kernel.bots) == {"bot-b", "bot-x"}


async def test_check_reads_like_the_channel_check(env):
    ws, http, kernel, _, _ = env
    kernel.add_bot("bot-a", ImOwner(workspace_id=ws, user_id="alice"))
    report = (await http.get(f"/api/workspaces/{ws}/me/assistant/bots/bot-a/check", headers=by("alice"))).json()
    assert report["state"] == "incomplete"
    assert report["issues"][0] == {"code": "scopes", "message": "发布的版本里缺这些权限", "items": ["im:chat:read"],
                                   "url": "https://open.feishu.cn/app/x"}
    assert report["issues"][1]["message"] == "Official message", "没对上的问题码照登官方原文"


async def test_host_without_the_official_im_is_a_503(env):
    ws, http, kernel, _, _ = env
    kernel.down = True
    response = await http.get(f"/api/workspaces/{ws}/me/assistant", headers=by("alice"))
    assert response.status_code == 503 and "暂时用不了" in response.json()["detail"]


async def test_removing_a_member_stops_their_bots(env, sessionmaker):
    ws, _, kernel, service, _ = env
    kernel.add_bot("bot-a", ImOwner(workspace_id=ws, user_id="alice"))
    kernel.add_bot("bot-b", ImOwner(workspace_id=ws, user_id="bob"))
    async with sessionmaker() as session:
        await service.forget_member(session, ws, "alice")
    assert (kernel.bots["bot-a"].enabled, kernel.bots["bot-b"].enabled) == (False, True)
    kernel.down = True
    async with sessionmaker() as session:
        await service.forget_member(session, ws, "bob")  # 宿主连不上只记日志，不挡移出
