"""同一进程内每段会话的控制请求按序执行。"""
import asyncio
import weakref
from contextlib import asynccontextmanager


class ConversationGate:
    def __init__(self):
        self._local: weakref.WeakValueDictionary[str, asyncio.Lock] = weakref.WeakValueDictionary()

    async def close(self) -> None:
        pass

    @asynccontextmanager
    async def hold(self, cid: str):
        async with self._local.setdefault(cid, asyncio.Lock()):
            yield
