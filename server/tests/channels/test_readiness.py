"""机器人的就绪检查（channels/readiness.py）：飞书照官方连接器查应用的凭据、发布版本、审核、读不读得到自己、权限、事件，
缺的给去处理的链接（补权限、事件的页面带着要加的项）；企业微信、钉钉看连没连上；网页嵌入没有要查的。"""

import base64
import gzip
import json
from types import SimpleNamespace
from urllib.parse import parse_qs, urlparse

import httpx
import pytest

from knowwork_server.channels.admin import Invalid
from knowwork_server.channels.readiness import FEISHU_SCOPES, Readiness, check_feishu, from_status
from knowwork_server.db.base import in_workspace

from .conftest import make_channel

pytestmark = pytest.mark.anyio
ALL_SCOPES = [{"scope": scope, "token_types": ["tenant"]} for scope in FEISHU_SCOPES]


def feishu(*, token_code=0, versions=None, versions_code=0):
    def handle(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("tenant_access_token/internal"):
            assert json.loads(request.content) == {"app_id": "cli_1", "app_secret": "s3cret"}
            return httpx.Response(200, json={"code": token_code, "msg": "invalid app secret",
                                             "tenant_access_token": "t-1" if token_code == 0 else None})
        assert request.headers["Authorization"] == "Bearer t-1"
        assert request.url.path == "/open-apis/application/v6/applications/cli_1/app_versions"
        return httpx.Response(200, json={"code": versions_code, "msg": "no permission",
                                         "data": {"items": versions or []}})
    return httpx.MockTransport(handle)


async def check(**kwargs) -> Readiness:
    return await check_feishu("cli_1", "s3cret", transport=feishu(**kwargs))


async def test_feishu_credentials_publishing_and_review():
    found = await check(token_code=10014)
    assert (found.state, [i.code for i in found.issues]) == ("incomplete", ["credentials"])
    assert "App Secret 不对" in found.issues[0].message
    found = await check(versions=[])
    assert ([i.code for i in found.issues], found.issues[0].url) == (["unpublished"], "https://open.feishu.cn/app/cli_1")
    found = await check(versions=[{"status": 3}, {"status": 1, "publish_time": ""}])
    assert [i.code for i in found.issues] == ["review"]
    found = await check(versions_code=99991672)
    assert ([i.code for i in found.issues], found.issues[0].url) == (["unreadable"],
                                                                     "https://open.feishu.cn/app/cli_1/auth")
    assert (await check(versions_code=500)).state == "unknown"


async def test_feishu_scopes_and_events():
    published = {"status": 1, "publish_time": "1733650000", "event_infos": [],
                 "scopes": [s for s in ALL_SCOPES if s["scope"] not in ("im:resource", "cardkit:card:write")]
                 + [{"scope": "im:resource", "token_types": ["user"]}]}  # 只给了用户身份的不算
    found = await check(versions=[published])
    assert [(i.code, i.items) for i in found.issues] == [
        ("scopes", ("im:resource", "cardkit:card:write")), ("events", ("im.message.receive_v1",))]
    # 补权限的页面带着要加的项（同官方：JSON 压缩后 base64url）
    query = parse_qs(urlparse(found.issues[0].url).query)
    packed = query["addons"][0]
    addons = json.loads(gzip.decompress(base64.urlsafe_b64decode(packed + "=" * (-len(packed) % 4))))
    assert (query["clientID"], addons["scopes"]["tenant"], addons["events"]["items"]["tenant"]) == (
        ["cli_1"], ["im:resource", "cardkit:card:write"], ["im.message.receive_v1"])
    ready = {"status": 1, "publish_time": 1733650000, "scopes": ALL_SCOPES,
             "event_infos": [{"event_type": "im.message.receive_v1"}]}
    assert await check(versions=[ready]) == Readiness("ready")


def test_wecom_and_dingtalk_follow_the_connection():
    def channel(status, *, enabled=True, error=""):
        return SimpleNamespace(platform="wecom", enabled=enabled, status=status, last_error=error)
    assert from_status(channel("connected"), True).state == "ready"
    failed = from_status(channel("error", error="认证失败，请检查 Bot ID 与 Secret"), True)
    assert (failed.issues[0].message, failed.issues[0].url) == (
        "认证失败，请检查 Bot ID 与 Secret", "https://work.weixin.qq.com/wework_admin/frame")
    assert from_status(channel("connecting"), True).retry
    assert not from_status(channel("stopped"), False).retry
    assert "停用" in from_status(channel("connected", enabled=False), True).reason


async def test_admin_checks_by_platform(env, monkeypatch):
    wecom = await make_channel(env, answer_mode="quick")
    with in_workspace(env.ws):
        found = await env.channels.admin.check("boss", env.ws, wecom.id)
    assert found.state == "ready"  # 测试里的假平台一连就报已连接
    asked = []

    async def fake_feishu(app_id, secret):
        asked.append((app_id, secret))
        return Readiness("ready")

    monkeypatch.setattr(env.channels.admin, "_check_feishu", fake_feishu)
    from knowwork_server.channels.admin import ChannelInput
    from knowwork_server.channels.settings import ChannelSettings
    with in_workspace(env.ws):
        view = await env.channels.admin.create("boss", env.ws, ChannelInput(
            name="飞书助手", platform="feishu", enabled=True, bot_id="cli_9", bot_name="", secret="fs-secret-123456",
            settings=ChannelSettings(answer_mode="quick", bases=["builtin.kb1"])))
        assert (await env.channels.admin.check("boss", env.ws, view.id)).state == "ready"
        web = await env.channels.admin.create("boss", env.ws, ChannelInput(
            name="小窗", platform="web", enabled=True, bot_id="", bot_name="", secret=None,
            settings=ChannelSettings(answer_mode="quick", bases=["builtin.kb1"])))
        with pytest.raises(Invalid):
            await env.channels.admin.check("boss", env.ws, web.id)
    assert asked == [("cli_9", "fs-secret-123456")]
