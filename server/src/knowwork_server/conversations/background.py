"""后台会话：扩展在 worker 里替某个用户发起 Agent 对话（例如评测时按某种回答方式逐题发问）。

对话只能在业务服务进程里跑（会话泵、宿主连接、令牌续期都在这里），worker 不能自己跑，所以经内部端口调这里的
四个接口：建会话、发一轮、看这一轮到哪了、取消。发消息和用户在页面上走同一条路（回答方式、@、补上下文、权限
都照常判），只是会话标成后台会话：不进本人的「最近」和搜索，打开链接照样能看，便于核对 Agent 做了什么。

令牌：worker 用部署主密钥按用途派生的子密钥签短期令牌（受众 background，带工作空间），这里核对受众、签名、
过期与空间。内部端口本来只给宿主和 worker 连，令牌是第二道。

- POST /internal/background/conversations                        建会话，body {user_id, title, preset?}（preset 是会话预设，
                                                                  同公开端口建对话：只给某类对话的工具跟着它走）
- POST /internal/background/conversations/{id}/messages          发一轮，body {user_id, text, answer_mode, background_model?,
                                                                  trigger?}（background_model 为真：没人在旁边等的批量活，
                                                                  管理员选了后台任务模型就换成它，models/defaults.py；评测这类
                                                                  要量用户实际用的模型的不带，照旧用对话默认。trigger 默认
                                                                  user，系统替本人复盘这类发 learning，交给额度判定）
- GET  /internal/background/conversations/{id}?user_id=          最近一轮：status（running / completed / cancelled /
                                                                  failed，还没开始是 pending）、asking（在等用户回答）、answer
- POST /internal/background/conversations/{id}/cancel            取消正在跑的一轮，body {user_id}

业务服务进程里的扩展用 LocalBackground 替用户建对话：判定和上面一样，只是不走 HTTP；能指定对话 id，扩展先拿这个 id
记下自己的东西（例如对话挂的专家），建对话时编译运行配置就已经按它来。
"""

import re
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Annotated, Literal

import httpx
from fastapi import APIRouter, Depends, Header, HTTPException, Path, Query
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker

from ..access.rls import set_workspace
from ..db.base import in_workspace
from ..kernel.contract import ANSWER_MODE_PATTERN, PRESET_PATTERN, KernelError, TurnInput
from ..kernel.tokens import TokenError, TokenSigner, derive_key
from .answer_modes import AnswerModeUnavailable, UnknownAnswerMode
from .events_v1 import assistant_text
from .mention_kinds import MentionRejected
from .models import RunEvent, RunSummary
from .quota import QuotaExceeded
from .service import ConversationExists, ConversationNotFound, ConversationService

AUDIENCE = "background"
PURPOSE = "background-turns"  # 子密钥的用途，和宿主回调的令牌互不通用
TOKEN_TTL_SECONDS = 60
PENDING = "pending"
ANSWER_EVENTS = 500  # 找回答时往回看的事件条数
ID_PATTERN = r"^[A-Za-z0-9_\-]{1,64}$"
CONVERSATION_ID = re.compile(ID_PATTERN)
PRESET = re.compile(PRESET_PATTERN)
ID = Annotated[str, Path(pattern=ID_PATTERN)]
UserId = Annotated[str, Field(min_length=1, max_length=64)]
MemberCheck = Callable[[str, str], bool]  # (用户, 空间) → 是不是空间成员
BackgroundModel = Callable[[], Awaitable[str | None]]  # 后台任务模型的别名，没选为 None（ModelCatalog.background_model）


def background_signer(master_key: str) -> TokenSigner:
    return TokenSigner(derive_key(master_key, PURPOSE))


class CreateBody(BaseModel):
    user_id: UserId
    title: str = Field(default="", max_length=200)
    preset: str = ""  # 会话预设，空的是没有

    @field_validator("preset")
    @classmethod
    def _preset(cls, value: str) -> str:
        if value and not PRESET.fullmatch(value):
            raise ValueError("会话预设不合规")
        return value


class SendBody(BaseModel):
    user_id: UserId
    text: str = Field(min_length=1, max_length=20_000)
    answer_mode: str = Field(default="agent", pattern=ANSWER_MODE_PATTERN)
    background_model: bool = False
    # 谁发起的（额度判定用）：只认这两种，定时任务、长任务这类别的来源不能经这里冒充
    trigger: Literal["user", "learning"] = "user"


class UserBody(BaseModel):
    user_id: UserId


@dataclass(frozen=True)
class TurnState:
    status: str  # pending | running | completed | cancelled | failed
    asking: bool = False  # Agent 在等用户回答（ask_user_question）
    answer: str = ""  # 最后一条助手消息的文字

    @property
    def ended(self) -> bool:
        return self.status not in (PENDING, "running")


async def _no_background_model() -> str | None:
    return None


