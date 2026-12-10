"""渠道连接的启停：业务服务启动时连上全部空间里启用的机器人，管理员改了
配置就重连那一个，停机时全部断开。

长连接放在业务服务进程里：本来就单进程，会话事件也在这里。每个机器人再拿一把 Postgres
advisory 锁，误起了两份业务服务时只有一份连得上（企业微信同一个机器人新连接会把旧的踢掉，两份会来回互踢）；
拿不到锁的每 30 秒再试。

锁跟着那条一直占着的数据库连接走：连接断了（数据库切主、网络断开）锁就没了，另一份业务服务在新主库上拿得到，两份又会
互踢（K8s 上旧 Pod 所在的机器只是失联、进程还活着时会这样）。所以每 15 秒在每条持锁连接上探一次，探不通就先断开这个
机器人，按拿不到锁的规矩 30 秒后重新拿锁再连。连接断开 10 秒内就报错（db/base.py 的
TCP 存活检测），所以从锁丢了到这一份停下最多约半分钟。
"""

import asyncio
import contextlib
import json
import logging
from collections.abc import Callable
from dataclasses import dataclass

from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from ..db.base import in_workspace
from ..knowledge.crypto import SecretBox, SecretError
from .models import Channel
from .store import ChannelStore
from .types import MessageHandler

log = logging.getLogger(__name__)

LOCK_RETRY_SECONDS = 30.0
LOCK_CHECK_SECONDS = 15.0
LOCK_PING_TIMEOUT = 20.0
LOST_LOCK = "和数据库的连接断了，机器人先断开，稍后重新拿锁再连"
SECRET_PURPOSE = "channel-secrets"


class ChannelSecrets:
    """渠道凭据里保密的部分：JSON 加密后存 channel.secret，附加数据绑定「空间/渠道」，挪到别的行解不开。"""

    def __init__(self, master_key: str) -> None:
        self._box = SecretBox.from_master_key(master_key, SECRET_PURPOSE)

    def seal(self, workspace_id: str, channel_id: str, values: dict[str, str]) -> str:
        return self._box.seal(json.dumps(values), context=f"{workspace_id}/{channel_id}/secret")

    def open(self, channel: Channel) -> dict[str, str]:
        if not channel.secret:
            return {}
        try:
            return json.loads(self._box.open(channel.secret, context=f"{channel.workspace_id}/{channel.id}/secret"))
        except (SecretError, ValueError):
            return {}


# (渠道, 凭据明文, 收到消息时调用, 状态变化时调用) → 一个连接（有 start / stop）
ConnectionFactory = Callable[..., object]


@dataclass
class _Running:
    connection: object | None
    lock: AsyncConnection | None
    key: str = ""
    waiter: asyncio.Task | None = None
    channel: Channel | None = None


