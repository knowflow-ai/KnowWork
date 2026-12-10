"""飞书扫码建应用（channels/registrations.py）：开始注册等到扫码页面再返回；扫完只给页面 App ID，保存渠道时带注册编号，
凭据不经过浏览器；同一个人再开一次，上一次作废；过期、拒绝说清楚；别人的注册看不到、用不了；就绪检查提示可用范围
只有一个人。"""

import asyncio
import json

import httpx
import pytest
from lark_oapi.scene.registration.errors import AppExpiredError

from knowwork_server.channels.admin import ChannelInput, Invalid
from knowwork_server.channels.readiness import FEISHU_SCOPES, check_feishu
from knowwork_server.channels.registrations import FeishuRegistrations
from knowwork_server.channels.settings import ChannelSettings
from knowwork_server.db.base import in_workspace

from .test_readiness import ALL_SCOPES
from .test_web import BOSS, http  # noqa: F401  （夹具）

pytestmark = pytest.mark.anyio


class FakeFeishu:
    """飞书的设备注册：先给扫码页面，等 scanned 置位后给凭据（或按 outcome 抛错）。"""

    def __init__(self, outcome=None):
        self.scanned = asyncio.Event()
        self.outcome = outcome
        self.asked = []

    async def __call__(self, on_qr_code, **options):
        self.asked.append(options)
        on_qr_code({"url": f"https://open.feishu.cn/page/launcher?user_code=U{len(self.asked)}", "expire_in": 600})
        await self.scanned.wait()
        if self.outcome is not None:
            raise self.outcome
        return {"client_id": "cli_new", "client_secret": "new-secret-0000", "user_info": {"open_id": "ou_1"}}


async def settle():
    for _ in range(5):
        await asyncio.sleep(0)


async def test_scan_then_save_without_the_secret_in_the_browser(env):
    feishu = FakeFeishu()
    env.channels.admin.registrations = FeishuRegistrations(feishu)
    admin = env.channels.admin
    item = await admin.start_registration("boss", env.ws, "经营分析")
    assert (item.status, item.url) == ("waiting", "https://open.feishu.cn/page/launcher?user_code=U1")
    # 申请的是渠道要的权限和事件
    asked = feishu.asked[0]
    assert (asked["app_preset"], asked["create_only"]) == ({"name": "经营分析"}, True)
    assert set(FEISHU_SCOPES) <= set(asked["addons"]["scopes"]["tenant"])
    feishu.scanned.set()
    await settle()
    done = admin.registration("boss", env.ws, item.id)
    assert (done.status, done.app_id) == ("created", "cli_new")
    with in_workspace(env.ws):
        view = await admin.create("boss", env.ws, ChannelInput(
            name="经营分析", platform="feishu", enabled=True, bot_id="", bot_name="", secret=None,
            settings=ChannelSettings(answer_mode="quick", bases=["builtin.kb1"]), registration=item.id))
    assert (view.bot_id, view.secret_mask[-4:]) == ("cli_new", "0000")
    assert admin.registrations.get(env.ws, "boss", item.id) is None, "用过就丢掉"


async def test_registration_ends_and_belongs_to_its_starter(env):
    feishu = FakeFeishu(outcome=AppExpiredError("expired_token", "过期了"))
    env.channels.admin.registrations = FeishuRegistrations(feishu)
    admin = env.channels.admin
    first = await admin.start_registration("boss", env.ws, "")
    second = await admin.start_registration("boss", env.ws, "")
    assert admin.registrations.get(env.ws, "boss", first.id) is None, "再开一次，上一次作废"
    feishu.scanned.set()
    await settle()
    assert admin.registration("boss", env.ws, second.id).status == "expired"
    assert admin.registrations.get(env.ws, "alice", second.id) is None, "别人的看不到"
    with in_workspace(env.ws), pytest.raises(Invalid, match="重新扫码"):
        await admin.create("boss", env.ws, ChannelInput(
            name="x", platform="feishu", enabled=True, bot_id="", bot_name="", secret=None,
            settings=ChannelSettings(answer_mode="quick", bases=["builtin.kb1"]), registration=second.id))


async def test_api(env, http):  # noqa: F811
    feishu = FakeFeishu()
    env.channels.admin.registrations = FeishuRegistrations(feishu)
    root = f"/api/workspaces/{env.ws}/channels/feishu-registrations"
    started = await http.post(root, json={"name": "经营分析"}, headers=BOSS)
    assert started.status_code == 201, started.text
    body = started.json()
    feishu.scanned.set()
    await settle()
    seen = (await http.get(f"{root}/{body['id']}", headers=BOSS)).json()
    assert (seen["status"], seen["app_id"]) == ("created", "cli_new")
    assert "secret" not in json.dumps(seen), "凭据不回浏览器"
    assert (await http.delete(f"{root}/{body['id']}", headers=BOSS)).status_code == 204
    assert (await http.get(f"{root}/{body['id']}", headers=BOSS)).status_code == 404


async def test_check_points_out_a_one_person_app():
    def handle(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("tenant_access_token/internal"):
            return httpx.Response(200, json={"code": 0, "tenant_access_token": "t-1"})
        version = {"status": 1, "publish_time": "1", "scopes": ALL_SCOPES,
                   "event_infos": [{"event_type": "im.message.receive_v1"}],
                   "remark": {"visibility": {"visible_list": {"open_ids": ["ou_1"], "department_ids": []},
                                             "invisible_list": {}}}}
        return httpx.Response(200, json={"code": 0, "data": {"items": [version]}})
    found = await check_feishu("cli_1", "s", transport=httpx.MockTransport(handle))
    assert [(i.code, i.url) for i in found.issues] == [("visibility", "https://open.feishu.cn/app/cli_1/version")]