def build_background_router(service: ConversationService, signer: TokenSigner, sessionmaker: async_sessionmaker, *,
                            member: MemberCheck, background_model: BackgroundModel = _no_background_model) -> APIRouter:
    router = APIRouter(prefix="/internal/background/conversations")

    def workspace(authorization: Annotated[str, Header()] = "") -> str:
        scheme, _, token = authorization.partition(" ")
        try:
            if scheme.lower() != "bearer":
                raise TokenError("no bearer token")
            return signer.verify(token, audience=AUDIENCE).workspace_id
        except TokenError as error:
            raise HTTPException(status_code=401, detail="令牌无效") from error

    Workspace = Annotated[str, Depends(workspace)]

    def require_member(user_id: str, workspace_id: str) -> None:
        if not member(user_id, workspace_id):
            raise HTTPException(status_code=403, detail="这个人不是这个空间的成员")

    async def owned(conversation_id: str, workspace_id: str, user_id: str):
        require_member(user_id, workspace_id)
        try:
            return await service.get(conversation_id=conversation_id, workspace_id=workspace_id, user_id=user_id)
        except ConversationNotFound as error:
            raise HTTPException(status_code=404, detail="没有这个会话") from error

    # 会话这些表开了行级安全：公开接口在鉴权时声明当前空间，这里按令牌里的空间声明（同渠道机器人）
    @router.post("")
    async def create(body: CreateBody, workspace_id: Workspace) -> dict[str, str]:
        """建后台会话"""
        require_member(body.user_id, workspace_id)
        with in_workspace(workspace_id):
            conversation = await service.create(workspace_id=workspace_id, user_id=body.user_id, title=body.title,
                                                background=True, preset=body.preset)
        return {"id": conversation.id}

    @router.post("/{conversation_id}/messages")
    async def send(conversation_id: ID, body: SendBody, workspace_id: Workspace) -> dict[str, str]:
        """在后台会话里发一轮"""
        with in_workspace(workspace_id):
            conversation = await owned(conversation_id, workspace_id, body.user_id)
            model = await background_model() if body.background_model else None
            try:
                message_id = await service.send(conversation, TurnInput(text=body.text, answer_mode=body.answer_mode,
                                                                        model=model), trigger=body.trigger)
            except (UnknownAnswerMode, MentionRejected) as error:
                raise HTTPException(status_code=422, detail="不认识这个回答方式，或这个人现在不能用") from error
            except AnswerModeUnavailable as error:
                raise HTTPException(status_code=503, detail="这个回答方式暂时不可用") from error
            except QuotaExceeded as error:
                raise HTTPException(status_code=429, detail=error.detail()) from error
        return {"message_id": message_id}

    @router.get("/{conversation_id}")
    async def state(conversation_id: ID, workspace_id: Workspace,
                    user_id: Annotated[str, Query(min_length=1, max_length=64)]) -> dict[str, object]:
        """后台会话最近一轮到哪了"""
        with in_workspace(workspace_id):
            conversation = await owned(conversation_id, workspace_id, user_id)
            status, answer = await _latest(sessionmaker, workspace_id, conversation_id)
            asking = bool(await service.questions(conversation)) if status == "running" else False
        return {"status": status, "asking": asking, "answer": answer}

    @router.post("/{conversation_id}/cancel")
    async def cancel(conversation_id: ID, body: UserBody, workspace_id: Workspace) -> dict[str, bool]:
        """取消后台会话正在跑的一轮"""
        with in_workspace(workspace_id):
            conversation = await owned(conversation_id, workspace_id, body.user_id)
            await service.cancel(conversation)
        return {"ok": True}

    return router


class LocalBackground:
    """业务服务进程里替用户建对话（扩展经 ApiContext.background 用）。出错抛 BackgroundTurnError，status 同内部端口：
    403 不是空间成员、409 指定的 id 已经有了、422 id 不合规、502 宿主连不上（同公开端口建对话）。"""

    def __init__(self, service: ConversationService, *, member: MemberCheck) -> None:
        self._service, self._member = service, member

    async def create(self, workspace_id: str, user_id: str, *, title: str = "",
                     conversation_id: str | None = None, background: bool = True, preset: str = "") -> str:
        """background 为真时对话不进本人的「最近」和搜索（同内部端口），为假时照常进（例如他从专家页开的对话）。
        preset 是会话预设（同内部端口）。"""
        if not self._member(user_id, workspace_id):
            raise BackgroundTurnError("这个人不是这个空间的成员", status=403)
        if conversation_id is not None and not CONVERSATION_ID.fullmatch(conversation_id):
            raise BackgroundTurnError(f"对话 id 不合规：{conversation_id}", status=422)
        if preset and not PRESET.fullmatch(preset):
            raise BackgroundTurnError(f"会话预设不合规：{preset}", status=422)
        with in_workspace(workspace_id):
            try:
                conversation = await self._service.create(workspace_id=workspace_id, user_id=user_id, title=title,
                                                          background=background, conversation_id=conversation_id,
                                                          preset=preset)
            except ConversationExists as error:
                raise BackgroundTurnError(f"已经有这个对话：{conversation_id}", status=409) from error
            except (KernelError, httpx.HTTPError, OSError) as error:  # 宿主开不了会话：对话已经撤掉
                raise BackgroundTurnError("运行时暂时连不上，请稍后再试", status=502) from error
        return conversation.id


