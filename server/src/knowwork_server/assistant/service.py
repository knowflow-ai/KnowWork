"""个人助理（官方 IM）：员工把自己的助理接进飞书，管理员开关、看全空间、停掉某一个。

机器人跑在共享宿主里的官方 IM 接入服务上（宿主 multi-user/im-admin.mjs），归谁记在宿主的属主账本里；这里判谁能做什么：
- 员工只看、只动自己的；空间开关关着时不能新接（已经接了的照旧跑，自己能停能删）；
- 新接两种：扫码建一个新的飞书应用（官方 provision，扫码人就是主人），或填已有应用的凭据（官方 create）。后一种官方不知道
  主人是谁，先待绑定、谁都不理，主人在飞书里私聊发宿主给的绑定码认领（宿主 multi-user/im-binding.mjs）；
- 管理员（空间的编辑权限）看全空间、开关这项功能、停掉或移除任何一个；
- 人被移出空间：他在这个空间的机器人停用（不删，飞书上的应用和对话都还在，管理员可以再处理）。
机器人回的消息落在主人名下的「个人助理（飞书）」对话里（conversations/activation.py），配额、审计、人工确认沿用对话的。
"""

import logging
import re
from dataclasses import dataclass
from typing import Protocol

import httpx
from sqlalchemy import func
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from ..channels.readiness import Issue, Readiness
from ..db.base import in_workspace
from ..kernel.contract import (
    AgentKernel,
    ImBinding,
    ImBot,
    ImConflict,
    ImNotFound,
    ImOwner,
    ImProvision,
    ImReadiness,
    ImUnavailable,
    KernelError,
)
from .models import AssistantSetting

log = logging.getLogger(__name__)


class Access(Protocol):
    def check(self, user_id: str, workspace_id: str, resource: str, action: str) -> bool: ...

WORKSPACE = "workspace"
LABEL_MAX = 64
# 飞书应用的 App ID 形如 cli_ 开头的一串字母数字；宿主也按这个字符集校验
APP_ID = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
SECRET_MAX = 512

# 官方飞书连接器（dsh-im-connector-lark 0.2.3-alpha.4 src/readiness.ts）的问题码 → 给人看的话，同渠道就绪检查
# （channels/readiness.py）的说法；官方的说明是英文，没对上的码照登官方原文
ISSUE_MESSAGES = {
    "credentials": "应用的凭据不对：移除后重新接一次",
    "unpublished": "应用还没有发布版本：在开发者后台创建版本并发布",
    "review": "最新版本在等企业管理员审核，审核通过才能用",
    "unreadable": "应用读不到自己的配置：还没开「读取应用版本」权限，或申请的权限还在等审批",
    "scopes": "发布的版本里缺这些权限",
    "events": "发布的版本里没订阅这些事件",
    "callbacks": "发布的版本里没配这些回调",
}


class Forbidden(Exception):
    pass


class NotFound(Exception):
    pass


class Disabled(Exception):
    """空间没开个人助理，不能新接。"""


class Unavailable(Exception):
    """宿主没挂官方 IM，或连不上宿主。"""


class Conflict(Exception):
    """code 是 bot_conflict（这个飞书应用已经接过了）或 bot_bound（已经绑定主人，不用再要绑定码）。"""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


@dataclass(frozen=True)
class BotView:
    id: str
    label: str
    platform: str
    app_id: str
    enabled: bool
    user_id: str
    created_at: int
    state: str  # 官方运行状态：running、starting、stopped、unavailable、conflict、failed
    error: str | None
    avatar: str | None
    bound: bool  # 填凭据建的、主人还没在飞书里发绑定码认领时是 False


@dataclass(frozen=True)
class BindingView:
    code: str
    expires_at: int  # 毫秒


@dataclass(frozen=True)
class ProvisionView:
    id: str
    state: str  # waiting、done、failed、cancelled
    url: str | None
    code: str | None
    bot_id: str | None
    error: str | None
    error_code: str | None  # 官方飞书注册的错误码：denied、expired、protocol


