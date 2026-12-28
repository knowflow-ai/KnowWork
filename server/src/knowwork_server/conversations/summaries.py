"""每轮汇总（run_summary）：挂在事件泵的观察者上，回合开始时插一行（进行中），结束时补齐状态、起止时间、提问、
用过的工具，以及各模块给的事实（contribute 登记，如知识模块的检索次数与引用条数）。

同其他观察者一样在泵的帧处理里同步调用、立即返回，写库放后台任务，失败只记日志。开始与结束两次写都按
（会话, 轮次）upsert，谁先落库都对：很短的一轮，结束那次可能先写进去。进程内记账：进程重启后才收到结束帧的那一轮，
提问、工具记不全，状态照样补上。

管理端「运行记录」的列表读它（SummaryQuery），点开一轮的详情照旧读原始帧。
"""

import asyncio
import logging
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import and_, cast, func, literal, or_, select, update
from sqlalchemy.dialects.postgresql import JSONPATH, insert
from sqlalchemy.ext.asyncio import async_sessionmaker

from ..access.rls import set_workspace
from .events_v1 import TRIGGER_TITLES, assistant_text, trigger_text, user_parts
from .models import AnswerFeedback, Conversation, RunSummary
from .search import searchable

log = logging.getLogger(__name__)

RUNNING = "running"
# 宿主 turn/end 的 reason.kind → 状态：写满长度截断的也算答完；用户中止是取消；被拦截、出错和不认识的算失败
STATUSES = {"completed": "completed", "max-tokens": "completed", "aborted": "cancelled", "cancelled": "cancelled",
            "interrupted": "cancelled"}
FAILED = "failed"
MAX_QUESTION = 2000
# 侧栏「等你」：投影出的界面事件（events_v1）里，这些让这一轮不再等人
RUN_EDGES = ("run.started", "run.completed", "run.failed", "run.cancelled")
SETTLED = ("item.completed", "item.failed")


def _turn_of(run_id: Any) -> int | None:
    if isinstance(run_id, str) and run_id.startswith("run-") and run_id[4:].isdigit():
        return int(run_id[4:])
    return None


@dataclass(frozen=True)
class _Waiting:
    """一段对话此刻在等的东西：第几轮、哪几项（项目编号 → approval | input）"""
    turn: int | None = None
    items: Mapping[str, str] = field(default_factory=dict)


def _next_waiting(current: _Waiting, ui: Any) -> tuple[_Waiting, bool]:
    """按投影出的界面事件推进；第二个值是这一批里有没有相关的事件"""
    relevant = False
    for event in ui if isinstance(ui, (list, tuple)) else ():
        if not isinstance(event, Mapping):
            continue
        kind, item = event.get("type"), event.get("item_id")
        data = event.get("data") if isinstance(event.get("data"), Mapping) else {}
        if kind in RUN_EDGES:
            turn = _turn_of(event.get("run_id")) if kind == "run.started" else current.turn
            current, relevant = _Waiting(turn), True
        elif kind == "run.waiting" and isinstance(item, str):
            reason = str(data.get("reason") or "")
            current = _Waiting(_turn_of(event.get("run_id")) or current.turn, {**current.items, item: reason})
            relevant = True
        elif isinstance(item, str) and (kind in SETTLED or (kind == "item.updated" and data.get("state") == "continued")):
            current = _Waiting(current.turn, {key: value for key, value in current.items.items() if key != item})
            relevant = True
    return current, relevant


@dataclass(frozen=True)
class TurnEnded:
    """结束的一轮，交给各模块算自己的事实、做自己的事。answer 是最后一条助手回答的全文；user_id 是会话的主人
    （提问的人），查不到时为 None。"""

    workspace_id: str
    conversation_id: str
    turn: int
    question: str
    answer: str
    status: str
    user_id: str | None = None
    started_at: datetime | None = None  # 这一轮开始的时刻（模块按它取这一轮自己的记录）；没看到开始帧时为 None
    # 这一轮的工具调用次数与其中失败的次数（运行记录的 tools 是去重的名字，看不出调了几次）：模块按它定节奏，
    # 例如累计调用次数到了就排一次复盘。进程重启后才收到结束帧的那一轮记不全，按 0 算
    tool_calls: int = 0
    tool_failures: int = 0


