"""会话的公开接口。调用者由装配方给的依赖算出（账号会话或 API Key，加空间成员判定），本模块不认身份。

错误映射统一：会话不属于当前用户或不存在 → 404；宿主侧会话不存在 → 404；宿主忙 → 409；
审批与提问不存在或已结束 → 404，回答对不上问题 → 400，回答已在排队 → 409；
宿主或网络的其他错误 → 502；工具令牌签不出来 → 503，成员身份已被收回 → 403。
对外只给固定文案，原始错误只写服务端日志。
"""

import asyncio
import hmac
import json
import logging
import re
from collections.abc import AsyncIterator, Awaitable, Callable
from datetime import datetime
from typing import Annotated, Literal, Protocol

import httpx
from fastapi import APIRouter, Depends, Header, HTTPException, Path, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from sse_starlette.sse import EventSourceResponse, ServerSentEvent

from ..audit.context import annotate
from ..kernel.contract import (
    ANSWER_MODE_PATTERN,
    MODEL_ALIAS_PATTERN,
    PRESET_PATTERN,
    CommandUnknown,
    HostDraining,
    KernelError,
    ModelUnknown,
    QuestionAnswer,
    QuestionAnswerItem,
    SessionActivity,
    SessionBusy,
    SessionNotFound,
    TurnInput,
)
from ..net import client_ip
from ..profile.errors import ProfileUnavailable
from ..profile.snapshot import IM_ASSISTANT_PRESET, MAX_DROPPED, MAX_SELECTED, NO_SELECTION, TurnSelection
from .answer_modes import AnswerModes, AnswerModeUnavailable, ModeContext, UnknownAnswerMode
from .feedback import MAX_NOTE, RUN_ID, Feedback, FeedbackStore
from .mention_kinds import MentionRejected
from .mentions import MAX_MENTIONS, Mention, mentioned, turn_mentions
from .models import Conversation
from .organize import ConversationActive, ConversationArchived
from .quota import QuotaExceeded
from .replay import Outgoing, parse_cursor
from .requests import RequestConflict
from .scopes import ConversationScopes, ScopeClaim, ScopeRejected, ScopeUnavailable
from .service import (
    MAX_PAGE,
    AttachmentUnavailable,
    ConversationNotFound,
    ConversationService,
    PresetUnavailable,
    RunsOnDevice,
    UnknownModel,
)
from .states import IDLE, ConversationState
from .tool_credentials import ToolAccessRevoked, ToolCredentialUnavailable

log = logging.getLogger(__name__)

# 按编号一次取多少段对话（list_conversations 的 ids）
MAX_LOOKUP = 50

APPROVAL_ID = Path(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9_.:-]+$")
# 提问以工具调用 id 为身份，各家模型的调用 id 都在这个字符集里
QUESTION_ID = Path(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9_.:-]+$")


class Actor(BaseModel):
    """会话接口眼里的调用者：谁、在哪个工作空间。从网页嵌入进来的另带渠道，公开访问还有访客。"""

    user_id: str
    workspace_id: str
    channel_id: str | None = None
    visitor: str | None = None


ActorDependency = Callable[..., Awaitable[Actor]]


EMBED_SOURCE = "web"  # 网页嵌入开的会话记的来源（conversation.source，同 IM 渠道记平台）


class Throttled(Exception):
    """网页嵌入问得太勤（限次，channels/limits.py）；消息直接给用户看。"""


class Embedded(Protocol):
    """网页嵌入的会话（channels/web.py），实现在 channels/web.py。

    带着渠道的调用者只能碰自己从这个渠道开的会话：公开访问时渠道账号是所有访客共用的，按访客分开（核对在调用者依赖里，
    principals.conversation_actor，所有带会话 id 的接口一处管住）；这里管新建时记下会话位置、列表只列自己的、
    新开对话与发消息前限次。"""

    async def owns(self, actor: Actor, conversation_id: str) -> bool: ...

    async def started(self, actor: Actor, conversation_id: str) -> None: ...

    async def mine(self, actor: Actor) -> tuple[str, ...]: ...

    async def admit(self, actor: Actor, client_ip: str) -> None: ...

    async def admit_new(self, actor: Actor, client_ip: str) -> None: ...



class RenameConversation(BaseModel):
    title: str = Field(max_length=200)


def conversation_view(conversation: Conversation, state: ConversationState = IDLE) -> dict:
    return {"id": conversation.id, "title": conversation.title,
            # 侧栏会话状态（states.py）：在跑、在等什么（approval | input）、有没看过的回答、最近一轮失败了
            "running": state.running, "waiting": state.waiting, "unread": state.unread, "failed": state.failed,
            # 从哪来：IM 机器人认人时私聊的会话为平台名（wecom 等），前端打来源标记；网页上开的为空
            "source": getattr(conversation, "source", "") or "",
            # 会话预设（例如造插件的创造模式）：对话头上标出来；普通对话为空
            "preset": getattr(conversation, "preset", "") or "",
            "createdAt": conversation.created_at.isoformat() if conversation.created_at else None,
            "updatedAt": conversation.updated_at.isoformat() if conversation.updated_at else None,
            # 本人的置顶、归档时间（organize.py），没有为空
            "pinnedAt": _iso(getattr(conversation, "pinned_at", None)),
            "archivedAt": _iso(getattr(conversation, "archived_at", None))}


def _iso(moment: datetime | None) -> str | None:
    return moment.isoformat() if moment is not None else None


def activity_view(activity: tuple[SessionActivity, ...]) -> list[dict]:
    """在跑的工作交给页面的样子，同官方 SessionActivity：没有逐项的（本轮回答）不带 items。"""
    return [{"kind": entry.kind, **({"items": [{"id": item.id, "label": item.label} for item in entry.items]}
                                    if entry.items else {})} for entry in activity]


class ReadBody(BaseModel):
    turn: int | None = Field(default=None, ge=0, le=1_000_000)