def _bot(bot: ImBot) -> BotView:
    return BotView(id=bot.id, label=bot.label, platform=bot.platform, app_id=bot.app_id, enabled=bot.enabled,
                   user_id=bot.owner.user_id, created_at=bot.created_at, state=bot.state.kind, error=bot.state.error,
                   avatar=bot.state.avatar, bound=bot.bound)


def _binding(binding: ImBinding) -> BindingView:
    return BindingView(code=binding.code, expires_at=binding.expires_at)


def _label(label: str) -> str:
    name = " ".join(label.split())
    if not name or len(name) > LABEL_MAX:
        raise ValueError(f"名字要 1 到 {LABEL_MAX} 个字")
    return name


def _provision(run: ImProvision) -> ProvisionView:
    return ProvisionView(id=run.id, state=run.state, url=run.url, code=run.code, bot_id=run.bot_id, error=run.error,
                         error_code=run.error_code)


def readiness_of(report: ImReadiness) -> Readiness:
    """官方就绪检查 → 和渠道检查同一个形状（界面上同一个组件）。"""
    if report.kind == "unknown":
        return Readiness("unknown", reason=report.error or "查不出来")
    return Readiness(report.kind, tuple(Issue(item.code, ISSUE_MESSAGES.get(item.code, item.message), item.items, item.url)
                                        for item in report.issues))


