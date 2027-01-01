"""宿主会话日志：以续接方式打开宿主会话，日志没了时用库里那份写回。

宿主的会话日志放在它所在机器的盘上。K8s 上宿主换了机器、单机丢了数据卷，日志就没了，跑过回合的对话续接不上。库里存着同一份：
宿主事件流推来的就是官方日志里的原样事件，事件泵按（来源 host、官方序号）一行一条存进 run_event（pump.py）。所以：

- 宿主开会话时报回官方会话头（日志第一行），这里存在 conversation.host_header（remember）；
- 续接打不开、对话跑过回合时，库里根会话的事件全是 host 来源、序号从 0 连续、会话头也在，就还原成官方事件
  （events_v1.restore_host_record 的反操作，见 host_event_of）流式推给宿主写回，再续接一次；宿主经官方持久化服务写，
  先整份校验，不合格整份拒绝；
- 不满足的照旧打不开、报错，不悄悄新开（新开会丢掉前面的上下文）。11-23 以前存的对话来源是宿主每次启动的编号，对不上官方序号；
- 挂机那一刻还没被事件泵读走的几条会丢：就是正在跑的那一轮，官方续接时本来也会补上「中断」。
"""

import logging
from collections.abc import AsyncIterator, Awaitable, Callable
from typing import Any

from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import async_sessionmaker

from ..kernel.contract import ROOT_SOURCE, AgentKernel, KernelError, OpenedSession, SessionLogExists, SessionSpec
from .events_v1 import CONTENT_BLOCKED_EVENT, HOST_FACTS, HOST_RECORD_PREFIX
from .models import Conversation, RunEvent

log = logging.getLogger(__name__)

# 宿主插件写进日志的、存库时只去掉了前缀的会话事件类型（restore_host_record 去前缀、不改类型的那些）。宿主新加这种记录要加进来，
# 漏了也不会写坏：还原出的事件类型官方不认识，宿主整份拒绝，照旧打不开
PREFIXED_SESSION_EVENTS = frozenset({CONTENT_BLOCKED_EVENT})
# 能还原的行：会话事件与插件记录；存不下、格式不对的占位行（kernel.invalid 等）还原不了
RESTORABLE_KINDS = frozenset({"session/event", *HOST_FACTS})
# 宿主打不开会话的错误码（一轮都没跑过的会话也是这个，DSH 第一轮跑起来才写日志）
OPEN_FAILED = "session_open_failed"
INVALID_LOG = "invalid_log"


def host_event_of(kind: str, data: Any, *, seq: int, time_ms: int) -> dict[str, Any]:
    """库里的一行还原成宿主官方日志里的那个事件：restore_host_record 的反操作。插件记录（HOST_FACTS）存库时去了封装，
    时间取落库时间（官方读日志时跳过带 ignorable 的记录，时间不影响续接）。"""
    if kind in HOST_FACTS:
        return {"type": HOST_RECORD_PREFIX + kind, "seq": seq, "time": time_ms, "data": data, "ignorable": True}
    if kind != "session/event" or not isinstance(data, dict):
        raise ValueError(f"run_event 里根会话第 {seq} 条是 {kind}，还原不成官方事件")
    if data.get("type") in PREFIXED_SESSION_EVENTS:
        return {**data, "type": HOST_RECORD_PREFIX + data["type"], "ignorable": True}
    return data


def root_log_stats():
    """还原与离线预检共用序号和记录类型判定，调用者限定根会话。"""
    return (func.count(), func.min(RunEvent.host_cursor), func.max(RunEvent.host_cursor),
            func.count().filter(RunEvent.kind.not_in(RESTORABLE_KINDS)))