SelectionName = Annotated[str, Field(pattern=r"^[A-Za-z0-9_.:-]{1,128}$")]
# 知识库的全局 id <知识源id>.<知识库id>，或 <知识源id>.* 表示这个来源下的全部
KnowledgeBaseName = Annotated[str, Field(pattern=r"^[A-Za-z0-9_-]{1,64}\.([A-Za-z0-9_-]{1,64}|\*)$")]
# 检索条件的写法如「部门 = 财务部」「标签：简报」，原样比对，不解析
ConditionLabel = Annotated[str, Field(min_length=1, max_length=500)]
# IANA 时区名的写法，如 Asia/Shanghai、America/Argentina/Buenos_Aires、UTC、Etc/GMT+8
TIME_ZONE_PATTERN = re.compile(r"[A-Za-z][A-Za-z0-9_+-]{0,30}(/[A-Za-z0-9_+-]{1,30}){0,2}")
TIME_ZONE_MAX = 64  # 同内核合同 TurnInput.time_zone 的上限：写法对、名字超长的也当没带，免得合同校验把消息拒成 500


def turn_time_zone(value: object) -> str | None:
    """浏览器报的时区。只是提示，写法不对的当没带（宿主改用部署时区），不因此拒收这条消息；
    名字认不认得、别名换成规范名都由宿主照官方的办法做。"""
    if not isinstance(value, str) or len(value) > TIME_ZONE_MAX:
        return None
    return value if TIME_ZONE_PATTERN.fullmatch(value) else None


class TurnChoice(BaseModel):
    """一轮的选择：技能、知识库、撤掉的检索条件、@，以及回答方式。发消息时带；新建会话时也可以带上第一条消息的，
    建会话就按它定运行配置，第一条消息不用先开再重开。"""

    # 本轮选择的技能与知识库；不传表示没有选（技能不标选中、知识用全部可查的）
    skills: list[SelectionName] | None = Field(default=None, max_length=MAX_SELECTED)
    knowledge_bases: list[KnowledgeBaseName] | None = Field(default=None, max_length=MAX_SELECTED)
    # 用户在上一轮回答上方撤掉的检索条件（照检索结果里的写法交回），这一轮检索时去掉
    dropped_conditions: list[ConditionLabel] = Field(default_factory=list, max_length=MAX_DROPPED)
    # 输入框里 @ 的知识库、目录、文件、标签、技能（见 mentions.py）
    mentions: list[Mention] = Field(default_factory=list, max_length=MAX_MENTIONS)
    # 回答方式：智能体、只查知识库的快速问答（宿主只放行 knowledge_search、knowledge_read），或扩展登记的
    # （answer_modes.py）；用户在输入框里随时切换。登记了没有、这个人能不能用，发消息时由会话服务核对
    answer_mode: str = Field(default="agent", pattern=ANSWER_MODE_PATTERN)
    # 输入框选的对话模型（别名）；不传 = 不换，这段对话沿用上次选的（宿主按官方会话级选择存着），没选过用默认模型
    model: str | None = Field(default=None, pattern=MODEL_ALIAS_PATTERN)

    def _scoped(self) -> tuple[list[str] | None, list[Mention]]:
        """这一轮算数的技能与 @：快速问答用不了技能（宿主拦下 skill），选了也不算，免得技能目录把它标成选中。"""
        if self.answer_mode == "quick":
            return None, [m for m in self.mentions if m.type != "skill"]
        return self.skills, self.mentions

    def selection(self) -> TurnSelection:
        skills, mentions = self._scoped()
        chosen = TurnSelection(skills=None if skills is None else tuple(skills),
                               knowledge_bases=None if self.knowledge_bases is None else tuple(self.knowledge_bases),
                               dropped_conditions=tuple(self.dropped_conditions), model=self.model)
        return mentioned(chosen, mentions)


class ScopeClaimBody(BaseModel):
    """建对话时要挂的东西（scopes.py 的 ScopeClaim）：扩展登记的类型（例如 expert）与那一项的 id。"""

    model_config = ConfigDict(extra="forbid")

    kind: str = Field(pattern=r"^[a-z][a-z0-9_]{0,31}$")
    id: str = Field(min_length=1, max_length=128)

    def claim(self) -> ScopeClaim:
        return ScopeClaim(kind=self.kind, id=self.id)


class CreateConversation(BaseModel):
    title: str = Field(default="", max_length=200)
    # 第一条消息的选择（可选）：带了就按它绑定运行配置
    first_turn: TurnChoice | None = None
    # 要挂的东西（可选，例如专家）：建出来就挂上，之后按它的范围与身份来；挂不上不建
    scope: ScopeClaimBody | None = None
    # 会话预设（可选，例如造插件的创造模式，宿主的环境层登记）：新开时定、之后不改；宿主不认识就建不出来
    preset: str = Field(default="", pattern=r"^([a-z][a-z0-9-]{0,47})?$")


def scope_rejected(error: ScopeRejected) -> HTTPException:
    return HTTPException(status_code=404, detail=str(error) or "要挂的东西不存在或你用不了")


class SendMessage(TurnChoice):
    text: str = Field(min_length=1, max_length=200_000)
    mode: str = Field(default="followup", pattern="^(followup|steer)$")
    # 聊天页选的回答语言；不传时按提问里有没有汉字判断
    language: Literal["zh", "en"] | None = None
    # 浏览器的时区，模型按它算「今天」
    time_zone: str | None = None
    # 本轮带的附件 id（先经附件接口上传到这个会话）；文件已在沙箱 /workspace/input 里，模型按需读
    attachments: list[SelectionName] | None = Field(default=None, max_length=20)

    @field_validator("time_zone", mode="before")
    @classmethod
    def _time_zone(cls, value: object) -> str | None:
        return turn_time_zone(value)

    @model_validator(mode="after")
    def _quick_has_no_files(self) -> "SendMessage":
        # 快速问答没有读文件的工具，附件放进会话容器也没人读
        if self.answer_mode == "quick" and self.attachments:
            raise ValueError("快速问答只查知识库，不能带附件；要处理附件请切换到智能体")
        return self

    def turn(self) -> TurnInput:
        # 插话进行中的回合，新的选择留到下一轮才生效（service.send），@ 也就不写进这条消息，免得模型以为已经限定了
        mentions = turn_mentions(self._scoped()[1]) if self.mode == "followup" else ()
        return TurnInput(text=self.text, mode=self.mode, language=self.language, time_zone=self.time_zone,
                         mentions=mentions, answer_mode=self.answer_mode, model=self.model)


