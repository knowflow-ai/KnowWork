"""对话的置顶、归档：本人整理列表用，左栏照官方（@deepseek-ai/dsh-workspace 0.2.3-alpha.4 的 pinSession、archiveSession）。

官方把置顶、归档存成整台宿主一份清单，多人共用的宿主上不对；这里按人存在对话上（pinned_at、archived_at），各端一致。
规则照官方：
- 归档时取消置顶，已归档的不能置顶（两者互斥）；置顶最近的在前；已经是那个状态的不动（时间留最初的）；
- 还有工作在跑的不归档，ConversationActive 列出来（宿主问官方各家，见 kernel 的 activity）；说了停就不再问，先记归档再请
  宿主停，停失败只记日志、归档不撤回；
- 都不算「最近有动静」，不碰 updated_at。
"""

import logging
from datetime import UTC, datetime

import httpx
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import async_sessionmaker

from ..kernel.contract import AgentKernel, KernelError, SessionActivity
from .models import Conversation

log = logging.getLogger(__name__)

# 置顶区一次全列（不分页）的上限：置顶是手动点的，正常几条到几十条
MAX_PINNED = 200


class ConversationArchived(Exception):
    """置顶一段已归档的对话：同官方，归档与置顶互斥。"""


class ConversationActive(Exception):
    """归档一段还有工作在跑的对话、又没说要停：同官方 WorkspaceActiveSessionError，activity 列出在跑的工作。"""

    def __init__(self, conversation_id: str, activity: tuple[SessionActivity, ...]) -> None:
        super().__init__(conversation_id)
        self.activity = activity


async def set_pinned(sessionmaker: async_sessionmaker, conversation: Conversation, pinned: bool) -> Conversation:
    """置顶或取消置顶，交回改后的对话。已归档的不能置顶（同时有人归档的，这一笔落空，也报已归档）。"""
    if not pinned:
        if conversation.pinned_at is None:
            return conversation
        return await _write(sessionmaker, conversation, pinned_at=None) or conversation
    if conversation.archived_at is not None:
        raise ConversationArchived(conversation.id)
    if conversation.pinned_at is not None:
        return conversation
    written = await _write(sessionmaker, conversation, Conversation.archived_at.is_(None), pinned_at=datetime.now(UTC))
    if written is None:
        raise ConversationArchived(conversation.id)
    return written


async def set_archived(sessionmaker: async_sessionmaker, kernel: AgentKernel | None, conversation: Conversation,
                       archived: bool, *, stop: bool = False) -> Conversation:
    """归档（同时取消置顶）或取消归档，交回改后的对话。kernel 为 None 是宿主上没有这段会话（在设备上执行的对话）：不问不停，
    直接记。问宿主出错照抛（调用方按宿主不可用报），这时什么都没写。"""
    if archived == (conversation.archived_at is not None):
        return conversation
    if not archived:
        return await _write(sessionmaker, conversation, archived_at=None) or conversation
    if kernel is not None and not stop:
        activity = await kernel.activity(conversation.id)
        if activity:
            raise ConversationActive(conversation.id, activity)
    written = await _write(sessionmaker, conversation, archived_at=datetime.now(UTC), pinned_at=None) or conversation
    if kernel is not None and stop:
        try:
            await kernel.stop_activity(conversation.id)
        except (KernelError, httpx.HTTPError, OSError) as error:
            log.warning("stopping the work of archived conversation %s failed: %s", conversation.id,
                        error.code if isinstance(error, KernelError) else type(error).__name__)
    return written


async def list_pinned(sessionmaker: async_sessionmaker, *, workspace_id: str, user_id: str) -> tuple[Conversation, ...]:
    """本人置顶的对话，最近置顶的在前，不分页（左栏置顶区不论多久没动都列出来）。后台会话不列。"""
    query = (select(Conversation)
             .where(Conversation.workspace_id == workspace_id, Conversation.user_id == user_id,
                    Conversation.background.is_(False), Conversation.pinned_at.is_not(None))
             .order_by(Conversation.pinned_at.desc(), Conversation.id.desc()).limit(MAX_PINNED))
    async with sessionmaker() as session:
        return tuple((await session.execute(query)).scalars().all())


async def _write(sessionmaker: async_sessionmaker, conversation: Conversation, *conditions, **values) -> Conversation | None:
    """改这段对话的整理状态，交回改后的对话；条件不满足（一行都没改到）交回 None。"""
    statement = (update(Conversation).where(Conversation.id == conversation.id, *conditions).values(**values)
                 .returning(Conversation))
    async with sessionmaker() as session:
        written = (await session.execute(statement)).scalar_one_or_none()
        await session.commit()
    return written