class HostSessionLog:
    def __init__(self, kernel: AgentKernel, sessionmaker: async_sessionmaker,
                 settle: Callable[[str], Awaitable[None]] | None = None) -> None:
        """settle(对话)：写回前让库里是事件泵收到的全部（停掉这段对话的泵、等写库缓冲刷完，pump.settle）。"""
        self._kernel = kernel
        self._sessionmaker = sessionmaker
        self._settle = settle

    async def has_turns(self, conversation_id: str) -> bool:
        async with self._sessionmaker() as session:
            found = await session.scalar(select(RunEvent.seq).where(
                RunEvent.conversation_id == conversation_id, RunEvent.data["type"].astext == "turn/start").limit(1))
        return found is not None

    async def remember(self, conversation: Conversation, opened: OpenedSession) -> None:
        """存宿主报回的会话头。不碰 updated_at：开会话不算对话有动静，不改「最近」的顺序。"""
        if not opened.header or conversation.host_header == opened.header:
            return
        async with self._sessionmaker() as session:
            await session.execute(update(Conversation).where(Conversation.id == conversation.id)
                                  .values(host_header=opened.header))
            await session.commit()

    async def open_resumed(self, conversation: Conversation, spec: Callable[[bool], Awaitable[SessionSpec]]) -> None:
        """以续接方式打开宿主会话。打不开时：一轮都没跑过的（宿主本来没有日志）新开；跑过回合的先试着写回日志再续接，
        写不回照旧报错。spec(resume) 给开会话的合同。"""
        try:
            opened = await self._kernel.open_session(await spec(True))
        except KernelError as error:
            if error.code != OPEN_FAILED:
                raise
            if not await self.has_turns(conversation.id):
                log.info("host has no record of %s yet (no turn has started); opening it fresh", conversation.id)
                opened = await self._kernel.open_session(await spec(False))
            elif await self.restore(conversation.id):
                opened = await self._kernel.open_session(await spec(True))
            else:
                raise
        await self.remember(conversation, opened)

    async def restore(self, conversation_id: str) -> bool:
        """把库里根会话的那份写回宿主。写回了返回 True（调用方再续接一次）；库里那份不全、没有会话头、宿主上已有日志
        （那就是别的原因打不开）、宿主说不合格，返回 False。"""
        if self._settle is not None:
            await self._settle(conversation_id)
        header = await self._restorable(conversation_id)
        if header is None:
            return False
        try:
            written = await self._kernel.restore_log(conversation_id, header, self._events(conversation_id))
        except SessionLogExists:
            log.warning("host already has a session log for %s; it failed to open for another reason", conversation_id)
            return False
        except KernelError as error:
            if error.code != INVALID_LOG:
                raise
            log.warning("host refused the session log of %s rebuilt from the database: %s", conversation_id, error)
            return False
        log.info("restored the host session log of %s from the database: %d events", conversation_id, written)
        return True

    async def _restorable(self, conversation_id: str) -> dict[str, Any] | None:
        """会话头在、根会话的行序号从 0 连续（唯一约束保证不重复，条数等于最大序号加一）、全都能还原，才写回。"""
        async with self._sessionmaker() as session:
            header = await session.scalar(select(Conversation.host_header).where(Conversation.id == conversation_id))
            count, low, high, odd = (await session.execute(
                select(*root_log_stats())
                .where(RunEvent.conversation_id == conversation_id, RunEvent.host_epoch == ROOT_SOURCE))).one()
        if not header or count == 0 or low != 0 or high != count - 1 or odd:
            log.warning("cannot restore the host session log of %s: header=%s rows=%s seq=%s..%s unrestorable=%s",
                        conversation_id, bool(header), count, low, high, odd)
            return None
        return header

    async def _events(self, conversation_id: str) -> AsyncIterator[dict[str, Any]]:
        """按官方序号从库里流式读出、还原，边读边发（长对话不整份进内存）。"""
        async with self._sessionmaker() as session:
            rows = await session.stream(
                select(RunEvent.host_cursor, RunEvent.kind, RunEvent.data, RunEvent.created_at)
                .where(RunEvent.conversation_id == conversation_id, RunEvent.host_epoch == ROOT_SOURCE)
                .order_by(RunEvent.host_cursor).execution_options(yield_per=200))
            async for cursor, kind, data, created in rows:
                yield host_event_of(kind, data, seq=cursor, time_ms=int(created.timestamp() * 1000))
