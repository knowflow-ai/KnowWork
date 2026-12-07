"""运行管理：启动时连上启用的渠道；同一个机器人配在两个空间（或起了两份业务服务）只有一份连得上，另一份标成
出错、等锁；先连上的停用了，锁就放开。"""

import uuid

import pytest

from knowwork_server.channels import build_channels
from knowwork_server.channels.admin import ChannelInput
from knowwork_server.channels.settings import ChannelSettings
from knowwork_server.db.base import in_workspace

from .conftest import MASTER, FakeConversations, FakePlatform

pytestmark = pytest.mark.anyio


async def test_one_bot_is_connected_once(env):
    other = "ws_" + uuid.uuid4().hex[:10]
    await env.access.create_workspace(workspace_id=other, name="另一个", owner_user_id="boss")
    data = ChannelInput(name="助手", platform="wecom", enabled=True, bot_id="bot-shared", bot_name="",
                        secret="sk-secret-0000-1111", settings=ChannelSettings(bases=["builtin.kb1"]))

    def supervisor_with(platform):
        return build_channels(MASTER, env.scoped, env.global_sessionmaker, env.engine, env.access,
                              FakeConversations(env.scoped), accounts=env.users, factories={"wecom": platform})

    first_platform, second_platform = FakePlatform(), FakePlatform()
    first, second = supervisor_with(first_platform), supervisor_with(second_platform)
    with in_workspace(env.ws):
        mine = await first.admin.create("boss", env.ws, data)
    with in_workspace(other):
        theirs = await second.admin.create("boss", other, data)  # 别的空间查不到重名，靠锁兜底
    assert [started[0] for started in first_platform.started] == [mine.id]
    assert second_platform.started == []
    with in_workspace(other):
        blocked = await second.admin._store.get(other, theirs.id)
    assert blocked.status == "error" and "另一个" in blocked.last_error

    with in_workspace(env.ws):
        await first.admin.set_enabled("boss", env.ws, mine.id, False)  # 停用：断开并放开锁
    second_fresh = supervisor_with(second_platform)
    await second_fresh.supervisor.start()  # 另一份现在能连上（库里别的测试留下的启用渠道也会一起连上）
    assert theirs.id in [started[0] for started in second_platform.started]
    await first.supervisor.stop()
    await second.supervisor.stop()
    await second_fresh.supervisor.stop()


async def test_a_bot_whose_lock_connection_died_stops_and_comes_back(env):
    """持锁的数据库连接断了（数据库切主、网络断开）锁就没了：别的业务服务实例在新主库上拿得到，两份会互踢。
    看门狗探到连接不通就先断开这个机器人、标成出错，过一会儿重新拿锁再连上"""
    import asyncio

    from sqlalchemy import text

    platform = FakePlatform()
    channels = build_channels(MASTER, env.scoped, env.global_sessionmaker, env.engine, env.access,
                              FakeConversations(env.scoped), accounts=env.users, factories={"wecom": platform})
    supervisor = channels.supervisor
    supervisor.lock_check_seconds, supervisor.lock_retry_seconds = 0.05, 0.1
    data = ChannelInput(name="助手", platform="wecom", enabled=True, bot_id="bot-" + uuid.uuid4().hex[:8], bot_name="",
                        secret="sk-secret-0000-1111", settings=ChannelSettings(bases=["builtin.kb1"]))
    with in_workspace(env.ws):
        mine = await channels.admin.create("boss", env.ws, data)
    await supervisor.start()
    holder = supervisor._running[mine.id].lock
    pid = await holder.scalar(text("SELECT pg_backend_pid()"))
    await holder.rollback()
    async with env.engine.connect() as other:  # 模拟持锁的连接断了
        await other.execute(text("SELECT pg_terminate_backend(:pid)"), {"pid": pid})
        await other.commit()

    for _ in range(100):
        if mine.id in platform.stopped and len([s for s in platform.started if s[0] == mine.id]) >= 2:
            break
        await asyncio.sleep(0.05)
    assert mine.id in platform.stopped, "锁丢了机器人没停"
    assert len([s for s in platform.started if s[0] == mine.id]) >= 2, "重新拿到锁后没再连上"
    assert supervisor._running[mine.id].lock is not holder
    await supervisor.stop()


async def test_the_lock_watchdog_survives_an_unexpected_error(env, monkeypatch):
    """探锁时冒出意外的异常（不是数据库、网络、超时那几类）：记日志、下一轮接着探，看门狗不能悄悄死掉"""
    import asyncio

    from knowwork_server.channels import supervisor as module

    calls = []

    async def flaky(connection):
        calls.append(1)
        if len(calls) == 1:
            raise RuntimeError("意外")
        return True

    monkeypatch.setattr(module, "_alive", flaky)
    channels = build_channels(MASTER, env.scoped, env.global_sessionmaker, env.engine, env.access,
                              FakeConversations(env.scoped), accounts=env.users, factories={"wecom": FakePlatform()})
    supervisor = channels.supervisor
    supervisor.lock_check_seconds = 0.02
    data = ChannelInput(name="助手", platform="wecom", enabled=True, bot_id="bot-" + uuid.uuid4().hex[:8], bot_name="",
                        secret="sk-secret-0000-1111", settings=ChannelSettings(bases=["builtin.kb1"]))
    with in_workspace(env.ws):
        await channels.admin.create("boss", env.ws, data)
    await supervisor.start()
    for _ in range(100):
        if len(calls) >= 3:
            break
        await asyncio.sleep(0.02)
    assert len(calls) >= 3, "第一次探锁出错后看门狗就不再探了"
    assert not supervisor._watchdog.done()
    await supervisor.stop()