async def _latest(sessionmaker: async_sessionmaker, workspace_id: str, conversation_id: str) -> tuple[str, str]:
    """最近一轮的状态（运行记录）与最后一条助手消息（事件是批量异步落库的，刚结束时可能还差最后几条）。"""
    async with sessionmaker() as session, session.begin():
        await set_workspace(session, workspace_id)
        summary = await session.scalar(select(RunSummary).where(RunSummary.conversation_id == conversation_id)
                                       .order_by(RunSummary.turn.desc()).limit(1))
        events = await session.scalars(select(RunEvent).where(RunEvent.conversation_id == conversation_id,
                                                              RunEvent.kind == "session/event")
                                       .order_by(RunEvent.seq.desc()).limit(ANSWER_EVENTS))
        answer = next((text for text in (_assistant(e.data) for e in events) if text), "")
    if summary is None:
        return PENDING, answer
    return (summary.status if summary.ended_at is not None else "running"), answer


def _assistant(data: object) -> str:
    if not isinstance(data, dict) or data.get("type") != "assistant/message":
        return ""
    return assistant_text(data.get("data"))


class BackgroundTurnError(Exception):
    """业务服务拒绝或连不上；message 是给扩展记日志、写进任务原因的一句。status 是业务服务回的 HTTP 状态（连不上时
    为空）：4xx 是这个人、这个回答方式本身不行，重试没用；5xx 和连不上可以重试。"""

    def __init__(self, message: str, *, status: int | None = None) -> None:
        super().__init__(message)
        self.status = status

    @property
    def retryable(self) -> bool:
        return self.status is None or self.status >= 500


class BackgroundTurns:
    """worker 里的客户端：扩展经 WorkerContext.turns 用它替用户发起对话。每次请求现签一张短期令牌。"""

    def __init__(self, base_url: str, signer: TokenSigner, http: httpx.AsyncClient) -> None:
        self._base = f"{base_url.rstrip('/')}/internal/background/conversations"
        self._signer, self._http = signer, http

    async def create(self, workspace_id: str, user_id: str, *, title: str = "", preset: str = "") -> str:
        body = await self._call("POST", "", workspace_id,
                                json={"user_id": user_id, "title": title, **({"preset": preset} if preset else {})})
        return str(body["id"])

    async def send(self, workspace_id: str, user_id: str, conversation_id: str, text: str, *,
                   answer_mode: str = "agent", background_model: bool = False, trigger: str = "user") -> None:
        """background_model：这是没人在旁边等的批量活（如 AI 起草），用管理员选的后台任务模型（没选跟对话默认一样）。
        trigger：系统替本人发起的复盘这类传 learning（额度判定据此区分），默认算本人发起。"""
        await self._call("POST", f"/{conversation_id}/messages", workspace_id,
                         json={"user_id": user_id, "text": text, "answer_mode": answer_mode,
                               **({"background_model": True} if background_model else {}),
                               **({"trigger": trigger} if trigger != "user" else {})})

    async def state(self, workspace_id: str, user_id: str, conversation_id: str) -> TurnState:
        body = await self._call("GET", f"/{conversation_id}", workspace_id, params={"user_id": user_id})
        return TurnState(status=str(body["status"]), asking=bool(body.get("asking")), answer=str(body.get("answer", "")))

    async def cancel(self, workspace_id: str, user_id: str, conversation_id: str) -> None:
        await self._call("POST", f"/{conversation_id}/cancel", workspace_id, json={"user_id": user_id})

    async def _call(self, method: str, path: str, workspace_id: str, **kwargs) -> dict:
        token = self._signer.issue(audience=AUDIENCE, workspace_id=workspace_id, ttl_seconds=TOKEN_TTL_SECONDS)
        try:
            response = await self._http.request(method, f"{self._base}{path}",
                                                headers={"Authorization": f"Bearer {token}"}, **kwargs)
        except httpx.HTTPError as error:
            raise BackgroundTurnError(f"连不上业务服务的内部端口：{type(error).__name__}") from error
        if response.status_code >= 400:
            detail = _detail(response)
            raise BackgroundTurnError(f"业务服务拒绝了（{response.status_code}）：{detail}", status=response.status_code)
        return response.json()


def _detail(response: httpx.Response) -> str:
    """detail 是字符串或 {code, message}（例如额度用完）：取给人看的那句。"""
    try:
        detail = response.json().get("detail", "")
    except ValueError:
        return response.text[:200]
    if isinstance(detail, dict) and isinstance(detail.get("message"), str):
        return detail["message"][:200]
    return str(detail)[:200]
