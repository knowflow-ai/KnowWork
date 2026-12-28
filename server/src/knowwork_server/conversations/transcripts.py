"""对话过程的只读摘录：给扩展回看一段对话是怎么做下来的（ApiContext.transcripts、WorkerContext.transcripts）。

例如复盘：要看用户怎么说的、助手调了哪些工具、成没成、用了哪个技能。界面回放的事件太碎，运行日志的原始帧又太大、
还可能带着凭据，所以这里从原始帧（run_event）里只挑五种：用户亲自发的话、助手回答、工具调用、工具结果、技能加载，
按条截断、遮掉像凭据的片段（规则同审计），按先后给出。只给会话的主人。怎么排版、要多少条由扩展自己定。

落库是批量异步的：正在跑的一轮可能还差最后几帧，按「库里已有的」给。
"""

import json
from collections.abc import Mapping
from dataclasses import dataclass, replace
from typing import Any, Literal

from sqlalchemy import and_, case, func, or_, select
from sqlalchemy.ext.asyncio import async_sessionmaker
from sqlalchemy.orm import aliased

from ..access.rls import set_workspace
from ..audit.events import REDACTED, redact_secrets, secret_key
from .events_v1 import assistant_text, user_parts
from .models import Conversation, RunEvent

Role = Literal["user", "assistant", "tool_call", "tool_result", "skill"]
SESSION_TYPES = ("user/message", "assistant/message", "tool/call", "tool/result")
TURN_START, TURN_END = "turn/start", "turn/end"
SKILL_LOADED = "skill/loaded"
CUT = "…（截断）"
MAX_FRAMES = 2000
TEXT_LIMIT = 2000    # 用户的话、助手回答
ARGS_LIMIT = 500     # 工具参数
RESULT_LIMIT = 600   # 工具结果


@dataclass(frozen=True)
class TranscriptEntry:
    """摘录里的一条。text：用户的话、助手回答、工具参数（JSON）、工具结果，或技能的加载方式；name：工具名或技能名；
    failed：工具结果是不是失败。seq 是运行日志里的序号，turn 是第几轮（帧上没有时为 None）。"""

    seq: int
    role: Role
    text: str = ""
    name: str = ""
    failed: bool = False
    turn: int | None = None


@dataclass(frozen=True)
class Said:
    """said 的一段。next_turn：帧数到了上限、后面还有时，从第几轮接着读；读完了是 None。"""

    entries: tuple[TranscriptEntry, ...]
    next_turn: int | None = None


class TranscriptNotFound(Exception):
    """没有这段对话，或它不归这个人（一律当作没有，不说是哪种）。"""


def _clip(text: str, limit: int) -> str:
    text = redact_secrets(text.strip())
    return text if len(text) <= limit else text[:limit] + CUT


