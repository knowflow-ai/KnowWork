"""插件数据（plugins/data.py）：插件留下来的数据存在业务服务，按「空间 + 人 + 插件」分开；宿主带按人签的插件数据令牌来存取。
- 只认插件数据令牌（别的受众、别人的、过期的都不认），存的是令牌归属的那个人的；
- 插件要对这个人生效（不生效的插件既读不到也写不了）；
- 单个值、键、每人每个插件的条数与总量都有上限，超了说明原因；
- 按前缀列，分页往下翻；
- 和生产一样用不是表主人的应用账号连库，行级安全按空间隔开。"""

from types import SimpleNamespace

import httpx
import pytest
from fastapi import FastAPI

from knowwork_server.db.base import make_engine, make_workspace_sessionmaker
from knowwork_server.db.migrate import MAIN_LINE, upgrade_to_head
from knowwork_server.kernel.tokens import TokenOwner, TokenSigner, derive_key
from knowwork_server.plugins.data import PLUGIN_DATA_AUDIENCE, Limits, PluginData, build_plugin_data_router

pytestmark = pytest.mark.anyio
SIGNER = TokenSigner(derive_key("s" * 40, "host-callback"))
EFFECTIVE = {("ws_a", "alice"): {"@kw-demo/desk", "@kw-demo/notes"}, ("ws_a", "bob"): {"@kw-demo/desk"},
             ("ws_b", "alice"): {"@kw-demo/desk"}}


def token(user: str = "alice", workspace: str = "ws_a", audience: str = PLUGIN_DATA_AUDIENCE, ttl: int = 60) -> str:
    return SIGNER.issue(audience=audience, workspace_id=workspace, ttl_seconds=ttl, owner=TokenOwner(workspace, user))


@pytest.fixture
async def http(app_db):
    await upgrade_to_head(app_db.owner_url, app_role=app_db.role, branches=MAIN_LINE)
    engine = make_engine(app_db.app_url)

    async def effective(workspace_id: str, user_id: str) -> frozenset[str]:
        return frozenset(EFFECTIVE.get((workspace_id, user_id), ()))

    service = PluginData(make_workspace_sessionmaker(engine), effective,
                         limits=Limits(value_bytes=1024, keys=3, total_bytes=2048, page=2))
    def session_token(raw: str):
        """共享宿主里的插件按调用人存取：带的是这段会话的工具令牌（这里用 tool-<人> 扮演）。"""
        if not raw.startswith("tool-"):
            raise ValueError("bad tool token")
        return SimpleNamespace(workspace_id="ws_a", user_id=raw.removeprefix("tool-"), session_id="c1")

    app = FastAPI()
    app.include_router(build_plugin_data_router(service, SIGNER, tool_tokens=session_token))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://internal") as client:
        yield client
    await engine.dispose()


async def call(http, op: str, body: dict, *, auth: str | None = None) -> httpx.Response:
    return await http.post(f"/internal/extensions/plugin-data/{op}", json=body,
                           headers={"authorization": f"Bearer {auth if auth is not None else token()}"})


async def test_values_are_kept_per_person_and_per_plugin(http):
    desk = {"plugin": "@kw-demo/desk"}
    assert (await call(http, "set", {**desk, "key": "contract:1", "value": {"name": "采购合同", "amount": 48}})).status_code == 200
    assert (await call(http, "get", {**desk, "key": "contract:1"})).json() == {"found": True, "value": {"name": "采购合同", "amount": 48}}
    assert (await call(http, "get", {**desk, "key": "contract:2"})).json() == {"found": False, "value": None}
    other_plugin = await call(http, "get", {"plugin": "@kw-demo/notes", "key": "contract:1"})
    assert other_plugin.json()["found"] is False, "别的插件看不到"
    other_person = await call(http, "get", {**desk, "key": "contract:1"}, auth=token("bob"))
    assert other_person.json()["found"] is False, "别人看不到"
    other_space = await call(http, "get", {**desk, "key": "contract:1"}, auth=token("alice", "ws_b"))
    assert other_space.json()["found"] is False, "别的空间看不到"

    assert (await call(http, "set", {**desk, "key": "contract:1", "value": "改过"})).status_code == 200
    assert (await call(http, "get", {**desk, "key": "contract:1"})).json()["value"] == "改过", "存同一个键是整体覆盖"
    assert (await call(http, "delete", {**desk, "key": "contract:1"})).json() == {"deleted": True}
    assert (await call(http, "delete", {**desk, "key": "contract:1"})).json() == {"deleted": False}