class Decision(BaseModel):
    allow: bool
    # session：「本会话内同类操作不再询问」，只在批准时有效
    scope: Literal["once", "session"] = "once"


class AnswerItem(BaseModel):
    id: str = Field(min_length=1, max_length=256)
    selected: list[Annotated[str, Field(min_length=1, max_length=1000)]] = Field(default_factory=list, max_length=64)
    custom: str | None = Field(default=None, max_length=4000)


class QueueEdit(BaseModel):
    """排队消息改后的原话"""

    text: str = Field(min_length=1, max_length=20_000)


QUEUE_ERRORS = {
    "queue_item_not_found": (404, "这条已经发出去了，或者不在队列里了"),
    "steer_unavailable": (409, "这一轮已经结束，不能插话了"),
}
WORK_ERRORS = {"work_not_found": (404, "这件工作已经结束了")}


class Answer(BaseModel):
    """一次提问的回答，每题一条。选项是否存在、单选多选由宿主按原问题核对。"""

    answers: list[AnswerItem] = Field(min_length=1, max_length=64)

    def contract(self) -> QuestionAnswer:
        return QuestionAnswer(answers=tuple(QuestionAnswerItem(id=a.id, selected=tuple(a.selected), custom=a.custom)
                                            for a in self.answers))


QUESTION_ERRORS = {
    "question_not_found": (404, "这个问题已经结束，不能再回答"),
    "invalid_answer": (400, "回答和问题对不上，请刷新页面后重试"),
    "reply_queued": (409, "回答已经提交，正在等智能体接收"),
}


def bearer_matches(authorization: str | None, expected: str) -> bool:
    """先确认 `Bearer ` 前缀，再按字节常量时间比较；任何字符（含非 ASCII）都不会抛异常。"""
    if not authorization or not authorization.startswith("Bearer "):
        return False
    presented = authorization[7:].encode("utf-8", "surrogateescape")
    return hmac.compare_digest(presented, expected.encode("utf-8"))


def runs_on_device() -> HTTPException:
    """在用户设备上执行的对话（device.py）：业务服务不接发消息、停止、审批、回答，页面在那台设备上直接交给它。"""
    return HTTPException(status_code=409, detail={"code": "runs_on_device",
                                                  "message": "这段对话在创建它的电脑上执行，请到那台电脑上继续"})


def upstream_error(error: Exception, action: str) -> HTTPException:
    if isinstance(error, HostDraining):
        return HTTPException(status_code=503, detail={"code": error.code, "message": str(error)})
    if isinstance(error, SessionBusy):
        return HTTPException(status_code=409, detail={"code": "session_busy", "message": "会话正忙，请稍后重试"})
    if isinstance(error, SessionNotFound):
        return HTTPException(status_code=404, detail={"code": "session_not_running", "message": "会话当前没有在运行"})
    code = error.code if isinstance(error, KernelError) else "host_unreachable"
    log.warning("%s failed: %s %s", action, type(error).__name__, code)
    return HTTPException(status_code=502, detail={"code": "runtime_unavailable", "message": "运行时暂时不可用，请稍后重试"})


HOST_ERRORS = (KernelError, httpx.HTTPError, OSError)
CREDENTIAL_ERRORS = (ToolAccessRevoked, ToolCredentialUnavailable, ProfileUnavailable)


def credential_error(error: Exception) -> HTTPException:
    if isinstance(error, ToolAccessRevoked):
        return HTTPException(status_code=403, detail={"code": "not_a_member", "message": "你已不是本工作空间的成员"})
    if isinstance(error, ProfileUnavailable):
        return HTTPException(status_code=503, detail={"code": "runtime_profile_unavailable",
                                                      "message": "运行配置暂时不可用，请稍后重试"})
    return HTTPException(status_code=503, detail={"code": "tool_credentials_unavailable",
                                                  "message": "工具服务暂时不可用，请稍后重试"})


# 准备这一轮时会拒的：云端发消息与设备上执行的对话开始一轮（扩展的路由）是同一套准备，错误也同一套说法
TURN_REJECTIONS = (UnknownAnswerMode, MentionRejected, AnswerModeUnavailable, ScopeUnavailable, AttachmentUnavailable,
                   UnknownModel, ProfileUnavailable, QuotaExceeded, PresetUnavailable)


def turn_rejected(error: Exception) -> HTTPException:
    if isinstance(error, PresetUnavailable):
        return HTTPException(status_code=409, detail=str(error))
    if isinstance(error, QuotaExceeded):
        return HTTPException(status_code=429, detail=error.detail())
    if isinstance(error, UnknownAnswerMode):
        return HTTPException(status_code=422, detail="不认识这个回答方式，或现在不能用")
    if isinstance(error, MentionRejected | AttachmentUnavailable):
        return HTTPException(status_code=422 if isinstance(error, MentionRejected) else 409, detail=str(error))
    if isinstance(error, AnswerModeUnavailable):
        return HTTPException(status_code=503, detail="这个回答方式暂时不可用，换一种试试")
    if isinstance(error, ScopeUnavailable):
        return HTTPException(status_code=503, detail="这段对话的设置暂时取不到，请稍后再试")
    if isinstance(error, UnknownModel):
        return HTTPException(status_code=422, detail="这个模型不存在或已停用，换一个试试")
    return credential_error(error)