Contributor = Callable[[TurnEnded], Awaitable[Mapping[str, Any] | None]]
OwnerLookup = Callable[[str], Awaitable[str | None]]


@dataclass(frozen=True)
class _Turn:
    turn: int | None = None
    started: datetime | None = None
    question: str | None = None  # 用户这一轮亲自发的第一条消息；后面的插话不算
    answer: str = ""             # 最后一条助手回答
    tools: tuple[str, ...] = ()  # 用过的工具名，去重
    calls: int = 0               # 工具调用次数，不去重
    failures: int = 0            # 其中失败的次数（tool/result 的 isError）


def _int(value: Any) -> int | None:
    return value if type(value) is int else None


def _time(value: Any) -> datetime:
    """帧上的时间（毫秒）；没有时用现在。"""
    return datetime.fromtimestamp(value / 1000, UTC) if type(value) is int else datetime.now(UTC)


def _question(source: dict, content: Any) -> str | None:
    """这一轮问的是什么：用户亲自发的原话；定时任务、后台任务完成这类自动发起的记成「定时任务：提示词」，运行记录里
    不留空。宿主也用 user/message 注入运行时上下文等，这些不算提问（None）。"""
    kind = source.get("kind")
    if kind == "user":
        return user_parts(content)[0]
    if kind in TRIGGER_TITLES:
        return f"{TRIGGER_TITLES[kind]}：{trigger_text(source, content)}"
    return None


def status_of(reason: str | None) -> str:
    return STATUSES.get(reason or "", FAILED)


