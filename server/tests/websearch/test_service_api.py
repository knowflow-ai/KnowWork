"""联网搜索：空间设置（权限、Key 只写不读、换服务商清 Key）、会话钩子（没配收搜索、云端没沙箱收读取）、宿主回调（每次按当前
授权与设置再判、错误给中文、成功才记用量）。服务商用模拟传输，不发真实请求。"""

import json
import uuid

import httpx
import pytest
from fastapi import FastAPI, Header

from knowwork_server.access.service import AccessService
from knowwork_server.auth.principal import Principal
from knowwork_server.tools.service import ToolAccessError
from knowwork_server.tools.tokens import ToolTokenClaims
from knowwork_server.websearch import (
    PLUGIN_KEY,
    WebSearchService,
    build_internal_router,
    build_router,
    builtin_providers,
)

pytestmark = pytest.mark.anyio

KEY = "test-key-for-web-search-1234"
SEARCH, FETCH = "/internal/extensions/web/search", "/internal/extensions/web/fetch"


class Tokens:
    """令牌就是「空间:人:会话」，认不出的按令牌无效拒绝。"""

    def verify(self, token: str) -> ToolTokenClaims:
        parts = token.split(":")
        if len(parts) != 3:
            raise ToolAccessError(401, "unauthorized", "令牌无效")
        return ToolTokenClaims(workspace_id=parts[0], user_id=parts[1], session_id=parts[2], tools=frozenset(),
                               expires_at=0, token_id="t")


class Upstream:
    """DeepSeek 的替身：记下请求，按 status 回。"""

    def __init__(self) -> None:
        self.requests: list[httpx.Request] = []
        self.status = 200

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if self.status != 200:
            return httpx.Response(self.status, json={"error": {"message": "上游说明"}})
        if request.url.path.endswith("/fetch"):
            return httpx.Response(200, json={"content": "# 正文"})
        return httpx.Response(200, json={"results": [
            {"url": "https://example.com/a", "title": "标题", "snippet": "摘要", "date": "2026-12-01"}]})

    def body(self) -> dict:
        return json.loads(self.requests[-1].content)


class World:
    def __init__(self, sessionmaker, access, ws: str) -> None:
        self.ws, self.access, self.upstream = ws, access, Upstream()
        self.enabled = {"boss", "alice"}
        self.now = 0.0
        self.sandbox_off = self._service(sessionmaker, sandbox=False)
        self.service = self._service(sessionmaker, sandbox=True)

    def _service(self, sessionmaker, *, sandbox: bool) -> WebSearchService:
        async def plugins_of(workspace_id: str, user_id: str) -> tuple[str, ...]:
            return (PLUGIN_KEY,) if user_id in self.enabled else ()

        return WebSearchService(sessionmaker, "0" * 64, self.access, builtin_providers(), plugins_of=plugins_of,
                                sandbox=sandbox, http=httpx.AsyncClient(transport=httpx.MockTransport(self.upstream)),
                                clock=lambda: self.now)

    def as_(self, user: str) -> dict:
        return {"authorization": f"Bearer {self.ws}:{user}:c_1"}


@pytest.fixture
async def world(sessionmaker):
    ws = "ws_" + uuid.uuid4().hex[:10]
    access = AccessService(sessionmaker)
    assert await access.reload()
    await access.create_workspace(workspace_id=ws, name="搜索", owner_user_id="boss")
    await access.add_member("boss", ws, "alice", "editor")
    world = World(sessionmaker, access, ws)

    async def principal(x_user: str = Header()) -> Principal:
        return Principal(user_id=x_user, auth_method="session")

    app = FastAPI()
    app.include_router(build_router(world.service, principal))
    app.include_router(build_internal_router(world.service, Tokens()))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://kw") as http:
        world.http, world.path = http, f"/api/workspaces/{ws}/web-search"
        yield world


async def save(world, user="boss", **overrides) -> httpx.Response:
    body = {"provider": "deepseek", "api_key": KEY, **overrides}
    return await world.http.put(world.path, json=body, headers={"x-user": user})


async def test_only_admins_configure_and_the_key_is_never_returned(world):
    first = await world.http.get(world.path, headers={"x-user": "boss"})
    assert first.status_code == 200 and first.json()["provider"] is None and first.json()["fetch_mode"] == "local"
    assert [p["id"] for p in first.json()["providers"]] == ["deepseek"]
    assert (await world.http.get(world.path, headers={"x-user": "alice"})).status_code == 403
    assert (await save(world, "alice")).status_code == 403

    saved = await save(world)
    assert saved.status_code == 200 and saved.json()["api_key_set"] is True and saved.json()["api_key_last4"] == KEY[-4:]
    assert KEY not in saved.text
    kept = await world.http.put(world.path, json={"provider": "deepseek", "count": 5}, headers={"x-user": "boss"})
    assert kept.json()["api_key_set"] is True and kept.json()["count"] == 5, "不传 Key 是不改"