class CommandBody(BaseModel):
    """一行 / 命令：斜杠开头，名字是小写字母、数字、下划线、连字符（官方 dsh-commands 的语法），后面是这个命令自己的参数。"""

    model_config = ConfigDict(extra="forbid")

    line: str = Field(min_length=2, max_length=4000, pattern=r"^/[a-z0-9_-]+(?:\s[\s\S]*)?$")


class FeedbackBody(BaseModel):
    """对一轮回答的评分（照 DSH 官方的消息反馈）：赞或踩必填，分类与说明可选。"""

    model_config = ConfigDict(extra="forbid")
    rating: Literal["like", "dislike"]
    category: Literal["task-result", "instruction-following", "product-interaction", "service-stability",
                      "resource-cost", "security-privacy-permission", "other"] | None = None
    note: str | None = Field(default=None, max_length=MAX_NOTE)


def feedback_view(item: Feedback) -> dict:
    return {"runId": item.run_id, "rating": item.rating, "category": item.category, "note": item.note}


def _admission(limit: int, queue_size: int, timeout: float):
    """只限制新工作的投递阶段，排队时不占数据库连接、不写幂等回执。"""
    slots = asyncio.Semaphore(limit)
    pending = 0

    async def admit():
        nonlocal pending
        busy = HTTPException(status_code=503, headers={"Retry-After": "2"},
                             detail={"code": "runtime_overloaded", "message": "当前请求较多，本次未提交，请稍后重试"})
        # 同一事件循环中先记总数再等待。取消和超时也必须退还名额。
        if pending >= limit + queue_size:
            raise busy
        pending += 1
        try:
            try:
                async with asyncio.timeout(timeout):
                    await slots.acquire()
            except TimeoutError as error:
                raise busy from error
            try:
                yield
            finally:
                slots.release()
        finally:
            pending -= 1

    return admit


