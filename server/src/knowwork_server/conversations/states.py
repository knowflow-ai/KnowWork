"""侧栏会话状态（2026-12-11 起）：每段对话在跑、在等人、有没看过的回答、最近一轮失败了。

照官方会话状态（dsh-client-ui-session-status，0.2.3-alpha.4）的四个字段：running、pendingInteraction、
completionUnread、completionFailed。官方的已读记录存在宿主内存里、重启就丢；这里全从业务服务的库里算，网页、桌面端、
手机看到的是同一份：
- 在跑、在等什么：每段对话最近一轮的每轮汇总（run_summary 的 status 与 waiting，waiting 由 summaries.RunSummaries 记）；
- 没看过：最近结束的一轮比看到的那一轮（conversation_read.read_turn）新，或手动标了未读；
- 失败：没看过，且最近结束的一轮失败了（同官方：看过了就不再标）。
列表一页几十段对话，三条按对话编号的查询取齐，不逐段问宿主。
"""

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

from sqlalchemy import func, select
from sqlalchemy.dialects.postgresql import distinct_on, insert
from sqlalchemy.ext.asyncio import async_sessionmaker

from .models import Conversation, ConversationRead, RunSummary

RUNNING, FAILED, INPUT = "running", "failed", "input"
# 开了这么久还停在 running 的一轮当作结束帧丢了：宿主在一轮中途重启（升级、热修），这一轮的结束帧再也不会来，每轮汇总一直是
# running，侧栏会一直转圈、页面每 5 秒刷新一次列表。2026-12-14 测试部署上有两条（11-05、12-09 宿主重启那两次）。
# 一轮真跑不了这么久：模型调用有超时、审批 30 分钟就超时；只有在等人回答提问的（waiting=input）可以一直挂着，不算。
# 只影响显示，不改库：那一轮以后要是真的结束了（会话恢复时官方补上中断），照常记下
STALE_RUNNING = timedelta(hours=6)


@dataclass(frozen=True)
class ConversationState:
    running: bool = False
    waiting: str | None = None  # approval | input
    unread: bool = False
    failed: bool = False


IDLE = ConversationState()


class ConversationStates:
    def __init__(self, sessionmaker: async_sessionmaker) -> None:
        self._sessionmaker = sessionmaker

    async def of(self, ids: Sequence[str]) -> dict[str, ConversationState]:
        wanted = list(dict.fromkeys(ids))
        if not wanted:
            return {}
        columns = (RunSummary.conversation_id, RunSummary.turn, RunSummary.status, RunSummary.waiting,
                   RunSummary.started_at)
        latest = (select(*columns).where(RunSummary.conversation_id.in_(wanted))
                  .ext(distinct_on(RunSummary.conversation_id))
                  .order_by(RunSummary.conversation_id, RunSummary.turn.desc()))
        ended = latest.where(RunSummary.status != RUNNING)
        reads = select(ConversationRead).where(ConversationRead.conversation_id.in_(wanted))
        async with self._sessionmaker() as session:
            last = {row.conversation_id: row for row in (await session.execute(latest)).all()}
            done = {row.conversation_id: row for row in (await session.execute(ended)).all()}
            seen = {row.conversation_id: row for row in (await session.execute(reads)).scalars()}
        states = {}
        stale = datetime.now(UTC) - STALE_RUNNING
        for ident in wanted:
            now, finished, read = last.get(ident), done.get(ident), seen.get(ident)
            running = now is not None and now.status == RUNNING and (now.waiting == INPUT or now.started_at >= stale)
            unread = (read is not None and read.marked_unread) or (
                finished is not None and finished.turn > (read.read_turn if read is not None else 0))
            states[ident] = ConversationState(running=running, waiting=now.waiting if running else None,
                                              unread=unread, failed=unread and finished is not None
                                              and finished.status == FAILED)
        return states

    async def mark_read(self, conversation: Conversation, turn: int | None = None) -> None:
        """看到了：读到 turn（页面上看到的那一轮），不给就读到此刻最近结束的一轮；已读只往前走，顺带清掉手动的未读"""
        async with self._sessionmaker() as session, session.begin():
            if turn is None:
                turn = await session.scalar(select(func.coalesce(func.max(RunSummary.turn), 0)).where(
                    RunSummary.conversation_id == conversation.id, RunSummary.status != RUNNING))
            statement = insert(ConversationRead).values(conversation_id=conversation.id,
                                                        workspace_id=conversation.workspace_id,
                                                        read_turn=turn or 0, marked_unread=False)
            await session.execute(statement.on_conflict_do_update(
                index_elements=["conversation_id"],
                set_={"read_turn": func.greatest(ConversationRead.read_turn, statement.excluded.read_turn),
                      "marked_unread": False}))

    async def mark_unread(self, conversation: Conversation) -> None:
        """手动标未读（行菜单）：下次打开前一直算没看过"""
        async with self._sessionmaker() as session, session.begin():
            statement = insert(ConversationRead).values(conversation_id=conversation.id,
                                                        workspace_id=conversation.workspace_id, marked_unread=True)
            await session.execute(statement.on_conflict_do_update(index_elements=["conversation_id"],
                                                                  set_={"marked_unread": True}))
