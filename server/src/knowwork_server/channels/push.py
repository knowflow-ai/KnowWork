"""主动推回 IM：不是 IM 里这条消息发起的一轮，答完把结果推回这段对话所在的 IM 位置（私聊推给本人，群里推回群）。

- 定时任务到点：宿主到点前先请业务服务激活对话（conversations/activation.py），激活成功后调 after_activation：这段对话
  是从 IM 来的，就从现在起跟着它的下一轮，答完推回去。长任务目标（goal）每做一轮也来激活，不推（每轮都推会刷屏，
  过程和结果在网页的对话里看）；
- IM 里认出的人问的那一轮跟了太久（service.py 回了网页链接），接着在后台跟，答完推一条「刚才的问题答完了」；
- 推不了（渠道停了、删了、这个对话位置已经另起了新会话、平台拒绝）只记日志：回答照样记在对话里，网页上看得到。
跟着一轮的写法同收消息（follow.py）；同一段对话同时只跟一次。
"""

import asyncio
import logging
from collections.abc import AsyncIterator, Callable, Coroutine
from typing import Any, Protocol

from ..conversations.replay import Cursor, Outgoing
from ..conversations.service import ConversationNotFound
from ..db.base import in_workspace
from .follow import Follower, attached
from .models import Channel
from .render import clip
from .store import ChannelStore, Location
from .types import IncomingMessage

log = logging.getLogger(__name__)

PUSH_TIMEOUT = 60 * 60  # 不是 IM 里发起的一轮最多跟一小时
LATE_PREFIX = "刚才的问题答完了："
PUSHED_KINDS = frozenset({"schedule"})  # 激活后要推回去的宿主插件（activation.py 的 KINDS 里的）

# 渠道 id → (正连着的连接, 渠道配置)；没连着为空（supervisor.py 的 connection）
ConnectionOf = Callable[[str], tuple[Any, Channel] | None]


class Conversations(Protocol):
    """ConversationService 里推回用到的部分。"""

    async def get(self, *, conversation_id: str, workspace_id: str, user_id: str): ...

    def events(self, conversation, cursor: Cursor) -> AsyncIterator[Outgoing]: ...


def message_at(channel: Channel, location: Location) -> IncomingMessage:
    """按对话位置拼出推回去要用的那部分（平台、私聊的人或群）。会话键见 IncomingMessage.session_key。"""
    kind, _, rest = location.session_key.partition(":")
    group = kind == "group" and ":" in rest
    chat_id, external_id = rest.rsplit(":", 1) if group else ("", rest)
    return IncomingMessage(channel_id=channel.id, workspace_id=channel.workspace_id, platform=channel.platform,
                           external_id=external_id, chat_type="group" if group else "direct", chat_id=chat_id,
                           message_id="", text="")


class Pusher:
    def __init__(self, store: ChannelStore, conversations: Conversations, *, timeout: float = PUSH_TIMEOUT) -> None:
        self._store = store
        self._conversations = conversations
        self._timeout = timeout
        self._connection_of: ConnectionOf = lambda channel_id: None
        self._tasks: set[asyncio.Task] = set()
        self._following: set[str] = set()

    def bind(self, connection_of: ConnectionOf) -> None:
        """运行管理建好后接上（它要先拿到收消息的处理函数，所以晚一步）。"""
        self._connection_of = connection_of

    def after_activation(self, workspace_id: str, conversation_id: str, kind: str) -> None:
        """宿主插件激活了这段对话、马上要在里面发起一轮（activation.py 激活成功后调）。"""
        if kind in PUSHED_KINDS:
            self._spawn(conversation_id, self._next_run(workspace_id, conversation_id))

    def when_done(self, conversation, cursor: Cursor, run_id: str | None) -> None:
        """IM 里没等到的那一轮（service.py 跟太久停下了）：接着在后台跟，答完推回去。"""
        if run_id:
            self._spawn(conversation.id, self._finish(conversation, cursor, run_id))

    async def drain(self) -> None:
        """测试用：等手上的都跟完。"""
        while self._tasks:
            await asyncio.gather(*list(self._tasks), return_exceptions=True)

    def _spawn(self, conversation_id: str, work: Coroutine) -> None:
        if conversation_id in self._following:
            work.close()
            return
        self._following.add(conversation_id)
        task = asyncio.create_task(work)
        self._tasks.add(task)
        task.add_done_callback(lambda done: (self._tasks.discard(done), self._following.discard(conversation_id)))

    async def _next_run(self, workspace_id: str, conversation_id: str) -> None:
        with in_workspace(workspace_id):
            location = await self._store.location_of(workspace_id, conversation_id)
            if location is None:
                return  # 不是从 IM 来的，或对话位置已经另起了新会话
            try:
                conversation = await self._conversations.get(conversation_id=conversation_id,
                                                             workspace_id=workspace_id, user_id=location.user_id)
            except ConversationNotFound:
                return
            cursor = Cursor(await self._store.last_seq(conversation_id))
            text = await self._follow(conversation, cursor, Follower())
            if text:
                await self._push(location, text)

    async def _finish(self, conversation, cursor: Cursor, run_id: str) -> None:
        with in_workspace(conversation.workspace_id):
            location = await self._store.location_of(conversation.workspace_id, conversation.id)
            text = await self._follow(conversation, cursor, Follower(run_id=run_id))
            if location is not None and text:
                await self._push(location, f"{LATE_PREFIX}\n\n{text}")

    async def _follow(self, conversation, cursor: Cursor, follower: Follower) -> str | None:
        """跟到这一轮结束，返回要推的文字；跟太久、出错都不推（回答在网页的对话里）。"""
        try:
            async with asyncio.timeout(self._timeout):
                async for item in self._conversations.events(conversation, cursor):
                    done = follower.take(item)
                    if done is not None:
                        return attached(done, follower.cards, None)
        except TimeoutError:
            log.info("stopped following conversation %s to push back to IM: too long", conversation.id)
        except Exception:
            log.warning("could not follow conversation %s to push back to IM", conversation.id, exc_info=True)
        return None

    async def _push(self, location: Location, text: str) -> None:
        found = self._connection_of(location.channel_id)
        if found is None:
            log.info("channel %s is not connected: answer not pushed back", location.channel_id)
            return
        connection, channel = found
        try:
            await connection.push(message_at(channel, location), clip(text))
        except Exception:
            log.warning("channel %s could not push an answer back", location.channel_id, exc_info=True)