def build_router(service: ConversationService, current_actor: ActorDependency,
                 feedback: FeedbackStore | None = None, scopes: ConversationScopes | None = None,
                 embedded: Embedded | None = None, *, turn_concurrency: int = 0,
                 turn_queue_size: int = 64, turn_queue_timeout: float = 8.0) -> APIRouter:
    """embedded：网页嵌入（channels/web.py）。没给时带着渠道的调用者新建对话一律 403。"""
    router = APIRouter(prefix="/api/workspaces/{workspace_id}/conversations")
    Who = Annotated[Actor, Depends(current_actor)]
    admission = ([Depends(_admission(turn_concurrency, turn_queue_size, turn_queue_timeout), scope="function")]
                 if turn_concurrency else [])

    async def views(items) -> list[dict]:
        states = await service.states.of([c.id for c in items])
        return [conversation_view(c, states.get(c.id, IDLE)) for c in items]

    async def owned(conversation_id: str, who: Actor) -> Conversation:
        try:
            return await service.get(conversation_id=conversation_id, workspace_id=who.workspace_id, user_id=who.user_id)
        except ConversationNotFound as error:
            raise HTTPException(status_code=404, detail="会话不存在") from error

    RequestKey = Annotated[str | None, Header(alias="Idempotency-Key", pattern=r"^[A-Za-z0-9._:-]{1,128}$")]

    async def once(conversation: Conversation, who: Actor, key: str | None, operation: str,
                   body: BaseModel | None, execute: Callable[[], Awaitable[dict]], target: str = "") -> dict:
        payload = (who.user_id, who.channel_id, who.visitor, target, body.model_dump(mode="json") if body else None)
        try:
            return await service.requests.run(conversation, key, operation, payload, execute)
        except HostDraining as error:
            raise upstream_error(error, operation) from error
        except RequestConflict as error:
            raise HTTPException(status_code=409, detail=str(error)) from error

    async def embedded_mine(who: Actor) -> list[Conversation]:
        """从网页嵌入进来的人只看得到自己从这个渠道开的会话（公开访问时渠道账号是大家共用的）。"""
        found: list[Conversation] = []
        for conversation_id in await embedded.mine(who) if embedded is not None else ():
            try:
                found.append(await service.get(conversation_id=conversation_id, workspace_id=who.workspace_id,
                                               user_id=who.user_id))
            except ConversationNotFound:
                continue
        return found

    @router.post("", status_code=201, dependencies=admission)
    async def create(body: CreateConversation, who: Who, request: Request):
        """新建对话"""
        # 个人助理的对话只由宿主收到主人的 IM 消息时经激活接口建（conversations/activation.py）：页面上自己建的那段会拿到
        # 官方 im_* 工具（官方只替 IM 托管的会话办事，调了也是报错），侧栏还会当成个人助理置顶
        if body.preset == IM_ASSISTANT_PRESET:
            raise HTTPException(status_code=403, detail="个人助理的对话不能在这里新建，接到飞书后它会自己出现")
        if who.channel_id is not None:
            if embedded is None:
                raise HTTPException(status_code=403, detail="网页嵌入没有打开")
            if body.scope is not None:  # 嵌入页的范围由渠道定，访客不能自己挂
                raise HTTPException(status_code=403, detail="网页嵌入不能另挂范围")
            if body.preset:  # 嵌入页的访客不造插件
                raise HTTPException(status_code=403, detail="网页嵌入不能选会话预设")
            try:
                await embedded.admit_new(who, client_ip(request))
            except Throttled as error:
                raise HTTPException(status_code=429, detail=str(error)) from error
        try:
            selection = body.first_turn.selection() if body.first_turn else NO_SELECTION
            conversation = await service.create(workspace_id=who.workspace_id, user_id=who.user_id, title=body.title,
                                                selection=selection,
                                                answer_mode=body.first_turn.answer_mode if body.first_turn else None,
                                                channel_id=who.channel_id,
                                                source=EMBED_SOURCE if who.channel_id else "",
                                                scope=body.scope.claim() if body.scope else None,
                                                preset=body.preset)
        except PresetUnavailable as error:
            raise turn_rejected(error) from error
        except ScopeRejected as error:
            raise scope_rejected(error) from error
        except CREDENTIAL_ERRORS as error:
            raise credential_error(error) from error
        except HOST_ERRORS as error:
            raise upstream_error(error, "create conversation") from error
        if who.channel_id is not None:
            await embedded.started(who, conversation.id)
        return {"id": conversation.id, "title": conversation.title, "preset": conversation.preset}

    @router.get("")
    async def list_conversations(who: Who, limit: Annotated[int, Query(ge=1, le=MAX_PAGE)] = 30,
                                 before: datetime | None = None,
                                 ids: Annotated[str | None, Query(max_length=MAX_LOOKUP * 64)] = None,
                                 preset: Annotated[str | None, Query(pattern=PRESET_PATTERN)] = None,
                                 pinned: bool = False,
                                 archived: Literal["hide", "only", "all"] = "hide"):
        """列出我的对话
        ids（逗号分隔，最多 50 个）：只要这几段，一次取齐（侧栏按本机工作区分组时，列表里还没翻到的那些），这时不分页。
        preset：只要这个会话预设的，最近的在前，不分页。
        pinned=true：只要置顶的（左栏置顶区），最近置顶的在前，不分页。
        archived：hide 不列已归档的（默认）、only 只列已归档的、all 都列（左栏的归档筛选）。"""
        if who.channel_id is not None:
            return {"items": [conversation_view(c) for c in await embedded_mine(who)], "next": None}
        if pinned:
            found = await service.list_pinned(workspace_id=who.workspace_id, user_id=who.user_id)
            return {"items": await views(found), "next": None}
        if preset is not None:
            found = await service.list_by_preset(workspace_id=who.workspace_id, user_id=who.user_id, preset=preset)
            return {"items": await views(found), "next": None}
        if ids is not None:
            wanted = tuple(dict.fromkeys(item for item in ids.split(",") if item))
            if len(wanted) > MAX_LOOKUP:
                raise HTTPException(status_code=422, detail=f"一次最多取 {MAX_LOOKUP} 段对话")
            found = await service.list_by_ids(workspace_id=who.workspace_id, user_id=who.user_id, ids=wanted)
            return {"items": await views(found), "next": None}
        page = await service.list_page(workspace_id=who.workspace_id, user_id=who.user_id, limit=limit, before=before,
                                       archived=archived)
        return {"items": await views(page.items), "next": page.next.isoformat() if page.next else None}

    @router.get("/search")
    async def search(who: Who, q: Annotated[str, Query(min_length=1, max_length=100)]):
        """侧栏的搜索：标题、每轮问的话和回答正文里有 q 的对话，最近有动静的在前
        snippet 是命中的那句话的一段，field 说它出自哪里（title 只有标题命中、prompt 问的话、response 回答）。"""
        if who.channel_id is not None:
            return {"items": []}  # 嵌入页没有侧栏，也不让从这里搜到别的会话
        hits = await service.search(workspace_id=who.workspace_id, user_id=who.user_id, query=q)
        views_ = await views([h.conversation for h in hits])
        return {"items": [{**view, "snippet": h.snippet, "field": h.field} for view, h in zip(views_, hits, strict=True)]}

    @router.patch("/{conversation_id}")
    async def rename(conversation_id: str, body: RenameConversation, who: Who):
        """对话改名"""
        conversation = await owned(conversation_id, who)
        return conversation_view(await service.rename(conversation, body.title))

    @router.get("/{conversation_id}")
    async def get(conversation_id: str, who: Who):
        """一段对话的基本信息
        标题与来源。对话页按来源决定操作交给谁：在用户设备上执行的对话（来源 device）只能在那台设备上继续。"""
        return conversation_view(await owned(conversation_id, who))

    @router.get("/{conversation_id}/scope")
    async def scope(conversation_id: str, who: Who):
        """对话的范围：扩展给它定的名字与固定的回答方式（scopes.py）；没有范围是 null"""
        conversation = await owned(conversation_id, who)
        try:
            found = await scopes.of(conversation.workspace_id, conversation.id) if scopes else None
        except ScopeUnavailable as error:
            raise HTTPException(status_code=503, detail="这段对话的设置暂时取不到，请稍后再试") from error
        return None if found is None else {"label": found.label, "answerMode": found.answer_mode}

    @router.delete("/{conversation_id}", status_code=204)
    async def remove(conversation_id: str, who: Who):
        """删除对话"""
        conversation = await owned(conversation_id, who)
        try:
            await service.delete(conversation)
        except HOST_ERRORS as error:
            raise upstream_error(error, "delete conversation") from error
        return Response(status_code=204)

    async def organized(conversation: Conversation) -> dict:
        return (await views([conversation]))[0]

    @router.put("/{conversation_id}/pin")
    async def pin(conversation_id: str, who: Who):
        """置顶对话
        已经置顶的不动；已归档的不能置顶（409 conversation_archived，同官方）。"""
        try:
            return await organized(await service.set_pinned(await owned(conversation_id, who), True))
        except ConversationArchived as error:
            raise HTTPException(status_code=409, detail={"code": "conversation_archived",
                                                         "message": "已归档的对话不能置顶，请先取消归档"}) from error

    @router.delete("/{conversation_id}/pin")
    async def unpin(conversation_id: str, who: Who):
        """取消置顶"""
        return await organized(await service.set_pinned(await owned(conversation_id, who), False))

    @router.put("/{conversation_id}/archive")
    async def archive(conversation_id: str, who: Who, stop: bool = False):
        """归档对话
        同时取消置顶；已经归档的不动。还有工作在跑（本轮回答、子智能体、后台任务、指向它的定时任务）时不归档，409
        conversation_active 并在 activity 里列出来；stop=true 时先归档再停掉这些工作（同官方「停止并归档」）。"""
        conversation = await owned(conversation_id, who)
        try:
            return await organized(await service.set_archived(conversation, True, stop=stop))
        except ConversationActive as error:
            raise HTTPException(status_code=409, detail={"code": "conversation_active",
                                                         "message": "这段对话还有工作在进行，停止后才能归档",
                                                         "activity": activity_view(error.activity)}) from error
        except HOST_ERRORS as error:
            raise upstream_error(error, "archive") from error

    @router.delete("/{conversation_id}/archive")
    async def unarchive(conversation_id: str, who: Who):
        """取消归档"""
        return await organized(await service.set_archived(await owned(conversation_id, who), False))

    @router.post("/{conversation_id}/messages", status_code=202, dependencies=admission)
    async def send(conversation_id: str, body: SendMessage, who: Who, request: Request,
                   key: RequestKey = None):
        """发消息（提问或插话）"""
        conversation = await owned(conversation_id, who)
        if who.channel_id is not None and embedded is not None:
            try:
                await embedded.admit(who, client_ip(request))
            except Throttled as error:
                raise HTTPException(status_code=429, detail=str(error)) from error

        async def execute() -> dict:
            try:
                message_id = await service.send(conversation, body.turn(), body.selection(),
                                                tuple(body.attachments or ()), visitor=who.visitor)
            except RunsOnDevice as error:
                raise runs_on_device() from error
            except TURN_REJECTIONS as error:
                raise turn_rejected(error) from error
            except ModelUnknown as error:
                raise HTTPException(status_code=503, detail="这个模型暂时用不了，请稍后再试或换一个") from error
            except CREDENTIAL_ERRORS as error:
                raise credential_error(error) from error
            except HostDraining:
                raise
            except HOST_ERRORS as error:
                raise upstream_error(error, "send") from error
            return {"messageId": message_id}

        return await once(conversation, who, key, "send", body, execute)

    if feedback is not None:
        RunId = Annotated[str, Path(pattern=RUN_ID.pattern)]

        @router.get("/{conversation_id}/feedback")
        async def list_feedback(conversation_id: str, who: Who):
            """我对回答的评价"""
            conversation = await owned(conversation_id, who)
            return {"items": [feedback_view(item) for item in await feedback.list(conversation)]}

        @router.put("/{conversation_id}/feedback/{run_id}")
        async def put_feedback(conversation_id: str, run_id: RunId, body: FeedbackBody, who: Who):
            """评价一次回答"""
            conversation = await owned(conversation_id, who)
            return feedback_view(await feedback.put(conversation, run_id, body.rating, body.category, body.note))

        @router.delete("/{conversation_id}/feedback/{run_id}", status_code=204)
        async def delete_feedback(conversation_id: str, run_id: RunId, who: Who):
            """撤回评价"""
            await feedback.delete(await owned(conversation_id, who), run_id)
            return Response(status_code=204)

    @router.post("/{conversation_id}/read", status_code=204)
    async def mark_read(conversation_id: str, who: Who, body: ReadBody | None = None) -> None:
        """标为已读

        打开对话、看着一轮回答结束时调：turn 是页面上看到的最近结束的那一轮（结束那一行是后台写的，可能还没落库），不给就
        读到此刻最近结束的一轮。已读只往前走，顺带清掉手动标的未读。侧栏的「没看过」据此消掉。
        """
        await service.states.mark_read(await owned(conversation_id, who), body.turn if body else None)

    @router.post("/{conversation_id}/unread", status_code=204)
    async def mark_unread(conversation_id: str, who: Who) -> None:
        """标为未读

        侧栏行菜单里手动标：下次打开之前一直算没看过。
        """
        await service.states.mark_unread(await owned(conversation_id, who))

    @router.post("/{conversation_id}/warm", status_code=204)
    async def warm(conversation_id: str, who: Who) -> None:
        """预热对话

        输入框里加了附件、快要发消息时调：先把宿主上的对话和沙箱容器备好，发送时不用现开、现建。尽力而为，
        失败不报错（发送时照常会再开）。
        """
        await service.warm(await owned(conversation_id, who))

    @router.post("/{conversation_id}/cancel")
    async def cancel(conversation_id: str, who: Who,
                     key: RequestKey = None):
        """停止正在进行的回答

        排在下一轮的消息留着不发，等用户接着发（POST …/queue/resume）或删掉。"""
        conversation = await owned(conversation_id, who)

        async def execute() -> dict:
            try:
                result = await service.cancel(conversation, keep_queue=True)
            except RunsOnDevice as error:
                raise runs_on_device() from error
            except HOST_ERRORS as error:
                raise upstream_error(error, "cancel") from error
            return {"settled": result.settled, "status": result.status}

        return await once(conversation, who, key, "cancel", None, execute)

    @router.get("/{conversation_id}/commands")
    async def commands(conversation_id: str, who: Who):
        """这段对话能用的 / 命令
        插件登记的命令（例如开了「长任务目标」就有 /goal），按这段对话启用的插件列出。在设备上执行的对话由那台电脑列。"""
        conversation = await owned(conversation_id, who)
        try:
            listed = await service.commands(conversation)
        except RunsOnDevice as error:
            raise runs_on_device() from error
        except HOST_ERRORS as error:
            raise upstream_error(error, "list commands") from error
        return {"commands": [{"name": c.name, "description": c.description,
                              **({"hint": c.hint} if c.hint else {}),
                              **({"definition_id": c.definition_id} if c.definition_id else {})} for c in listed]}

    @router.get("/{conversation_id}/goal")
    async def goal(conversation_id: str, who: Who):
        """长任务目标的自动续跑状态
        自动接着做此刻开着没有：宿主重启、对话重新打开后先关上，要「恢复」才再开。在设备上执行的对话由那台电脑答。"""
        conversation = await owned(conversation_id, who)
        try:
            armed = await service.goal_armed(conversation)
        except RunsOnDevice as error:
            raise runs_on_device() from error
        except HOST_ERRORS as error:
            raise upstream_error(error, "read goal") from error
        return {"armed": armed}

    @router.post("/{conversation_id}/commands", dependencies=admission)
    async def run_command(conversation_id: str, body: CommandBody, who: Who):
        """执行一行 / 命令
        直接作用在这段对话的智能体上，不发给模型、不算一轮；结果当场返回，也记进对话历史。"""
        conversation = await owned(conversation_id, who)
        try:
            outcome = await service.run_command(conversation, body.line)
        except RunsOnDevice as error:
            raise runs_on_device() from error
        except CommandUnknown as error:
            raise HTTPException(status_code=404, detail={"code": "command_unknown", "message": str(error)}) from error
        except HOST_ERRORS as error:
            raise upstream_error(error, "run command") from error
        return {"command_id": outcome.command_id, "kind": outcome.kind,
                **({"text": outcome.text} if outcome.text is not None else {})}

    @router.get("/{conversation_id}/approvals")
    async def approvals(conversation_id: str, who: Who):
        """待审批的操作"""
        conversation = await owned(conversation_id, who)
        try:
            pending = await service.approvals(conversation)
        except HOST_ERRORS as error:
            raise upstream_error(error, "list approvals") from error
        return [a.model_dump(exclude={"schema_version"}) for a in pending]

    @router.post("/{conversation_id}/approvals/{approval_id}")
    async def decide(conversation_id: str, body: Decision, who: Who, approval_id: Annotated[str, APPROVAL_ID],
                     key: RequestKey = None):
        """批准或拒绝一个操作"""
        conversation = await owned(conversation_id, who)
        annotate(allow=body.allow, scope=body.scope)

        async def execute() -> dict:
            try:
                await service.decide(conversation, approval_id, body.allow, remember=body.allow and body.scope == "session")
            except RunsOnDevice as error:
                raise runs_on_device() from error
            except KernelError as error:
                if error.status == 404:
                    raise HTTPException(status_code=404, detail="审批不存在或已结束") from error
                raise upstream_error(error, "decide approval") from error
            except (httpx.HTTPError, OSError) as error:
                raise upstream_error(error, "decide approval") from error
            return {"approvalId": approval_id, "allow": body.allow, "scope": body.scope}

        return await once(conversation, who, key, "decide", body, execute, approval_id)

    @router.get("/{conversation_id}/questions")
    async def questions(conversation_id: str, who: Who):
        """智能体在等我回答的问题"""
        conversation = await owned(conversation_id, who)
        try:
            pending = await service.questions(conversation)
        except HOST_ERRORS as error:
            raise upstream_error(error, "list questions") from error
        return [q.model_dump(exclude={"schema_version": True, "questions": {"__all__": {
            "schema_version": True, "options": {"__all__": {"schema_version"}}}}}) for q in pending]

    @router.post("/{conversation_id}/questions/{question_id}")
    async def answer(conversation_id: str, body: Answer, who: Who, question_id: Annotated[str, QUESTION_ID],
                     key: RequestKey = None):
        """回答智能体的问题"""
        conversation = await owned(conversation_id, who)
        annotate(answers=len(body.answers))  # 回答内容可能敏感，审计只记题数

        async def execute() -> dict:
            try:
                await service.answer(conversation, question_id, body.contract())
            except RunsOnDevice as error:
                raise runs_on_device() from error
            except CREDENTIAL_ERRORS as error:
                raise credential_error(error) from error
            except KernelError as error:
                if error.code in QUESTION_ERRORS:
                    status, message = QUESTION_ERRORS[error.code]
                    log.info("answer question %s rejected by host: %s", question_id, error)
                    raise HTTPException(status_code=status, detail={"code": error.code, "message": message}) from error
                raise upstream_error(error, "answer question") from error
            except (httpx.HTTPError, OSError) as error:
                raise upstream_error(error, "answer question") from error
            return {"questionId": question_id}

        return await once(conversation, who, key, "answer", body, execute, question_id)

    @router.get("/{conversation_id}/queue")
    async def queue(conversation_id: str, who: Who):
        """排在下一轮的消息

        一轮还在跑时「完成后发送」的消息排在这里，这一轮结束后按顺序发；排队栏在页面上列出、编辑、删除、插话。变化也随对话
        事件流推出（kind 为 queue 的整列快照），这里给打开页面时补一次。"""
        conversation = await owned(conversation_id, who)
        try:
            items = await service.queue(conversation)
        except HOST_ERRORS as error:
            raise upstream_error(error, "list queue") from error
        return [{"id": item.id, "text": item.text} for item in items]

    async def _host_call(step, known: dict[str, tuple[int, str]], label: str):
        """转给宿主的一步：known 里的错误换成给人看的话"""
        try:
            return await step
        except RunsOnDevice as error:
            raise runs_on_device() from error
        except HostDraining:
            raise
        except KernelError as error:
            if error.code in known:
                status, message = known[error.code]
                raise HTTPException(status_code=status, detail={"code": error.code, "message": message}) from error
            raise upstream_error(error, label) from error
        except (httpx.HTTPError, OSError) as error:
            raise upstream_error(error, label) from error

    async def _queue_call(step) -> None:
        """改排队的消息、接着发"""
        await _host_call(step, QUEUE_ERRORS, "update queue")

    @router.get("/{conversation_id}/work")
    async def running_work(conversation_id: str, who: Who):
        """正在进行的工作

        此刻还在跑的子智能体与后台任务的编号。名称与进度随对话事件流来（kind 为 subagent、background_job），页面用这里核对
        还在不在跑。"""
        work = await _host_call(service.work(await owned(conversation_id, who)), WORK_ERRORS, "list work")
        return [{"id": work_id} for work_id in work]

    @router.get("/{conversation_id}/work/{work_id}/output")
    async def work_output(conversation_id: str, who: Who, work_id: Annotated[str, QUESTION_ID]):
        """一件后台任务最近的输出"""
        step = service.work_output(await owned(conversation_id, who), work_id)
        output = await _host_call(step, WORK_ERRORS, "read work output")
        return {"text": output.text, "truncated": output.truncated}

    @router.post("/{conversation_id}/work/{work_id}/stop")
    async def stop_work(conversation_id: str, who: Who, work_id: Annotated[str, QUESTION_ID]):
        """停一件正在进行的工作

        只停这一个子智能体或后台任务，别的照旧；智能体会知道是用户停的。已经结束的回 404。"""
        await _host_call(service.stop_work(await owned(conversation_id, who), work_id), WORK_ERRORS, "stop work")
        return {"accepted": True}

    async def _queue_step(conversation_id: str, who: Actor, item_id: str, action, key: str | None,
                          body: QueueEdit | None = None) -> dict:
        conversation = await owned(conversation_id, who)

        async def execute() -> dict:
            await _queue_call(service.update_queue(conversation, item_id, action, body.text if body else None))
            return {"itemId": item_id}

        return await once(conversation, who, key, f"queue.{action}", body, execute, item_id)

    @router.post("/{conversation_id}/queue/resume", dependencies=admission)
    async def resume_queue(conversation_id: str, who: Who, key: RequestKey = None):
        """接着发排着的消息

        停止回答以后排着的消息留在排队栏里，这里从第一条开始按顺序发；没有排着的回 404。"""
        conversation = await owned(conversation_id, who)

        async def execute() -> dict:
            await _queue_call(service.resume_queue(conversation))
            return {"accepted": True}

        return await once(conversation, who, key, "queue.resume", None, execute)

    @router.patch("/{conversation_id}/queue/{item_id}")
    async def edit_queued(conversation_id: str, body: QueueEdit, who: Who, item_id: Annotated[str, QUESTION_ID],
                          key: RequestKey = None):
        """改一条排着的消息

        只改用户原话，跟着的附件、@ 照留；已经发出去的回 404。"""
        return await _queue_step(conversation_id, who, item_id, "edit", key, body)

    @router.delete("/{conversation_id}/queue/{item_id}")
    async def remove_queued(conversation_id: str, who: Who, item_id: Annotated[str, QUESTION_ID],
                            key: RequestKey = None):
        """删掉一条排着的消息"""
        return await _queue_step(conversation_id, who, item_id, "remove", key)

    @router.post("/{conversation_id}/queue/{item_id}/steer")
    async def steer_queued(conversation_id: str, who: Who, item_id: Annotated[str, QUESTION_ID],
                           key: RequestKey = None):
        """把一条排着的消息插话发送

        交给正在跑的这一轮（同回答过程中按 Ctrl/⌘ + 回车）；这一轮已经结束回 409。"""
        return await _queue_step(conversation_id, who, item_id, "steer", key)

    async def _question_step(conversation_id: str, who, question_id: str, step, label: str) -> None:
        """限时提问的认领与到时：题不在前台等了回 404（页面按对话状态收起），别的照作答处理。"""
        conversation = await owned(conversation_id, who)
        try:
            await step(conversation, question_id)
        except RunsOnDevice as error:
            raise runs_on_device() from error
        except KernelError as error:
            if error.code in QUESTION_ERRORS:
                status, message = QUESTION_ERRORS[error.code]
                raise HTTPException(status_code=status, detail={"code": error.code, "message": message}) from error
            raise upstream_error(error, label) from error
        except (httpx.HTTPError, OSError) as error:
            raise upstream_error(error, label) from error

    @router.post("/{conversation_id}/questions/{question_id}/hold")
    async def hold_question(conversation_id: str, who: Who, question_id: Annotated[str, QUESTION_ID]):
        """开着一道限时提问：续约认领

        页面开着这段对话、题还在前台等时每 15 秒调一次，宿主照官方「有客户端认领就不自己到期」，由页面倒数；停了 45 秒
        没续（页面关了）就松开，按原截止时间接着计。"""
        await _question_step(conversation_id, who, question_id, service.hold_question, "hold question")
        return {"questionId": question_id, "state": "open"}

    @router.post("/{conversation_id}/questions/{question_id}/timeout")
    async def time_out_question(conversation_id: str, who: Who, question_id: Annotated[str, QUESTION_ID]):
        """限时提问的倒计时到了：结束前台等待

        智能体照官方先继续，问题仍可答（之后的回答会开新一轮送回）。"""
        await _question_step(conversation_id, who, question_id, service.time_out_question, "time out question")
        return {"questionId": question_id, "state": "continued"}

    @router.get("/{conversation_id}/events")
    async def events(conversation_id: str, who: Who, after: int = 0,
                     last_event_id: Annotated[str | None, Header()] = None):
        """对话事件流（SSE）"""
        conversation = await owned(conversation_id, who)
        feed = service.events(conversation, parse_cursor(last_event_id, after))
        return EventSourceResponse(event_stream(feed), ping=15)

    return router


