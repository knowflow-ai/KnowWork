"""宿主请业务服务激活对话：宿主上的插件要在某段对话里自己发起一轮（定时任务到点、长任务目标接着做下一轮）之前先来这里。

KnowWork 的每一轮都要业务服务认可：这个人此刻还是空间成员、对话还在且归他，用他此刻的配置与新签的令牌打开宿主会话、
开起事件泵，宿主随后投进去的消息和回答才记得进对话。宿主说是哪类插件、哪段对话、对话归谁（宿主上可能已经没有这段
对话，属主是它建任务时记下的）；能不能激活由这里按自己的数据判，宿主给的属主只用来按空间查对话（行级安全）。

认证用宿主令牌（业务服务调宿主用的同一个）：内部端口本来只给宿主和 worker 连，令牌是第二道。

- POST /internal/host/v1/activations   body {kind, sessionId, owner: {workspaceId, userId}}

激活成功后通知 on_activated（空间, 对话, 哪类插件）：例如从 IM 来的对话，渠道据此跟着这一轮、答完推回 IM
（channels/push.py）。通知不等它做完，出错不影响激活。
"""

import logging
from collections.abc import Callable
from typing import Protocol

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field

from ..db.base import in_workspace
from ..kernel.contract import KernelError
from ..kernel.host_auth import host_token_check
from ..profile.snapshot import IM_ASSISTANT_PRESET
from .quota import QuotaExceeded
from .service import ConversationExists, ConversationNotFound, ConversationService

log = logging.getLogger(__name__)


# 允许自己发起一轮的宿主插件。新接一类（以后的事件触发等）要在这里登记，业务服务明确同意才放行：
# schedule 定时任务到点；goal 长任务目标自动接着做下一轮（官方 dsh-goal-round-driver，宿主的 goal-gate.mjs 每轮来问）；
# im 个人助理（官方 IM）收到主人的消息，宿主的路由插件（multi-user/im.mjs）先来激活，对话不存在就按官方分派会话的 ID
# 在主人名下新建。IM 里的消息是人发的，额度按用户自己发的算
IM = "im"
KINDS = frozenset({"schedule", "goal", IM})
TRIGGERS = {"schedule": "schedule", "goal": "goal", IM: "user"}
ASSISTANT_TITLE = "个人助理（飞书）"
MemberCheck = Callable[[str, str], bool]  # (用户, 空间) → 是不是空间成员
Activated = Callable[[str, str, str], None]  # (空间, 对话, 哪类插件)：激活成功以后


class Placements(Protocol):
    async def lookup(self, workspace_id: str, user_id: str) -> str | None: ...


class Owner(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    workspace_id: str = Field(alias="workspaceId", min_length=1, max_length=128)
    user_id: str = Field(alias="userId", min_length=1, max_length=128)


class ActivationBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    kind: str = Field(min_length=1, max_length=64)
    session_id: str = Field(alias="sessionId", pattern=r"^[A-Za-z0-9_\-]{1,64}$")
    owner: Owner


def build_activation_router(service: ConversationService, host_token: str, *, member: MemberCheck,
                            peers: dict[str, str] | None = None, placements: Placements | None = None,
                            on_activated: Activated | None = None) -> APIRouter:
    router = APIRouter(prefix="/internal/host/v1")
    require_host = host_token_check(host_token, peers)

    @router.post("/activations")
    async def activate(body: ActivationBody, partition: str = Depends(require_host)) -> dict[str, bool]:
        """激活对话，让宿主插件在里面发起一轮"""
        if body.kind not in KINDS:
            raise HTTPException(status_code=422, detail=f"不接受这类插件自己发起：{body.kind}")
        workspace_id, user_id = body.owner.workspace_id, body.owner.user_id
        if not member(user_id, workspace_id):
            raise HTTPException(status_code=403, detail="这个人不是这个空间的成员")
        if placements is not None and await placements.lookup(workspace_id, user_id) != partition:
            raise HTTPException(status_code=403, detail="不能从该宿主激活此用户的会话")
        with in_workspace(workspace_id):
            try:
                conversation = await service.get(conversation_id=body.session_id, workspace_id=workspace_id,
                                                 user_id=user_id)
            except ConversationNotFound as error:
                if body.kind != IM:
                    raise HTTPException(status_code=404, detail="没有这个对话，或它不归这个人") from error
                conversation = await _new_assistant(service, body)
            try:
                await service.activate(conversation, trigger=TRIGGERS[body.kind])
            except QuotaExceeded as error:
                # 额度用完：这次到点不执行（宿主记日志），下次到点再判
                log.info("not activating conversation %s for host plugin %s: quota exceeded (%s)",
                         conversation.id, body.kind, error.scope)
                raise HTTPException(status_code=429, detail=error.detail()) from error
            except KernelError as error:
                raise HTTPException(status_code=503, detail=f"宿主没能打开这段对话：{error.code}") from error
        log.info("activated conversation %s for host plugin %s", conversation.id, body.kind)
        if on_activated is not None:
            try:
                on_activated(workspace_id, conversation.id, body.kind)
            except Exception:
                log.warning("activation listener failed for conversation %s", conversation.id, exc_info=True)
        return {"ok": True}

    return router


async def _new_assistant(service: ConversationService, body: ActivationBody):
    """个人助理第一次收到消息：按官方分派会话的 ID 在主人名下新建对话（建好就开着宿主会话），默认置顶（侧栏不单列一组，
    用户能取消置顶）。同时来了两条、另一条先建了的，取那一段、不再动置顶；ID 撞上别人的（不该发生）当没有。"""
    workspace_id, user_id = body.owner.workspace_id, body.owner.user_id
    try:
        created = await service.create(workspace_id=workspace_id, user_id=user_id, title=ASSISTANT_TITLE,
                                       conversation_id=body.session_id, source="feishu", preset=IM_ASSISTANT_PRESET)
        return await service.set_pinned(created, True)
    except ConversationExists:
        try:
            return await service.get(conversation_id=body.session_id, workspace_id=workspace_id, user_id=user_id)
        except ConversationNotFound as error:
            raise HTTPException(status_code=404, detail="这个对话 ID 已经被别人用了") from error
    except KernelError as error:
        raise HTTPException(status_code=503, detail=f"宿主没能打开这段对话：{error.code}") from error
