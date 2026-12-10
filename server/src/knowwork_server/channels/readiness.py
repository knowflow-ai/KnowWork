"""机器人的就绪检查：建好或改了以后查还缺什么，每一条带上直达处理的链接（界面上和个人助理的检查结果是同一个组件）。

- 飞书照 DSH 官方飞书连接器的检查写（@deepseek-ai/dsh-im-connector-lark 0.2.3-alpha.4 的 src/readiness.ts 与
  src/manifest.ts）：用应用自己的凭据换租户令牌，读它的版本列表，查的项目同官方——凭据对不对、有没有发布版本、
  是不是在等企业管理员审核、读不读得到自己的配置、权限、事件。权限清单换成我们渠道要的（官方那份是它自己的飞书适配器
  要的，没有卡片权限）；不查回调（我们不用卡片按钮）。升级 DSH 时对照官方这两个文件的改动同步。另加一项官方没有的：
  发布的版本可用范围只有一个人（扫码建出的「个人智能体」默认只给扫码人，公司的机器人要改成要用它的人或部门）；
- 企业微信、钉钉官方没有连接器：看机器人连没连上（运行管理记下的状态和原因），连不上的说原因、给开发者后台的链接。
"""

import base64
import gzip
import json
from dataclasses import dataclass, field
from typing import Any, Literal
from urllib.parse import quote, urlencode

import httpx

from .models import Channel

State = Literal["ready", "incomplete", "unknown"]

FEISHU_OPEN = "https://open.feishu.cn"
FEISHU_API = f"{FEISHU_OPEN}/open-apis/"
# 渠道收发消息要的（feishu.py：单聊、群里 @ 的消息，发消息，收图片和文件，流式卡片）
FEISHU_SCOPES = ("im:message.p2p_msg:readonly", "im:message.group_at_msg:readonly", "im:message:send_as_bot",
                 "im:resource", "cardkit:card:write")
# 检查自己读应用版本要的（同官方 OPTIONAL_SCOPES 里的这一项）：扫码建应用时一起申请
FEISHU_CHECK_SCOPE = "application:application.app_version:readonly"
FEISHU_EVENTS = ("im.message.receive_v1",)
PUBLISHED, UNDER_REVIEW = 1, 3  # 应用版本的状态（官方 readiness.ts）
SCOPE_MISSING = 99991672  # 应用缺读自己配置的权限（权限还在等审批时也是这个）
TIMEOUT = 15

CONSOLES = {"wecom": "https://work.weixin.qq.com/wework_admin/frame", "dingtalk": "https://open-dev.dingtalk.com/"}


@dataclass(frozen=True)
class Issue:
    """一条还缺的：code 给程序认（同官方的问题代码），message 给人看，items 是缺的权限、事件，url 是去处理的页面。"""

    code: str
    message: str
    items: tuple[str, ...] = ()
    url: str | None = None


@dataclass(frozen=True)
class Readiness:
    state: State
    issues: tuple[Issue, ...] = field(default_factory=tuple)
    reason: str = ""  # unknown 时为什么查不出来
    retry: bool = False  # 正在连接：界面过几秒自动再查


def feishu_console(app_id: str) -> str:
    return f"{FEISHU_OPEN}/app/{quote(app_id, safe='')}"


def feishu_launcher(app_id: str, scopes: list[str], events: list[str]) -> str:
    """补权限、事件的页面：官方 manifest.ts 的 launcherUrl，addons 是 JSON 压缩后的 base64url（不带补位）。"""
    addons = {"scopes": {"tenant": scopes, "user": []}, "events": {"items": {"tenant": events, "user": []}},
              "callbacks": {"items": []}}
    packed = gzip.compress(json.dumps(addons, separators=(",", ":"), ensure_ascii=False).encode())
    encoded = base64.urlsafe_b64encode(packed).decode().rstrip("=")
    return f"{FEISHU_OPEN}/page/launcher?{urlencode({'clientID': app_id, 'addons': encoded})}"


class _Refused(Exception):
    def __init__(self, code: int, message: str) -> None:
        super().__init__(message)
        self.code = code


async def _read(client: httpx.AsyncClient, url: str, token: str) -> dict[str, Any]:
    body = (await client.get(url, headers={"Authorization": f"Bearer {token}"})).json()
    if body.get("code") != 0:
        raise _Refused(int(body.get("code") or -1), str(body.get("msg") or ""))
    return body.get("data") or {}


