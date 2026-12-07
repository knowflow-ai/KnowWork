"""宿主与会话容器里一个进程之间的字节管道：流式执行（ssh_pipe.py，`sshd -i`）与官方执行环境（environment_pipe.py，
DSH 官方守护进程 `serve --stdio`）共用。

- 只转发字节，不分帧、不看内容：里面的协议（SSH、官方执行环境的帧）由两端自己管，业务服务看不到也改不了；
- 一头断了另一头跟着断：宿主断开就关进程的 stdin，进程读到 EOF 自己退出；进程先退出就关掉宿主那一头；
- 开着期间每隔一段时间再判一次权限（still_allowed），被移出空间就断开，同 HTTP 接口「权限收回立即生效」。
"""

import asyncio
import contextlib
import logging
from collections.abc import Callable
from typing import Protocol

from .backend import STDERR, STDOUT, Pipe

log = logging.getLogger(__name__)
CLOSE_GRACE_SECONDS = 5.0
STDERR_TAIL_BYTES = 4096


class Peer(Protocol):
    """管道的宿主那一头（内部接口里是 WebSocket）。"""

    async def receive(self) -> bytes | None:
        """下一段字节；对端关了返回 None。"""
        ...

    async def send(self, data: bytes) -> None:
        """对端已断时抛 ConnectionError。"""
        ...


async def _revoked(still_allowed: Callable[[], bool] | None, recheck_seconds: float, label: str) -> None:
    """权限还在就一直等；收回了就返回（管道随之断开）。"""
    if still_allowed is None:
        await asyncio.Event().wait()
    while True:
        await asyncio.sleep(recheck_seconds)
        if not still_allowed():
            log.info("%s管道的调用方已没有权限，断开", label)
            return


async def relay(pipe: Pipe, peer: Peer, *, still_allowed: Callable[[], bool] | None, recheck_seconds: float,
                label: str) -> None:
    """在 peer 与容器里的进程之间转发字节，直到任一头关掉，或 still_allowed 不再成立。"""
    stderr = bytearray()

    async def downstream() -> None:
        """容器 → 宿主：进程的 stdout 原样交给 peer；stderr 是进程自己的日志，只留尾巴备查。"""
        try:
            while (item := await pipe.read()) is not None:
                kind, payload = item
                if kind == STDOUT:
                    await peer.send(payload)
                elif kind == STDERR:
                    stderr.extend(payload)
                    del stderr[:-STDERR_TAIL_BYTES]
        except (OSError, RuntimeError) as error:  # 连接被关、peer 已断：都按管道结束处理
            log.debug("%s管道结束：%r", label, error)

    async def upstream() -> None:
        """宿主 → 容器：写进进程的 stdin；宿主断开时只关写端，进程读到 EOF 自己退出。"""
        with contextlib.suppress(OSError):
            while (data := await peer.receive()) is not None:
                await pipe.write(data)
        with contextlib.suppress(OSError):
            await pipe.close_write()

    reading = asyncio.ensure_future(downstream())
    writing = asyncio.ensure_future(upstream())
    revoked = asyncio.ensure_future(_revoked(still_allowed, recheck_seconds, label))
    try:
        await asyncio.wait({reading, writing, revoked}, return_when=asyncio.FIRST_COMPLETED)
        if not reading.done() and not revoked.done():
            # 宿主先断：给进程一点时间收尾，超时就硬关
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(asyncio.shield(reading), CLOSE_GRACE_SECONDS)
    finally:
        writing.cancel()
        revoked.cancel()
        reading.cancel()
        with contextlib.suppress(Exception):
            await pipe.close()
        await asyncio.gather(reading, writing, revoked, return_exceptions=True)
        if stderr:
            log.debug("%s进程的输出：%s", label, stderr.decode("utf-8", errors="replace"))
