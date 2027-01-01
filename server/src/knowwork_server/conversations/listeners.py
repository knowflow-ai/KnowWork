"""实时推送：每个正在看会话的浏览器连接一个监听者。

监听者跟不上（积压超过上限）就被踢出并标记关闭；读的一侧看到关闭就结束 SSE，
浏览器带 Last-Event-ID 重连，从库里按序号补齐。踢出不需要往已满的队列里再塞东西。
"""

import asyncio
from collections import deque
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass

from .live import LiveEvent

DEFAULT_LISTENER_BACKLOG = 1000


@dataclass(frozen=True)
class StoredEvent:
    """一帧落库（或待落库）后的形态：会话内序号、原始帧、以及它投影出的 events.v1 事件。"""

    conversation_id: str
    seq: int
    kind: str
    data: object
    ui: tuple[dict, ...]


class Listener:
    def __init__(self, backlog: int) -> None:
        self._backlog = backlog
        self._items: deque[StoredEvent | LiveEvent] = deque()
        self._signal = asyncio.Event()
        self.route_changed = asyncio.Event()
        self.closed = False
        self._refresh = False
        self.refreshed = False

    def wake(self) -> None:
        self._refresh = True
        self._signal.set()

    def offer(self, event: StoredEvent | LiveEvent) -> bool:
        """放入一条；积压超限时关闭自己并返回 False。"""
        if self.closed:
            return False
        if len(self._items) >= self._backlog:
            self.close()
            return False
        self._items.append(event)
        self._signal.set()
        return True

    def close(self) -> None:
        self.closed = True
        self.route_changed.set()
        self._items.clear()
        self._signal.set()

    async def next_batch(self) -> list[StoredEvent | LiveEvent] | None:
        """等到有新事件；返回 None 表示已被关闭，调用方应结束推送。"""
        while not self._items and not self.closed and not self._refresh:
            self._signal.clear()
            await self._signal.wait()
        if self.closed:
            return None
        self.refreshed, self._refresh = self._refresh, False
        batch = list(self._items)
        self._items.clear()
        return batch


class Broadcaster:
    def __init__(self, backlog: int = DEFAULT_LISTENER_BACKLOG) -> None:
        self._backlog = backlog
        self._listeners: dict[str, set[Listener]] = {}

    def count(self, conversation_id: str) -> int:
        return len(self._listeners.get(conversation_id, ()))

    @asynccontextmanager
    async def listen(self, conversation_id: str) -> AsyncIterator[Listener]:
        listener = Listener(self._backlog)
        self._listeners.setdefault(conversation_id, set()).add(listener)
        try:
            yield listener
        finally:
            self._discard(conversation_id, listener)

    def publish(self, event: StoredEvent) -> None:
        for listener in list(self._listeners.get(event.conversation_id, ())):
            if not listener.offer(event):
                self._discard(event.conversation_id, listener)

    def publish_live(self, conversation_id: str, payload: dict, *, after: int = 0) -> None:
        """逐字片段：只推给正在看的浏览器，不落库（live.py）。跟不上的监听者照样踢出，重连后补快照。"""
        event = LiveEvent(conversation_id, payload, after)
        for listener in list(self._listeners.get(conversation_id, ())):
            if not listener.offer(event):
                self._discard(conversation_id, listener)

    def wake(self, conversation_id: str) -> None:
        """远端提交只通知重读，不能向监听者直接注入内容或抬高游标。"""
        changed = conversation_id.startswith("!")
        for listener in self._listeners.get(conversation_id.removeprefix("!"), ()):
            if changed:
                listener.route_changed.set()
            listener.wake()

    def wake_all(self) -> None:
        for cid in self._listeners:
            self.wake("!" + cid)

    def close_all(self) -> None:
        for listeners in self._listeners.values():
            for listener in list(listeners):
                listener.close()
        self._listeners.clear()

    def _discard(self, conversation_id: str, listener: Listener) -> None:
        listeners = self._listeners.get(conversation_id)
        if listeners is None:
            return
        listeners.discard(listener)
        if not listeners:
            del self._listeners[conversation_id]
