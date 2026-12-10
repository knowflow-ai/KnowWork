"""飞书扫码建应用：照官方飞书连接器的扫码注册（@deepseek-ai/dsh-im-connector-lark 0.2.3-alpha.4 的 src/registration.ts），
用飞书官方 Python SDK 里同一个设备注册流程（lark_oapi.scene.registration）。申请的权限、事件换成我们渠道要的
（readiness.py）；建出的应用类型是飞书定的「个人智能体」，可用范围默认只有扫码人，管理员要去开发者后台改（12-08 用测试
企业实测：能改成全员、能拉进群；readiness.py 发现只有一个人能用时提示）。

- 管理员建飞书渠道时点「扫码创建」：start 开始一次注册，等飞书给出页面（二维码就是它）再返回，后台接着等扫码；
- 前端隔一会儿问一次 get：等扫码 / 建好了（只给 App ID）/ 过期 / 拒绝 / 出错；
- 建好以后保存渠道时带注册编号代替 App ID 与 Secret（credentials）：凭据只在业务服务里，不回到浏览器（同官方：密钥永远不回浏览器）；
- 注册只记在本进程内存里（业务服务单进程，同 service.py 的去重），KEEP_SECONDS 后丢掉；同一个人同时只留一个。
"""

import asyncio
import logging
import secrets
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any, Literal

from lark_oapi.scene.registration import aregister_app
from lark_oapi.scene.registration.errors import AppAccessDeniedError, AppExpiredError

from .readiness import FEISHU_CHECK_SCOPE, FEISHU_EVENTS, FEISHU_SCOPES

log = logging.getLogger(__name__)

Status = Literal["waiting", "created", "expired", "denied", "failed"]
KEEP_SECONDS = 30 * 60
PAGE_TIMEOUT = 20  # 等飞书给出扫码页面的时间
SOURCE = "knowwork"  # 创建页记下的来源（官方是 deepseek-harness）
ADDONS = {"scopes": {"tenant": [*FEISHU_SCOPES, FEISHU_CHECK_SCOPE], "user": []},
          "events": {"items": {"tenant": list(FEISHU_EVENTS), "user": []}}}

# 飞书 SDK 的注册：(on_qr_code, **选项) → {client_id, client_secret, user_info}；测试里换成假的
Register = Callable[..., Awaitable[dict[str, Any]]]


class RegistrationError(Exception):
    pass


@dataclass
class Registration:
    id: str
    workspace_id: str
    actor: str
    url: str = ""
    expires_at: float = 0  # 扫码页面过期的时间（time.time）
    status: Status = "waiting"
    app_id: str = ""
    error: str = ""
    created_at: float = field(default_factory=time.monotonic)
    _secret: str = field(default="", repr=False)
    _task: asyncio.Task | None = field(default=None, repr=False)


class FeishuRegistrations:
    def __init__(self, register: Register = aregister_app, clock: Callable[[], float] = time.monotonic) -> None:
        self._register = register
        self._clock = clock
        self._items: dict[str, Registration] = {}

    async def start(self, workspace_id: str, actor: str, name: str) -> Registration:
        """开始一次注册，等飞书给出扫码页面再返回。同一个人之前没扫完的那次作废。"""
        self._expire()
        for old in [item for item in self._items.values() if item.actor == actor and item.workspace_id == workspace_id]:
            self.cancel(workspace_id, actor, old.id)
        item = Registration(id=f"reg_{secrets.token_hex(12)}", workspace_id=workspace_id, actor=actor)
        page = asyncio.get_running_loop().create_future()

        def shown(info: dict) -> None:
            item.url = str(info.get("url") or "")
            item.expires_at = time.time() + float(info.get("expire_in") or 600)
            if not page.done():
                page.set_result(None)

        item._task = asyncio.create_task(self._run(item, shown, name, page))
        self._items[item.id] = item
        try:
            await asyncio.wait_for(asyncio.shield(page), PAGE_TIMEOUT)
        except TimeoutError as error:
            self.cancel(workspace_id, actor, item.id)
            raise RegistrationError("飞书没有给出扫码页面，请稍后再试") from error
        if not item.url:
            raise RegistrationError(item.error or "飞书没有给出扫码页面，请稍后再试")
        return item

    async def _run(self, item: Registration, shown: Callable[[dict], None], name: str,
                   page: asyncio.Future) -> None:
        try:
            result = await self._register(shown, source=SOURCE, app_preset={"name": name[:64] or "KnowWork"},
                                          addons=ADDONS, create_only=True)
            item.app_id, item._secret = str(result["client_id"]), str(result["client_secret"])
            item.status = "created"
        except AppExpiredError:
            item.status = "expired"
        except AppAccessDeniedError:
            item.status = "denied"
        except asyncio.CancelledError:
            raise
        except Exception as error:
            log.warning("feishu registration %s failed", item.id, exc_info=True)
            item.status, item.error = "failed", f"飞书注册出错：{type(error).__name__}"
        finally:
            if not page.done():
                page.set_result(None)

    def get(self, workspace_id: str, actor: str, registration_id: str) -> Registration | None:
        """这个人在这个空间开的那次注册；别人的、过期丢掉的为空。"""
        self._expire()
        item = self._items.get(registration_id)
        return item if item is not None and (item.workspace_id, item.actor) == (workspace_id, actor) else None

    def credentials(self, workspace_id: str, actor: str, registration_id: str) -> tuple[str, str]:
        """保存渠道时取建好的应用凭据（App ID, App Secret）；渠道建成以后调 cancel 丢掉这次注册。"""
        item = self.get(workspace_id, actor, registration_id)
        if item is None or item.status != "created":
            raise RegistrationError("扫码建的应用找不到了，请重新扫码")
        return item.app_id, item._secret

    def cancel(self, workspace_id: str, actor: str, registration_id: str) -> None:
        item = self.get(workspace_id, actor, registration_id)
        if item is None:
            return
        if item._task is not None and not item._task.done():
            item._task.cancel()
        self._items.pop(registration_id, None)

    def _expire(self) -> None:
        now = self._clock()
        for item in [item for item in self._items.values() if now - item.created_at > KEEP_SECONDS]:
            if item._task is not None and not item._task.done():
                item._task.cancel()
            self._items.pop(item.id, None)