async def test_invalid_settings_are_refused_and_dropping_the_provider_clears_the_key(world):
    assert (await save(world, api_key=None)).status_code == 422, "选了服务商就要有 Key"
    assert (await save(world, provider="nope")).status_code == 422
    assert (await save(world, base_url="ftp://x")).status_code == 422
    assert (await save(world, provider=None, fetch_mode="provider")).status_code == 422, "没有服务商不能交给它读取"
    await save(world)
    off = await world.http.put(world.path, json={"provider": None}, headers={"x-user": "boss"})
    assert off.json()["api_key_set"] is False
    again = await world.http.put(world.path, json={"provider": "deepseek"}, headers={"x-user": "boss"})
    assert again.status_code == 422, "换过服务商，原来的 Key 不留"


async def test_testing_uses_the_form_or_the_saved_key_and_does_not_save(world):
    probe = {"provider": "deepseek"}
    assert (await world.http.post(world.path + "/test", json=probe, headers={"x-user": "boss"})).status_code == 422
    ok = await world.http.post(world.path + "/test", json={**probe, "api_key": KEY}, headers={"x-user": "boss"})
    assert ok.json()["ok"] is True and world.upstream.requests[-1].headers["authorization"] == f"Bearer {KEY}"
    view = await world.http.get(world.path, headers={"x-user": "boss"})
    assert view.json()["api_key_set"] is False and view.json()["usage"] == [], "测试不保存、不记用量"
    world.upstream.status = 401
    bad = await world.http.post(world.path + "/test", json={**probe, "api_key": KEY}, headers={"x-user": "boss"})
    assert bad.json()["ok"] is False and "API Key" in bad.json()["message"]


async def test_session_hooks_take_away_what_cannot_work(world):
    """没配服务商收掉搜索；自己抓在云端要会话沙箱，没开就收掉读取；用户设备上不看沙箱；交给服务商读取的不要沙箱。"""
    on, off, ws = world.service, world.sandbox_off, world.ws
    assert await on.session_settings(ws, "alice") == {"fetch": "local"}
    assert await on.session_denied(ws, "alice", False) == ("web_search",)
    assert await off.session_denied(ws, "alice", False) == ("web_search", "web_fetch")
    assert await off.session_denied(ws, "alice", True) == ("web_search",)

    await save(world, fetch_mode="provider")
    world.now += 6  # 别的进程（这里是另一个实例）缓存过几秒就看到新设置
    assert await on.session_denied(ws, "alice", False) == ()
    assert await off.session_settings(ws, "alice") == {"fetch": "remote"}
    assert await off.session_denied(ws, "alice", False) == ()


async def test_search_callback_maps_results_counts_usage_and_respects_settings(world):
    await save(world, count=5)
    found = await world.http.post(SEARCH, json={"query": "新闻", "maxResults": 20, "question": "今天有什么新闻"},
                                  headers=world.as_("alice"))
    assert found.status_code == 200
    assert found.json()["sources"][0]["url"] == "https://example.com/a" and found.json()["sources"][0]["title"] == "标题"
    assert world.upstream.body()["count"] == 5, "不超过管理员定的条数"
    assert world.upstream.body()["ori_question"] == "今天有什么新闻"
    await save(world, send_question=False)
    await world.http.post(SEARCH, json={"query": "新闻", "question": "原话"}, headers=world.as_("alice"))
    assert "ori_question" not in world.upstream.body()
    usage = (await world.http.get(world.path, headers={"x-user": "boss"})).json()["usage"]
    assert usage == [{"user_id": "alice", "provider": "deepseek", "searches": 2, "fetches": 0}]


async def test_callbacks_check_membership_plugin_and_configuration_every_time(world):
    async def code(path=SEARCH, headers=None, **body):
        answer = await world.http.post(path, json=body or {"query": "x"}, headers=headers or world.as_("alice"))
        return answer.status_code, answer.json()["error"]["code"]

    assert await code() == (409, "not_configured")
    await save(world)
    assert await code(headers={"authorization": "Bearer bad"}) == (401, "unauthorized")
    assert await code(headers=world.as_("mallory")) == (403, "forbidden")
    assert await code(FETCH, url="https://example.com") == (409, "fetch_local"), "自己抓的不经这里"
    world.enabled = {"boss"}
    assert await code() == (403, "disabled")
    assert world.upstream.requests == [], "被拒的都没有发给服务商"


async def test_provider_fetch_and_provider_errors(world):
    await save(world, fetch_mode="provider")
    read = await world.http.post(FETCH, json={"url": "https://example.com/a"}, headers=world.as_("alice"))
    assert read.json() == {"url": "https://example.com/a", "statusCode": 200,
                           "body": {"kind": "text", "content": "# 正文"}, "truncated": False}
    assert (await world.http.post(FETCH, json={"url": "file:///etc/passwd"}, headers=world.as_("alice"))).status_code == 422
    for status, code in ((401, "unauthorized"), (402, "quota"), (429, "rate_limited"), (404, "not_found"), (503, "unavailable")):
        world.upstream.status = status
        failed = await world.http.post(FETCH, json={"url": "https://example.com/a"}, headers=world.as_("alice"))
        assert failed.json()["error"]["code"] == code and KEY not in failed.text
    usage = (await world.http.get(world.path, headers={"x-user": "boss"})).json()["usage"]
    assert usage[0]["fetches"] == 1, "只记成功的"