class ChannelSupervisor:
    def __init__(self, store: ChannelStore, secrets: ChannelSecrets, engine: AsyncEngine | None,
                 on_message: MessageHandler, factories: dict[str, ConnectionFactory]) -> None:
        self._store = store
        self._secrets = secrets
        self._engine = engine
        self._on_message = on_message
        self._factories = factories
        self._running: dict[str, _Running] = {}
        self._guard = asyncio.Lock()
        self._watchdog: asyncio.Task | None = None
        # 探锁、重试拿锁的间隔（测试里调短）
        self.lock_check_seconds = LOCK_CHECK_SECONDS
        self.lock_retry_seconds = LOCK_RETRY_SECONDS

    async def start(self) -> None:
        try:
            channels = await self._store.runnable()
        except Exception:
            log.exception("listing channels failed; no channel connected")
            return
        for channel in channels:
            await self._launch(channel)
        if self._engine is not None and self._watchdog is None:
            self._watchdog = asyncio.create_task(self._watch_locks(), name="channel-lock-watchdog")

    async def stop(self) -> None:
        if self._watchdog is not None:
            self._watchdog.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._watchdog
            self._watchdog = None
        async with self._guard:
            for channel_id in list(self._running):
                await self._halt(channel_id)

    async def reload(self, workspace_id: str, channel_id: str) -> None:
        """配置改了、启停了、删了：先断开旧的，还启用着就按新配置连上。"""
        async with self._guard:
            await self._halt(channel_id)
        with in_workspace(workspace_id):
            channel = await self._store.get(workspace_id, channel_id)
            if channel is None:
                return
            if not channel.enabled:
                await self._store.set_status(workspace_id, channel_id, "stopped")
                return
        await self._launch(channel)

    def running(self, channel_id: str) -> bool:
        return channel_id in self._running

    def connection(self, channel_id: str) -> tuple[object, Channel] | None:
        """这个渠道正连着的连接和启动它时的渠道配置（主动推回 IM 用，push.py）；没连着（停了、在等别的进程放锁）为空。"""
        running = self._running.get(channel_id)
        if running is None or running.connection is None or running.channel is None:
            return None
        return running.connection, running.channel

    async def _launch(self, channel: Channel) -> None:
        factory = self._factories.get(channel.platform)
        if factory is None:
            return
        async with self._guard:
            if channel.id in self._running:
                return
            lock = await self._try_lock(_bot_key(channel))
            if lock is None and self._engine is not None:
                await self._report(channel, "error", "这个机器人正被另一个渠道或另一个业务服务实例连接着，30 秒后再试")
                self._running[channel.id] = _Running(None, None, waiter=asyncio.create_task(self._wait_lock(channel)))
                return
            connection = factory(channel, self._secrets.open(channel), self._on_message,
                                 lambda status, error="", c=channel: self._report(c, status, error))
            self._running[channel.id] = _Running(connection, lock, _bot_key(channel), channel=channel)
        try:
            await connection.start()
        except Exception as error:
            log.exception("starting channel %s failed", channel.id)
            await self._report(channel, "error", str(error)[:300])

    async def _wait_lock(self, channel: Channel) -> None:
        await asyncio.sleep(self.lock_retry_seconds)
        async with self._guard:
            self._running.pop(channel.id, None)
        await self._launch(channel)

    async def _halt(self, channel_id: str) -> None:
        running = self._running.pop(channel_id, None)
        if running is None:
            return
        if running.waiter is not None:
            running.waiter.cancel()
        if running.connection is not None:
            try:
                await running.connection.stop()
            except Exception:
                log.warning("stopping channel %s failed", channel_id, exc_info=True)
        if running.lock is not None:
            await _unlock(running.lock, running.key)

    async def _watch_locks(self) -> None:
        """每隔一会儿在每条持锁连接上探一次；探不通（锁跟着连接没了）就断开这个机器人、过会儿重新拿锁再连。
        单个机器人出了意外的错只记日志、接着看别的：看门狗悄悄死掉的话，之后锁丢了就没人管了（取消不算 Exception，照常停）。"""
        while True:
            await asyncio.sleep(self.lock_check_seconds)
            for channel_id in list(self._running):
                try:
                    await self._check_lock(channel_id)
                except Exception:
                    log.exception("checking the database lock of channel %s failed; will check again", channel_id)

    async def _check_lock(self, channel_id: str) -> None:
        async with self._guard:  # 和重连、停用错开：探的时候这条连接不会被别处解锁、关掉
            running = self._running.get(channel_id)
            if running is None or running.lock is None or await _alive(running.lock):
                return
            log.warning("channel %s lost its database lock (connection gone); disconnecting the bot", channel_id)
            self._running.pop(channel_id)
            await self._drop(running)
            channel = running.channel
            if channel is not None:
                self._running[channel_id] = _Running(None, None, waiter=asyncio.create_task(self._wait_lock(channel)))
        if channel is not None:
            await self._report(channel, "error", LOST_LOCK)

    @staticmethod
    async def _drop(running: _Running) -> None:
        """锁已经没了：断开机器人，丢掉那条坏连接（不用解锁）。"""
        if running.connection is not None:
            try:
                await running.connection.stop()
            except Exception:
                log.warning("stopping a channel that lost its lock failed", exc_info=True)
        if running.lock is not None:
            with contextlib.suppress(Exception):
                await running.lock.invalidate()
            with contextlib.suppress(Exception):
                await running.lock.close()

    async def _try_lock(self, key: str) -> AsyncConnection | None:
        if self._engine is None:
            return None
        connection = await self._engine.connect()
        try:
            held = await connection.scalar(text("SELECT pg_try_advisory_lock(hashtext(:key))"),
                                           {"key": key})
            await connection.commit()
        except Exception:
            await connection.close()
            raise
        if not held:
            await connection.close()
            return None
        return connection

    async def _report(self, channel: Channel, status: str, error: str = "") -> None:
        try:
            with in_workspace(channel.workspace_id):
                await self._store.set_status(channel.workspace_id, channel.id, status, error)
        except Exception:
            log.warning("recording channel %s status failed", channel.id, exc_info=True)


async def _alive(connection: AsyncConnection) -> bool:
    """持锁的连接还通不通：探一下，不留事务。"""
    try:
        await asyncio.wait_for(connection.execute(text("SELECT 1")), LOCK_PING_TIMEOUT)
        await connection.rollback()
    except (SQLAlchemyError, OSError, TimeoutError):
        return False
    return True


def _bot_key(channel: Channel) -> str:
    """锁按机器人加（平台 + Bot ID），不按渠道：同一个机器人配成两个渠道（哪怕在不同空间）也只连一份。"""
    bot = str((channel.public_config or {}).get("bot_id") or channel.id)
    return f"knowwork.channel:{channel.platform}:{bot}"


async def _unlock(connection: AsyncConnection, key: str) -> None:
    """会话级的锁跟着数据库连接走，连接还回连接池并不会断开，所以先显式解锁再还。"""
    try:
        await connection.execute(text("SELECT pg_advisory_unlock(hashtext(:key))"), {"key": key})
        await connection.commit()
    except Exception:
        log.warning("releasing channel lock %s failed; dropping the connection", key, exc_info=True)
        await connection.invalidate()
    finally:
        await connection.close()