async def test_list_by_prefix_in_key_order_with_pages(http):
    desk = {"plugin": "@kw-demo/desk"}
    for key in ("contract:2", "batch:1", "contract:1"):
        await call(http, "set", {**desk, "key": key, "value": key})
    first = (await call(http, "list", {**desk, "prefix": "contract:"})).json()
    assert first == {"entries": [{"key": "contract:1", "value": "contract:1"}, {"key": "contract:2", "value": "contract:2"}],
                     "next": None}
    everything = (await call(http, "list", {**desk, "prefix": ""})).json()
    assert [e["key"] for e in everything["entries"]] == ["batch:1", "contract:1"] and everything["next"] == "contract:1"
    rest = (await call(http, "list", {**desk, "prefix": "", "after": everything["next"]})).json()
    assert [e["key"] for e in rest["entries"]] == ["contract:2"] and rest["next"] is None


async def test_limits_say_what_went_over(http):
    desk = {"plugin": "@kw-demo/desk"}
    too_big = await call(http, "set", {**desk, "key": "big", "value": "x" * 2000})
    assert too_big.status_code == 413 and "1KB" in too_big.json()["detail"]
    assert (await call(http, "set", {**desk, "key": "", "value": 1})).status_code == 422
    assert (await call(http, "set", {**desk, "key": "k" * 201, "value": 1})).status_code == 422
    for key in ("a", "b", "c"):
        assert (await call(http, "set", {**desk, "key": key, "value": "x" * 500})).status_code == 200
    assert (await call(http, "set", {**desk, "key": "a", "value": "y"})).status_code == 200, "改已有的键不算新增"
    full = await call(http, "set", {**desk, "key": "d", "value": 1})
    assert full.status_code == 413 and "3 条" in full.json()["detail"]
    await call(http, "delete", {**desk, "key": "c"})
    assert (await call(http, "set", {**desk, "key": "a", "value": "x" * 1000})).status_code == 200
    heavy = await call(http, "set", {**desk, "key": "c", "value": "x" * 1000})
    assert heavy.status_code == 413 and "2KB" in heavy.json()["detail"]


async def test_only_effective_plugins_and_plugin_data_tokens(http):
    refused = await call(http, "set", {"plugin": "@kw-demo/notes", "key": "k", "value": 1}, auth=token("bob"))
    assert refused.status_code == 403, "这个插件对 bob 不生效"
    for bad in (token(audience="model"), token(ttl=-1), "not-a-token"):
        assert (await call(http, "get", {"plugin": "@kw-demo/desk", "key": "k"}, auth=bad)).status_code == 401
    unowned = SIGNER.issue(audience=PLUGIN_DATA_AUDIENCE, workspace_id="ws_a", ttl_seconds=60)
    assert (await call(http, "get", {"plugin": "@kw-demo/desk", "key": "k"}, auth=unowned)).status_code == 401, "要带归属"


async def test_the_shared_host_uses_the_callers_session_tool_token(http):
    """共享宿主里一个插件被很多人用：存取时带这次调用所在会话的工具令牌，按令牌里的人存；插件数据令牌照样认。"""
    saved = await call(http, "set", {"plugin": "@kw-demo/desk", "key": "k", "value": "alice 的"}, auth="tool-alice")
    assert saved.status_code == 200, saved.text
    assert (await call(http, "get", {"plugin": "@kw-demo/desk", "key": "k"}, auth=token())).json() == {
        "found": True, "value": "alice 的"}, "和桌面端（插件数据令牌）看到的是同一份"
    assert (await call(http, "get", {"plugin": "@kw-demo/desk", "key": "k"}, auth="tool-bob")).json()["found"] is False
    assert (await call(http, "set", {"plugin": "@kw-demo/notes", "key": "k", "value": 1}, auth="tool-bob")).status_code == 403
    assert (await call(http, "get", {"plugin": "@kw-demo/desk", "key": "k"}, auth="tool")).status_code == 401