class RunSummaries:
    def __init__(self, sessionmaker: async_sessionmaker, owner_of: OwnerLookup) -> None:
        self._sessionmaker = sessionmaker
        self._owner_of = owner_of
        self._contributors: dict[str, Contributor] = {}
        self._turns: dict[str, _Turn] = {}
        self._tasks: set[asyncio.Task] = set()
        self._waiting: dict[str, _Waiting] = {}
        # 写进库的「在等什么」；没有这个键是不知道（进程刚起，库里可能还记着重启前的等待）
        self._written: dict[str, str | None] = {}
        self._wait_locks: dict[str, asyncio.Lock] = {}

    def contribute(self, name: str, contributor: Contributor) -> None:
        """登记一个模块在回合结束时要做的事与给的事实，事实写进 facts[name]；给 None 就不写。装配时调用。
        各模块互不影响：一个出错只记日志。"""
        self._contributors = {**self._contributors, name: contributor}

    def current_turn(self, conversation_id: str) -> int | None:
        """这个会话正在跑第几轮；没看到这一轮开始（进程刚重启、多副本）时为 None。"""
        return self._turns.get(conversation_id, _Turn()).turn

    def __call__(self, conversation_id: str, workspace_id: str, kind: str, data: Any) -> None:
        if kind != "session/event" or not isinstance(data, dict):
            return
        payload = data.get("data") if isinstance(data.get("data"), dict) else {}
        event = data.get("type")
        current = self._turns.get(conversation_id, _Turn())
        if event == "turn/start":
            turn = _int(payload.get("turn"))
            # 提问一般在开始帧之后到；上一轮结束后、这一轮开始前就到了的（排队的消息）也算这一轮的
            question = current.question if current.turn is None else None
            started = _time(data.get("time"))
            self._put(conversation_id, _Turn(turn=turn, started=started, question=question))
            if turn is not None:
                self._spawn(self._started(workspace_id, conversation_id, turn, question or "", started))
        elif event == "user/message" and current.question is None:
            source = payload.get("source") if isinstance(payload.get("source"), dict) else {}
            question = _question(source, payload.get("content"))
            if question is not None:
                self._put(conversation_id, replace(current, question=question))
                if current.turn is not None:  # 进行中的那一行也看得到在问什么
                    self._spawn(self._asked(workspace_id, conversation_id, current.turn, question,
                                            current.started or _time(data.get("time"))))
        elif event == "assistant/message":
            text = assistant_text(payload)
            if text:
                self._put(conversation_id, replace(current, answer=text))
        elif event == "tool/call":
            name = payload.get("name")
            named = isinstance(name, str) and bool(name) and name not in current.tools
            self._put(conversation_id, replace(current, calls=current.calls + 1,
                                               tools=(*current.tools, name) if named else current.tools))
        elif event == "tool/result":
            message = payload.get("message") if isinstance(payload.get("message"), dict) else {}
            if message.get("isError") is True:
                self._put(conversation_id, replace(current, failures=current.failures + 1))
        elif event == "turn/end":
            self._turns = {k: v for k, v in self._turns.items() if k != conversation_id}
            turn = _int(payload.get("turn")) or current.turn
            if turn is None:
                return
            reason = payload.get("reason") if isinstance(payload.get("reason"), dict) else {}
            kind = reason.get("kind") if isinstance(reason.get("kind"), str) else None
            ended = TurnEnded(workspace_id=workspace_id, conversation_id=conversation_id, turn=turn,
                              question=current.question or "", answer=current.answer, status=status_of(kind),
                              started_at=current.started, tool_calls=current.calls, tool_failures=current.failures)
            self._spawn(self._ended(ended, kind, current.tools, _time(data.get("time"))))

    def projected(self, conversation_id: str, workspace_id: str, ui: Any) -> None:
        """投影出的界面事件：这一轮停下来在等人（审批、提问）记在这一轮上，侧栏据此标「等你」（2026-12-11 起）。
        run.waiting 开始等；同一项答了或失败（item.completed、item.failed）、转入稍后再答（item.updated 的 continued）、
        这一轮开始或结束（run.*）都不再等。判断全看投影（同一份官方日志），不另定规则。
        只在等的东西变了时写库，同一段对话的写按先后排队（审批发起后马上自动批准，两次写不能颠倒）。进程刚起不知道库里
        记着什么，头一个相关事件照样写一次。"""
        current, relevant = _next_waiting(self._waiting.get(conversation_id, _Waiting()), ui)
        if not relevant:
            return
        self._waiting = {**self._waiting, conversation_id: current}
        reason = next(iter(current.items.values()), None) or None
        if conversation_id in self._written and self._written[conversation_id] == reason:
            return
        self._written = {**self._written, conversation_id: reason}
        self._spawn(self._wait(workspace_id, conversation_id, current.turn, reason))

    async def _wait(self, workspace_id: str, conversation_id: str, turn: int | None, reason: str | None) -> None:
        lock = self._wait_locks.setdefault(conversation_id, asyncio.Lock())
        async with lock:
            try:
                if reason is None:
                    async with self._sessionmaker() as session, session.begin():
                        await set_workspace(session, workspace_id)
                        await session.execute(update(RunSummary).where(RunSummary.conversation_id == conversation_id,
                                                                       RunSummary.waiting.is_not(None))
                                              .values(waiting=None))
                    return
                user_id = await self._owner_of(conversation_id)
                if turn is None or user_id is None:
                    return
                # 开始那一行也在后台写，这次可能先落库：没有就连行一起插（同 _asked）
                statement = insert(RunSummary).values(
                    conversation_id=conversation_id, turn=turn, workspace_id=workspace_id, user_id=user_id,
                    question="", status=RUNNING, started_at=datetime.now(UTC), tools=[], facts={}, waiting=reason)
                async with self._sessionmaker() as session, session.begin():
                    await set_workspace(session, workspace_id)
                    await session.execute(statement.on_conflict_do_update(
                        index_elements=["conversation_id", "turn"], set_={"waiting": reason}))
            except Exception:
                log.exception("recording what %s is waiting for failed", conversation_id)

    def _put(self, conversation_id: str, turn: _Turn) -> None:
        self._turns = {**self._turns, conversation_id: turn}

    def _spawn(self, work) -> None:
        task = asyncio.create_task(work)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def _started(self, workspace_id: str, conversation_id: str, turn: int, question: str,
                       at: datetime) -> None:
        try:
            user_id = await self._owner_of(conversation_id)
            if user_id is None:
                return
            async with self._sessionmaker() as session, session.begin():
                await set_workspace(session, workspace_id)
                await session.execute(insert(RunSummary).values(
                    conversation_id=conversation_id, turn=turn, workspace_id=workspace_id, user_id=user_id,
                    question=question[:MAX_QUESTION], status=RUNNING, started_at=at, tools=[], facts={},
                ).on_conflict_do_nothing(index_elements=["conversation_id", "turn"]))
        except Exception:
            log.exception("recording the start of %s turn %s failed", conversation_id, turn)

    async def _asked(self, workspace_id: str, conversation_id: str, turn: int, question: str,
                     started: datetime) -> None:
        """提问补写到进行中的那一行。开始那一行也在后台写，负载高时这次可能先落库：没有那一行就连行一起插，
        有就只在还没写提问时补上（结束时照样会写）。"""
        try:
            user_id = await self._owner_of(conversation_id)
            if user_id is None:
                return
            statement = insert(RunSummary).values(
                conversation_id=conversation_id, turn=turn, workspace_id=workspace_id, user_id=user_id,
                question=question[:MAX_QUESTION], status=RUNNING, started_at=started, tools=[], facts={})
            async with self._sessionmaker() as session, session.begin():
                await set_workspace(session, workspace_id)
                await session.execute(statement.on_conflict_do_update(
                    index_elements=["conversation_id", "turn"], set_={"question": statement.excluded.question},
                    where=RunSummary.question == ""))
        except Exception:
            log.exception("recording the question of %s turn %s failed", conversation_id, turn)

    async def _ended(self, ended: TurnEnded, reason: str | None, tools: tuple[str, ...], at: datetime) -> None:
        try:
            user_id = await self._owner_of(ended.conversation_id)
            facts = await self._facts(replace(ended, user_id=user_id))
            if user_id is None:
                return
            row = {"conversation_id": ended.conversation_id, "turn": ended.turn, "workspace_id": ended.workspace_id,
                   "user_id": user_id, "question": ended.question[:MAX_QUESTION], "status": ended.status,
                   "end_reason": (reason or "")[:32] or None, "started_at": at, "ended_at": at,
                   "tools": list(tools), "facts": facts, "answer": searchable(ended.answer)}
            statement = insert(RunSummary).values(**row)
            async with self._sessionmaker() as session, session.begin():
                await set_workspace(session, ended.workspace_id)
                await session.execute(statement.on_conflict_do_update(
                    index_elements=["conversation_id", "turn"],
                    set_={"status": statement.excluded.status, "end_reason": statement.excluded.end_reason,
                          "ended_at": statement.excluded.ended_at, "waiting": None,
                          # 重启后才收到结束帧时进程里没记下提问、工具：留着开始时（或上次）写的
                          "question": func.coalesce(func.nullif(statement.excluded.question, ""),
                                                    RunSummary.question),
                          "answer": func.coalesce(func.nullif(statement.excluded.answer, ""), RunSummary.answer),
                          "tools": statement.excluded.tools if tools else RunSummary.tools,
                          "facts": RunSummary.facts.op("||")(statement.excluded.facts)}))
        except Exception:
            log.exception("recording the end of %s turn %s failed", ended.conversation_id, ended.turn)

    async def _facts(self, ended: TurnEnded) -> dict[str, Any]:
        facts: dict[str, Any] = {}
        for name, contributor in self._contributors.items():
            try:
                value = await contributor(ended)
            except Exception:
                log.exception("%s facts for %s turn %s failed", name, ended.conversation_id, ended.turn)
                continue
            if value is not None:
                facts[name] = dict(value)
        return facts

    async def drain(self) -> None:
        while self._tasks:
            await asyncio.gather(*list(self._tasks), return_exceptions=True)