class AssistantService:
    def __init__(self, sessionmaker: async_sessionmaker, access: Access, kernel: AgentKernel) -> None:
        self._sessions = sessionmaker
        self._access = access
        self._kernel = kernel

    # ---- 权限 ----

    def _require(self, actor: str, workspace_id: str, action: str) -> None:
        if not self._access.check(actor, workspace_id, WORKSPACE, action):
            raise Forbidden()

    async def _host(self, call):
        try:
            return await call
        except ImNotFound as error:
            raise NotFound() from error
        except ImConflict as error:
            raise Conflict(error.code) from error
        except ImUnavailable as error:
            raise Unavailable() from error
        except KernelError as error:
            log.warning("im assistant host call failed: %s %s", error.code, error)
            raise Unavailable() from error
        except httpx.HTTPError as error:
            log.warning("im assistant host unreachable: %s", type(error).__name__)
            raise Unavailable() from error

    async def _bot_of(self, actor: str, workspace_id: str, bot_id: str, *, as_admin: bool) -> ImBot:
        """要动的机器人：管理员看空间里任何一个，员工只看自己的；别人的、别的空间的一律当没有。"""
        self._require(actor, workspace_id, "edit" if as_admin else "use")
        bot = await self._host(self._kernel.im_bot(bot_id))
        if bot.owner.workspace_id != workspace_id or (not as_admin and bot.owner.user_id != actor):
            raise NotFound()
        return bot

    # ---- 空间开关 ----

    async def enabled(self, workspace_id: str) -> bool:
        with in_workspace(workspace_id):
            async with self._sessions() as session:
                row = await session.get(AssistantSetting, workspace_id)
        return row is not None and row.enabled

    async def set_enabled(self, actor: str, workspace_id: str, enabled: bool) -> bool:
        self._require(actor, workspace_id, "edit")
        values = {"enabled": enabled, "updated_by": actor, "updated_at": func.now()}
        with in_workspace(workspace_id):
            async with self._sessions.begin() as session:
                await session.execute(insert(AssistantSetting).values(workspace_id=workspace_id, **values)
                                      .on_conflict_do_update(index_elements=["workspace_id"], set_=values))
        return enabled

    # ---- 员工自己的 ----

    async def mine(self, actor: str, workspace_id: str) -> tuple[bool, tuple[BotView, ...]]:
        self._require(actor, workspace_id, "use")
        bots = await self._host(self._kernel.im_bots(workspace_id, actor))
        return await self.enabled(workspace_id), tuple(_bot(bot) for bot in bots)

    async def start(self, actor: str, workspace_id: str, label: str) -> ProvisionView:
        self._require(actor, workspace_id, "use")
        name = _label(label)
        if not await self.enabled(workspace_id):
            raise Disabled()
        run = await self._host(self._kernel.im_start_provision(ImOwner(workspace_id=workspace_id, user_id=actor), name))
        return _provision(run)

    async def connect(self, actor: str, workspace_id: str, label: str, app_id: str,
                      secret: str) -> tuple[BotView, BindingView]:
        """用已有飞书应用的凭据接：建好先待绑定，返回第一个绑定码。"""
        self._require(actor, workspace_id, "use")
        name = _label(label)
        app = app_id.strip()
        if not APP_ID.fullmatch(app):
            raise ValueError("App ID 只能是字母、数字、下划线和短横线")
        key = secret.strip()
        if not key or len(key) > SECRET_MAX:
            raise ValueError("请填 App Secret")
        if not await self.enabled(workspace_id):
            raise Disabled()
        owner = ImOwner(workspace_id=workspace_id, user_id=actor)
        bot, binding = await self._host(self._kernel.im_create_bot(owner, name, app, key))
        return _bot(bot), _binding(binding)

    async def issue_binding(self, actor: str, workspace_id: str, bot_id: str) -> BindingView:
        """自己的待绑定机器人重新要一个绑定码（旧的作废）。空间开关关了也能要：机器人已经建好了，同停用、移除。"""
        await self._bot_of(actor, workspace_id, bot_id, as_admin=False)
        return _binding(await self._host(self._kernel.im_issue_binding(bot_id)))

    async def _own_provision(self, actor: str, workspace_id: str, provision_id: str) -> ImProvision:
        self._require(actor, workspace_id, "use")
        run = await self._host(self._kernel.im_provision(provision_id))
        if run.owner != ImOwner(workspace_id=workspace_id, user_id=actor):
            raise NotFound()
        return run

    async def provision(self, actor: str, workspace_id: str, provision_id: str) -> ProvisionView:
        return _provision(await self._own_provision(actor, workspace_id, provision_id))

    async def cancel(self, actor: str, workspace_id: str, provision_id: str) -> None:
        await self._own_provision(actor, workspace_id, provision_id)
        await self._host(self._kernel.im_cancel_provision(provision_id))

    # ---- 一个机器人：员工动自己的，管理员动空间里任何一个 ----

    async def check(self, actor: str, workspace_id: str, bot_id: str, *, as_admin: bool = False) -> Readiness:
        await self._bot_of(actor, workspace_id, bot_id, as_admin=as_admin)
        return readiness_of(await self._host(self._kernel.im_check(bot_id)))

    async def set_bot_enabled(self, actor: str, workspace_id: str, bot_id: str, enabled: bool, *,
                              as_admin: bool = False) -> BotView:
        await self._bot_of(actor, workspace_id, bot_id, as_admin=as_admin)
        return _bot(await self._host(self._kernel.im_set_enabled(bot_id, enabled)))

    async def remove(self, actor: str, workspace_id: str, bot_id: str, *, as_admin: bool = False) -> None:
        await self._bot_of(actor, workspace_id, bot_id, as_admin=as_admin)
        await self._host(self._kernel.im_remove(bot_id))

    # ---- 管理员 ----

    async def workspace(self, actor: str, workspace_id: str) -> tuple[bool, tuple[BotView, ...]]:
        self._require(actor, workspace_id, "edit")
        bots = await self._host(self._kernel.im_bots(workspace_id))
        return await self.enabled(workspace_id), tuple(_bot(bot) for bot in bots)

    async def forget_member(self, session: AsyncSession, workspace_id: str, user_id: str) -> None:
        """人被移出空间（access 的 on_member_removed，同一个事务里）：他的机器人停用。宿主连不上只记日志，不挡移出。"""
        try:
            bots = await self._kernel.im_bots(workspace_id, user_id)
            for bot in bots:
                if bot.enabled:
                    await self._kernel.im_set_enabled(bot.id, False)
        except (KernelError, httpx.HTTPError) as error:
            log.warning("could not stop the personal assistants of %s in %s: %s", user_id, workspace_id,
                        type(error).__name__)
