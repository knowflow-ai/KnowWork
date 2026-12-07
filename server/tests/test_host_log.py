"""宿主会话日志写回（conversations/host_log.py）：宿主换了机器、日志没了时，用库里那份写回再续接；不全的照旧报错。"""

import pytest
from sqlalchemy import select, update

from knowwork_server.conversations.events_v1 import restore_host_record
from knowwork_server.conversations.host_log import host_event_of
from knowwork_server.conversations.models import Conversation, RunEvent
from knowwork_server.kernel.contract import KernelError, SessionLogExists, SessionNotFound, TurnInput

from .fakes import FakeKernel, host_header
from .test_service import build

pytestmark = pytest.mark.anyio

OPEN_FAILED = KernelError("session_open_failed", "会话打开失败，详情见宿主日志", 400)
LOST = SessionNotFound("session_not_found", "会话不存在或已释放", 404)

# 宿主官方日志里的三种事件：官方事件、插件记录（存库时去了封装）、内容拦截记录（存库时只去了前缀）
OFFICIAL = {"type": "turn/start", "seq": 0, "time": 5, "data": {"turn": 1}}
FACT = {"type": "plugin:knowwork/skill/loaded", "seq": 1, "time": 7, "data": {"skill": "weekly"}, "ignorable": True}
BLOCKED = {"type": "plugin:knowwork/content-safety/blocked", "seq": 2, "time": 9, "data": {"code": "x"}, "ignorable": True}


def turn(seq: int, type_: str, data=None) -> dict:
    return {"type": type_, "seq": seq, "time": 100 + seq, "data": data or {}}


TURN = [turn(0, "turn/start", {"turn": 1}), turn(1, "user/message", {"text": "暗号青松"}),
        turn(2, "assistant/message", {"text": "记住了"}), turn(3, "turn/end", {"reason": {"kind": "completed"}})]


def test_rows_rebuild_the_events_of_the_official_log():
    """库里的一行还原回宿主日志里的那个事件：存库时的 restore_host_record 的反操作"""
    for original in (OFFICIAL, FACT, BLOCKED):
        kind, data = restore_host_record("session/event", original)
        assert host_event_of(kind, data, seq=original["seq"], time_ms=original["time"]) == original
    with pytest.raises(ValueError):
        host_event_of("kernel.invalid", None, seq=3, time_ms=1)


async def seed(sessionmaker, cid: str, events: list[dict], *, epoch: str = "host", header: bool = True) -> None:
    async with sessionmaker() as session:
        if header:
            await session.execute(update(Conversation).where(Conversation.id == cid).values(host_header=host_header(cid)))
        for event in events:
            kind, data = restore_host_record("session/event", event)
            session.add(RunEvent(conversation_id=cid, seq=event["seq"] + 1, workspace_id="default", host_epoch=epoch,
                                 host_cursor=event["seq"], kind=kind, data=data))
        await session.commit()


async def stored_header(sessionmaker, cid: str):
    async with sessionmaker() as session:
        return await session.scalar(select(Conversation.host_header).where(Conversation.id == cid))


async def test_opening_a_conversation_keeps_the_host_header_without_touching_recent_order(sessionmaker):
    kernel = FakeKernel()
    service, pump = build(kernel, sessionmaker)
    conversation = await service.create(workspace_id="default", user_id="dev-user")
    async with sessionmaker() as session:
        row = await session.get(Conversation, conversation.id)
    assert row.host_header == host_header(conversation.id)
    assert row.updated_at == conversation.updated_at, "记会话头改了「最近」的排序时间"
    await pump.close()


async def test_a_host_that_lost_the_log_gets_it_back_from_the_database(sessionmaker, conversation_id):
    """宿主换了机器：续接打不开，把库里根会话那份（插件记录还原回原样）写回，再续接，消息照常发出；会话头也补上"""
    kernel = FakeKernel()
    service, pump = build(kernel, sessionmaker)
    events = [*TURN, {**FACT, "seq": 4}, {**BLOCKED, "seq": 5}]
    await seed(sessionmaker, conversation_id, events)
    await seed(sessionmaker, conversation_id, [], epoch="host:child")  # 子 Agent 的不写回
    conversation = await service.get(conversation_id=conversation_id, workspace_id="default", user_id="dev-user")
    kernel.send_effects = [LOST]
    kernel.open_effects = [OPEN_FAILED]
    await service.send(conversation, TurnInput(text="接着聊"))
    assert len(kernel.restored) == 1
    session_id, header, restored = kernel.restored[0]
    assert (session_id, header) == (conversation_id, host_header(conversation_id))
    assert [{k: v for k, v in e.items() if k != "time"} for e in restored] == \
           [{k: v for k, v in e.items() if k != "time"} for e in events]
    assert restored[:4] == TURN, "官方事件要原样写回（时间也是原来的）"
    assert [spec.resume for spec in kernel.opened] == [True]
    assert kernel.sent[-1].text == "接着聊"
    await pump.close()