async def event_stream(feed: AsyncIterator[Outgoing]) -> AsyncIterator[dict | ServerSentEvent]:
    """对话事件流的内容。一开头先发一行注释：还没有任何事件的对话（例如扩展先建好、还没问过的），经开发服务器这类 Node
    代理时，响应头要等第一段内容才转给浏览器，不先发一行就要干等到第一个心跳（15 秒），页面一直写「正在连接…」。
    浏览器那边注释行直接跳过（api/sse.ts）。"""
    yield ServerSentEvent(comment="connected")
    async for item in feed:
        data = json.dumps(item.payload, ensure_ascii=False)
        # 逐字片段不带 id：浏览器的 Last-Event-ID 只停在落库的事件上
        yield ({"event": item.type, "data": data} if item.sse_id is None
               else {"id": item.sse_id, "event": item.type, "data": data})


def build_answer_modes_router(modes: AnswerModes, current_actor: ActorDependency) -> APIRouter:
    router = APIRouter(prefix="/api/workspaces/{workspace_id}/answer-modes")
    Who = Annotated[Actor, Depends(current_actor)]

    @router.get("")
    async def list_answer_modes(who: Who):
        """可选的回答方式
        输入框左上角的下拉：内置的智能体、快速问答，加上扩展登记、这个人此刻能用的。"""
        found = await modes.for_user(ModeContext(workspace_id=who.workspace_id, user_id=who.user_id))
        return {"items": [{"id": m.id, "label": m.label, "description": m.description} for m in found]}

    return router