def _published(items: list[dict]) -> dict | None:
    return next((item for item in items if item.get("status") == PUBLISHED and item.get("publish_time") not in
                 (None, "")), None)


def _lacking(version: dict) -> tuple[list[str], list[str]]:
    """发布的版本里缺的权限（只算租户身份的；没写身份的不限）和事件。"""
    scopes = {item.get("scope") for item in version.get("scopes") or []
              if item.get("token_types") is None or "tenant" in item["token_types"]}
    events = {item.get("event_type") for item in version.get("event_infos") or []}
    return [s for s in FEISHU_SCOPES if s not in scopes], [e for e in FEISHU_EVENTS if e not in events]


def _only_one(version: dict) -> bool:
    """可用范围只有一个人（没开全员、没有部门和群）。版本里可用范围可能在 visibility，也可能在 remark.visibility，两处都认。"""
    visibility = version.get("visibility") or (version.get("remark") or {}).get("visibility") or {}
    if not visibility or visibility.get("is_all"):
        return False
    visible = visibility.get("visible_list") or {}
    return not visible.get("department_ids") and not visible.get("group_ids") and \
        len(visible.get("open_ids") or []) <= 1


async def check_feishu(app_id: str, secret: str, *, transport: httpx.AsyncBaseTransport | None = None) -> Readiness:
    async with httpx.AsyncClient(timeout=TIMEOUT, trust_env=False, transport=transport) as client:
        try:
            token = (await client.post(f"{FEISHU_API}auth/v3/tenant_access_token/internal",
                                       json={"app_id": app_id, "app_secret": secret})).json()
            if token.get("code") != 0 or not token.get("tenant_access_token"):
                return Readiness("incomplete", (Issue("credentials", f"App ID 或 App Secret 不对：{token.get('msg') or ''}"
                                                      .rstrip("："), url=feishu_console(app_id)),))
            versions = await _read(client, f"{FEISHU_API}application/v6/applications/{quote(app_id, safe='')}"
                                           "/app_versions?lang=zh_cn&page_size=2", token["tenant_access_token"])
        except _Refused as error:
            if error.code == SCOPE_MISSING:
                return Readiness("incomplete", (Issue(
                    "unreadable", "应用读不到自己的配置：还没开「读取应用版本」权限，或申请的权限还在等审批",
                    items=(FEISHU_CHECK_SCOPE,), url=f"{feishu_console(app_id)}/auth"),))
            return Readiness("unknown", reason=f"飞书没有回答：{error}")
        except (httpx.HTTPError, ValueError) as error:
            return Readiness("unknown", reason=f"连不上飞书开放平台：{type(error).__name__}")
    items = versions.get("items") or []
    published = _published(items)
    if published is None:
        if items and items[0].get("status") == UNDER_REVIEW:
            return Readiness("incomplete", (Issue("review", "最新版本在等企业管理员审核，审核通过才能用",
                                                  url=feishu_console(app_id)),))
        return Readiness("incomplete", (Issue("unpublished", "应用还没有发布版本：在开发者后台创建版本并发布",
                                              url=feishu_console(app_id)),))
    scopes, events = _lacking(published)
    url = feishu_launcher(app_id, scopes, events)
    issues = ([Issue("scopes", "发布的版本里缺这些权限", tuple(scopes), url)] if scopes else []) + \
             ([Issue("events", "发布的版本里没订阅这些事件", tuple(events), url)] if events else []) + \
             ([Issue("visibility", "可用范围只有一个人：在开发者后台改成要用它的人或部门，再发布一个版本",
                     url=f"{feishu_console(app_id)}/version")] if _only_one(published) else [])
    return Readiness("incomplete", tuple(issues)) if issues else Readiness("ready")


def from_status(channel: Channel, running: bool) -> Readiness:
    """企业微信、钉钉：按连接状态说。连不上的原因运行管理已经翻译过（wecom.py、dingtalk.py 的报错）。"""
    if not channel.enabled:
        return Readiness("unknown", reason="机器人停用了，启用后再查")
    if channel.status == "connected":
        return Readiness("ready")
    if channel.status == "error":
        return Readiness("incomplete", (Issue("connection", channel.last_error or "连不上平台",
                                              url=CONSOLES.get(channel.platform)),))
    if running:
        return Readiness("unknown", reason="正在连接平台，稍等几秒", retry=True)
    return Readiness("unknown", reason="机器人还没连起来，稍后再查一次")
