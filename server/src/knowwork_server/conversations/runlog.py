"""运行日志的只读访问：按会话取宿主原始帧（run_event.data），给运行调试视图用；界面回放走 replay.EventFeed。

落库是批量异步的，正在跑的回合可能还差最后几帧没写进来，调试视图按「库里已有的」展示。
"""

from dataclasses import dataclass
from datetime import datetime
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import async_sessionmaker

from ..models.usage import REQUEST_HEADER, model_from_header
from .events_v1 import ProjectionState, project
from .models import RunEvent

PAGE_SIZE = 500
MAX_EVENTS = 20_000
REPLAY_BATCH = 200
ASSISTANT_MESSAGE = "assistant/message"


@dataclass(frozen=True)
class RawEvent:
    seq: int
    kind: str
    data: Any
    at: datetime | None


@dataclass(frozen=True)
class RunLogPage:
    events: tuple[RawEvent, ...]
    truncated: bool  # 超过 MAX_EVENTS 帧，只取了前面这些


def _turn(data: Any) -> int | None:
    inner = data.get("data") if isinstance(data, dict) else None
    value = inner.get("turn") if isinstance(inner, dict) else None
    return value if type(value) is int else None


class RunLog:
    def __init__(self, sessionmaker: async_sessionmaker, *, page_size: int = PAGE_SIZE,
                 max_events: int = MAX_EVENTS) -> None:
        self._sessionmaker = sessionmaker
        self._page_size = page_size
        self._max_events = max_events

    async def read(self, conversation_id: str) -> RunLogPage:
        return await self._read(conversation_id, after=-1, upto=None)

    async def turn_events(self, conversation_id: str, turn: int) -> RunLogPage:
        """某一轮从 turn/start 到 turn/end 的帧（含两端），回合结束后的投影用；库里没有这一轮就是空的。

        宿主重启后轮号会重来，同一个轮号取最后一次开始的那一轮。按 JSON 字段筛选、没有专门索引，
        但只在这一个会话的行里找。
        """
        def mark(kind: str):
            return (RunEvent.conversation_id == conversation_id, RunEvent.kind == "session/event",
                    RunEvent.data["type"].astext == kind, RunEvent.data[("data", "turn")].astext == str(turn))

        async with self._sessionmaker() as session:
            start = await session.scalar(select(func.max(RunEvent.seq)).where(*mark("turn/start")))
            end = None if start is None else await session.scalar(
                select(func.min(RunEvent.seq)).where(*mark("turn/end"), RunEvent.seq > start))
        if start is None:
            return RunLogPage(events=(), truncated=False)
        return await self._read(conversation_id, after=start - 1, upto=end)

    async def _read(self, conversation_id: str, *, after: int, upto: int | None) -> RunLogPage:
        events: list[RawEvent] = []
        while len(events) < self._max_events:
            statement = (select(RunEvent.seq, RunEvent.kind, RunEvent.data, RunEvent.created_at)
                         .where(RunEvent.conversation_id == conversation_id, RunEvent.seq > after)
                         .order_by(RunEvent.seq).limit(self._page_size))
            if upto is not None:
                statement = statement.where(RunEvent.seq <= upto)
            async with self._sessionmaker() as session:
                rows = (await session.execute(statement)).all()
            events.extend(RawEvent(seq=row.seq, kind=row.kind, data=row.data, at=row.created_at) for row in rows)
            if len(rows) < self._page_size:
                return RunLogPage(events=tuple(events), truncated=False)
            after = rows[-1].seq
        return RunLogPage(events=tuple(events[:self._max_events]), truncated=True)


async def last_requested_model(sessionmaker: async_sessionmaker, conversation_id: str) -> str | None:
    """这段对话最近一次记下的请求模型（DSH 只在第一次请求与换模型时记 request/header）；没记过为 None。
    业务服务重启后内存里不知道各段对话在用哪个模型，事件泵（显示思考）与用量记录从这里补。"""
    async with sessionmaker() as session:
        data = await session.scalar(
            select(RunEvent.data).where(RunEvent.conversation_id == conversation_id,
                                        RunEvent.kind == "session/event",
                                        RunEvent.data["type"].astext == REQUEST_HEADER)
            .order_by(RunEvent.seq.desc()).limit(1))
    return model_from_header(REQUEST_HEADER, data.get("data")) if isinstance(data, dict) else None


async def replayed_projection(sessionmaker: async_sessionmaker, conversation_id: str) -> ProjectionState:
    """用库里存着的事件把投影状态算回来（哪些提问还开着、排队的消息、第几轮……），同官方会话投影：状态随时能从日志重算。
    业务服务重启后内存里没有这份状态，从空的算起的话，之后到的「提问已中止」对不上题，卡片一直像还能答。
    模型的回答（assistant/message）最占地方又不改变状态，不读。"""
    state = ProjectionState()
    rows = (select(RunEvent.kind, RunEvent.data, RunEvent.seq)
            .where(RunEvent.conversation_id == conversation_id,
                   func.coalesce(RunEvent.data["type"].astext, "") != ASSISTANT_MESSAGE)
            .order_by(RunEvent.seq).execution_options(yield_per=REPLAY_BATCH))
    async with sessionmaker() as session:
        async for kind, data, seq in await session.stream(rows):
            time = data.get("time") if isinstance(data, dict) else None
            state, _ = project(state, kind, data, seq=seq, time=time if isinstance(time, int) else 0)
    return state