@pytest.mark.parametrize("case", ["no-header", "gap", "legacy-source", "not-from-zero"])
async def test_an_incomplete_copy_is_never_written_back(sessionmaker, conversation_id, case):
    """库里那份不全：没有会话头、序号有缺口、11-23 以前的来源写法、不从 0 开始，照旧报错，不写回半份"""
    kernel = FakeKernel()
    service, pump = build(kernel, sessionmaker)
    if case == "no-header":
        await seed(sessionmaker, conversation_id, TURN, header=False)
    elif case == "gap":
        await seed(sessionmaker, conversation_id, [e for e in TURN if e["seq"] != 2])
    elif case == "legacy-source":
        await seed(sessionmaker, conversation_id, TURN, epoch="27be287b-6028-4fd4-9ff2-d19faba10058")
    else:
        await seed(sessionmaker, conversation_id, [{**e, "seq": e["seq"] + 5} for e in TURN])
    conversation = await service.get(conversation_id=conversation_id, workspace_id="default", user_id="dev-user")
    kernel.send_effects = [LOST]
    kernel.open_effects = [OPEN_FAILED]
    with pytest.raises(KernelError) as raised:
        await service.send(conversation, TurnInput(text="接着聊"))
    assert raised.value.code == "session_open_failed"
    assert kernel.restored == [] and kernel.sent == []
    await pump.close()


@pytest.mark.parametrize("refusal", [SessionLogExists("session_log_exists", "已有", 409),
                                     KernelError("invalid_log", "不合格", 400)])
async def test_when_the_host_refuses_the_copy_the_open_error_stands(sessionmaker, conversation_id, refusal):
    """宿主上已有日志（那就是别的原因打不开）、宿主说不合格：照旧报打不开，不新开"""
    kernel = FakeKernel()
    service, pump = build(kernel, sessionmaker)
    await seed(sessionmaker, conversation_id, TURN)
    conversation = await service.get(conversation_id=conversation_id, workspace_id="default", user_id="dev-user")
    kernel.send_effects = [LOST]
    kernel.open_effects = [OPEN_FAILED]
    kernel.restore_effects = [refusal]
    with pytest.raises(KernelError) as raised:
        await service.send(conversation, TurnInput(text="接着聊"))
    assert raised.value.code == "session_open_failed"
    assert kernel.opened == [] and kernel.sent == []
    await pump.close()


async def test_a_conversation_without_turns_still_opens_fresh(sessionmaker, conversation_id):
    """一轮都没跑过的（宿主本来没有日志）照旧新开，不去写回"""
    kernel = FakeKernel()
    service, pump = build(kernel, sessionmaker)
    conversation = await service.get(conversation_id=conversation_id, workspace_id="default", user_id="dev-user")
    kernel.send_effects = [LOST]
    kernel.open_effects = [OPEN_FAILED]
    await service.send(conversation, TurnInput(text="第一句"))
    assert [spec.resume for spec in kernel.opened] == [False]
    assert kernel.restored == []
    assert await stored_header(sessionmaker, conversation_id) == host_header(conversation_id)
    await pump.close()


async def test_frames_still_waiting_to_be_written_go_back_too(sessionmaker, conversation_id):
    """宿主停前刚出的几条（泵收下了、还在写库缓冲里）也要写回：写回前先 settle（停泵、刷缓冲），再从库里读。
    不然新宿主从更小的序号接着编，泵却以为那几个序号已经读过，丢掉新宿主的事件"""
    from knowwork_server.conversations.host_log import HostSessionLog

    await seed(sessionmaker, conversation_id, TURN[:3])
    settled = []

    async def settle(cid):
        settled.append(cid)
        await seed(sessionmaker, cid, [TURN[3]], header=False)  # 缓冲刷进库的那一条

    kernel = FakeKernel()
    assert await HostSessionLog(kernel, sessionmaker, settle=settle).restore(conversation_id)
    assert settled == [conversation_id]
    assert [event["seq"] for event in kernel.restored[0][2]] == [0, 1, 2, 3]