# 运行记录的筛选信号：检索了知识库却没引用（答完的才算）；被点了踩；没答上来（回合结束后模型判断知识库没答上或
# 只答了一部分，见 knowledge.answer_check；智能体答不上来时常常还引用沾边的背景，靠「没引用」筛不出来）
UNCITED, DISLIKED, UNANSWERED = "uncited", "disliked", "unanswered"
SIGNALS = (UNCITED, DISLIKED, UNANSWERED)
NOT_ANSWERED = ("partial", "unanswered")  # knowledge.answer_check 的 verdict 里算「没答上来」的
# 别的模块在自己的事实里写 unanswered: true 也算没答上来（例如问数这一轮的查询全报错）
UNANSWERED_FACT = "$.* ? (@.unanswered == true)"


@dataclass(frozen=True)
class SummaryRow:
    summary: RunSummary
    title: str
    rating: str | None  # like | dislike，没评价为空


class SummaryQuery:
    """按时间倒序翻每轮汇总（运行记录的列表）：可按提问人、状态、信号、用过的工具、检索到的知识库筛（问答大盘下钻）。
    sessionmaker 要声明好工作空间。"""

    def __init__(self, sessionmaker: async_sessionmaker) -> None:
        self._sessionmaker = sessionmaker

    async def page(self, workspace_id: str, *, since: datetime, until: datetime, before: datetime | None = None,
                   user_id: str | None = None, status: str | None = None, signal: str | None = None,
                   tool: str | None = None, base: str | None = None, fact: tuple[str, str, str] | None = None,
                   limit: int = 50) -> tuple[SummaryRow, ...]:
        """fact：(模块, 键, 值)，只要模块记的事实 facts[模块][键] 里有这个值的轮（例如问数记的用了哪几个数据源）。"""
        feedback = and_(AnswerFeedback.conversation_id == RunSummary.conversation_id,
                        AnswerFeedback.run_id == func.concat("run-", RunSummary.turn))
        statement = (select(RunSummary, Conversation.title, AnswerFeedback.rating)
                     .join(Conversation, Conversation.id == RunSummary.conversation_id)
                     .outerjoin(AnswerFeedback, feedback)
                     .where(RunSummary.workspace_id == workspace_id, RunSummary.started_at >= since,
                            RunSummary.started_at < until))
        if before is not None:
            statement = statement.where(RunSummary.started_at < before)
        if user_id is not None:
            statement = statement.where(RunSummary.user_id == user_id)
        if status is not None:
            statement = statement.where(RunSummary.status == status)
        if tool is not None:
            statement = statement.where(RunSummary.tools.contains([tool]))
        if base is not None:
            statement = statement.where(RunSummary.facts["knowledge"]["bases"].contains([base]))
        if fact is not None:
            module, key, value = fact
            statement = statement.where(RunSummary.facts[module][key].contains([value]))
        if signal == UNCITED:
            knowledge = RunSummary.facts["knowledge"]
            statement = statement.where(RunSummary.status == "completed",
                                        knowledge["searches"].as_integer() > 0, knowledge["cited"].as_integer() == 0)
        elif signal == DISLIKED:
            statement = statement.where(AnswerFeedback.rating == "dislike")
        elif signal == UNANSWERED:
            statement = statement.where(or_(RunSummary.facts["knowledge"]["verdict"].as_string().in_(NOT_ANSWERED),
                                            func.jsonb_path_exists(RunSummary.facts, cast(literal(UNANSWERED_FACT), JSONPATH))))
        statement = statement.order_by(RunSummary.started_at.desc(), RunSummary.conversation_id).limit(limit)
        async with self._sessionmaker() as session:
            rows = (await session.execute(statement)).all()
        return tuple(SummaryRow(summary=summary, title=title or "", rating=rating) for summary, title, rating in rows)