def _without_secrets(value: Any) -> Any:
    """工具参数里键名像凭据的值换掉，一层层往下找。"""
    if isinstance(value, Mapping):
        return {str(k): REDACTED if secret_key(str(k)) else _without_secrets(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_without_secrets(item) for item in value]
    return value


def _arguments(value: Any) -> str:
    if isinstance(value, str):
        return value
    return json.dumps(_without_secrets(value), ensure_ascii=False, default=str)


def _joined(content: Any) -> str:
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ""
    return "".join(b["text"] for b in content
                   if isinstance(b, dict) and b.get("type") == "text" and isinstance(b.get("text"), str))


def _int(value: Any) -> int | None:
    return value if type(value) is int else None


class Transcripts:
    def __init__(self, sessionmaker: async_sessionmaker, *, max_frames: int = MAX_FRAMES, text_limit: int = TEXT_LIMIT,
                 args_limit: int = ARGS_LIMIT, result_limit: int = RESULT_LIMIT) -> None:
        self._sessionmaker = sessionmaker
        self._max_frames = max_frames
        self._text_limit = text_limit
        self._args_limit = args_limit
        self._result_limit = result_limit

    async def read(self, workspace_id: str, conversation_id: str, user_id: str) -> tuple[TranscriptEntry, ...]:
        """这段对话的摘录，按先后；帧多时只取最近的 max_frames 帧。不归 user_id 的抛 TranscriptNotFound。"""
        relevant = or_(RunEvent.kind == SKILL_LOADED,
                       (RunEvent.kind == "session/event") & RunEvent.data["type"].astext.in_(SESSION_TYPES))
        return self._entries(reversed(await self._rows(workspace_id, conversation_id, user_id, relevant,
                                                       RunEvent.seq.desc())))

    async def said(self, workspace_id: str, conversation_id: str, user_id: str, from_turn: int) -> Said:
        """从第 from_turn 轮起用户的话与回答，按先后；帧多时取最前面的 max_frames 帧，没取完的由 next_turn 说从哪接。归属同 read。"""
        kind, turn = RunEvent.data["type"].astext, RunEvent.data["data"]["turn"].as_integer()
        event = RunEvent.kind == "session/event"
        marks = aliased(RunEvent)
        mark_kind = marks.data["type"].astext
        start = (select(func.min(RunEvent.seq)).where(RunEvent.conversation_id == conversation_id, event,
                                                      kind == TURN_START, turn >= from_turn).scalar_subquery())
        # 用户的话可能记在这一轮开始之前：从上一轮结束之后取起；上一轮没记到结束（崩溃）就从这一轮开始取
        before = (select(case((mark_kind == TURN_END, marks.seq), else_=start - 1))
                  .where(marks.conversation_id == conversation_id, marks.kind == "session/event",
                         mark_kind.in_((TURN_START, TURN_END)), marks.seq < start)
                  .order_by(marks.seq.desc()).limit(1).scalar_subquery())
        relevant = and_(event, start.is_not(None), RunEvent.seq > func.coalesce(before, 0),
                        or_(kind.in_((TURN_START, TURN_END, "assistant/message")),
                            and_(kind == "user/message", RunEvent.data["data"]["source"]["kind"].astext == "user")))
        rows = await self._rows(workspace_id, conversation_id, user_id, relevant, RunEvent.seq)
        entries = self._numbered(rows)
        if len(rows) < self._max_frames or not entries:
            return Said(entries)
        last = entries[-1].turn or from_turn
        if last > (entries[0].turn or from_turn):  # 最后一轮可能没取全，整轮留到下一次
            return Said(tuple(e for e in entries if e.turn != last), last)
        return Said(entries, last + 1)

    def _numbered(self, rows) -> tuple[TranscriptEntry, ...]:
        """用户的话在日志里不带轮次：归进行中的那一轮；记在两轮之间的归后一轮。"""
        numbered: list[TranscriptEntry] = []
        waiting: list[TranscriptEntry] = []
        current: int | None = None
        for row in rows:
            event = row.data.get("type")
            if event == TURN_START:
                current = _int((row.data.get("data") or {}).get("turn"))
                numbered.extend(replace(entry, turn=current) for entry in waiting)
                waiting = []
            elif event == TURN_END:
                current = None
            else:
                entry = self._entry(row.seq, row.kind, row.data, {})
                if entry is None:
                    continue
                if entry.turn is None and current is None:
                    waiting.append(entry)
                else:
                    numbered.append(replace(entry, turn=entry.turn or current))
        return tuple(numbered)

    async def _rows(self, workspace_id: str, conversation_id: str, user_id: str, relevant, order):
        async with self._sessionmaker() as session, session.begin():
            await set_workspace(session, workspace_id)
            owner = await session.scalar(select(Conversation.user_id).where(
                Conversation.id == conversation_id, Conversation.workspace_id == workspace_id))
            if owner is None or owner != user_id:
                raise TranscriptNotFound()
            return (await session.execute(
                select(RunEvent.seq, RunEvent.kind, RunEvent.data)
                .where(RunEvent.conversation_id == conversation_id, relevant)
                .order_by(order).limit(self._max_frames))).all()

    def _entries(self, rows) -> tuple[TranscriptEntry, ...]:
        entries: list[TranscriptEntry] = []
        tool_names: dict[str, str] = {}  # 调用编号 → 工具名：结果帧上没有工具名
        for row in rows:
            entry = self._entry(row.seq, row.kind, row.data, tool_names)
            if entry is not None:
                entries.append(entry)
        return tuple(entries)

    def _entry(self, seq: int, kind: str, data: Any, tool_names: dict[str, str]) -> TranscriptEntry | None:
        if not isinstance(data, Mapping):
            return None
        if kind == SKILL_LOADED:
            name = str(data.get("skill") or "")
            return TranscriptEntry(seq=seq, role="skill", name=name, text=str(data.get("mode") or "")) if name else None
        event, payload = data.get("type"), data.get("data")
        if not isinstance(payload, Mapping):
            return None
        turn = _int(payload.get("turn"))
        if event == "user/message":
            source = payload.get("source") if isinstance(payload.get("source"), Mapping) else {}
            if source.get("kind") != "user":  # 宿主注入的运行时上下文、定时任务的提示词不算用户的话
                return None
            content = payload.get("content")
            text = content if isinstance(content, str) else user_parts(content)[0]
            return TranscriptEntry(seq=seq, role="user", text=_clip(text, self._text_limit), turn=turn) \
                if text.strip() else None
        if event == "assistant/message":
            text = assistant_text(payload)
            return TranscriptEntry(seq=seq, role="assistant", text=_clip(text, self._text_limit), turn=turn) \
                if text.strip() else None
        if event == "tool/call":
            name, call_id = str(payload.get("name") or ""), payload.get("callId")
            if isinstance(call_id, str):
                tool_names[call_id] = name
            return TranscriptEntry(seq=seq, role="tool_call", name=name, turn=turn,
                                   text=_clip(_arguments(payload.get("arguments")), self._args_limit))
        if event == "tool/result":
            message = payload.get("message") if isinstance(payload.get("message"), Mapping) else {}
            source = message.get("source") if isinstance(message.get("source"), Mapping) else {}
            call_id = message.get("toolCallId") or source.get("callId")
            return TranscriptEntry(seq=seq, role="tool_result", turn=turn,
                                   name=tool_names.get(call_id, "") if isinstance(call_id, str) else "",
                                   failed=message.get("isError") is True,
                                   text=_clip(_joined(message.get("content")), self._result_limit))
        return None
