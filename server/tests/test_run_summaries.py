"""每轮汇总：回合开始插一行（进行中），结束时补齐提问、状态、起止时间、用过的工具和各模块的事实；
结束原因归成四种状态；模块算事实出错不挡汇总；进程重启后才收到结束帧的也能补上。"""

import asyncio
import uuid
from datetime import UTC, datetime

import pytest
from sqlalchemy import select

from knowwork_server.conversations.models import Conversation, RunSummary
from knowwork_server.conversations.summaries import RunSummaries, SummaryQuery, TurnEnded

pytestmark = pytest.mark.anyio
WS = "ws_sum"
START, END = 1793025165294, 1793025175294  # 毫秒


def frame(kind: str, data: dict, time: int = START) -> tuple[str, dict]:
    return "session/event", {"type": kind, "time": time, "data": data}


def user(text: str, source: str = "user") -> dict:
    return {"role": "user", "source": {"kind": source}, "content": [{"type": "text", "text": text}]}


@pytest.fixture
async def env(sessionmaker):
    conversation = Conversation(id="c_" + uuid.uuid4().hex, workspace_id=WS, user_id="alice", title="合同")
    async with sessionmaker() as session:
        session.add(conversation)
        await session.commit()

    async def owner_of(conversation_id):
        return "alice" if conversation_id == conversation.id else None

    yield sessionmaker, RunSummaries(sessionmaker, owner_of), conversation.id


def feed(summaries: RunSummaries, cid: str, *frames) -> None:
    for kind, data in frames:
        summaries(cid, WS, kind, data)


async def summary(sessionmaker, cid: str, turn: int) -> RunSummary | None:
    async with sessionmaker() as session:
        return await session.scalar(select(RunSummary).where(RunSummary.conversation_id == cid,
                                                             RunSummary.turn == turn))


async def test_a_turn_is_running_at_start_and_complete_at_the_end(env):
    sessionmaker, summaries, cid = env
    seen: list[TurnEnded] = []

    async def knowledge(ended):
        seen.append(ended)
        return {"searches": 2, "cited": 1}

    summaries.contribute("knowledge", knowledge)
    feed(summaries, cid, frame("turn/start", {"turn": 2}), frame("user/message", user("合同有哪些条款")),
         frame("user/message", user("<runtime>当前时间</runtime>", "runtime-context")))
    assert summaries.current_turn(cid) == 2
    await summaries.drain()
    running = await summary(sessionmaker, cid, 2)
    assert (running.status, running.question, running.started_at, running.ended_at) == (
        "running", "合同有哪些条款", datetime.fromtimestamp(START / 1000, UTC), None), "进行中也看得到在问什么"

    feed(summaries, cid, frame("user/message", user("补充：只看付款")),  # 插话不算提问
         frame("tool/call", {"turn": 2, "callId": "t1", "name": "knowledge_search"}),
         frame("tool/call", {"turn": 2, "callId": "t2", "name": "knowledge_read"}),
         frame("tool/call", {"turn": 2, "callId": "t3", "name": "knowledge_search"}),
         frame("assistant/message", {"message": {"content": [{"type": "text", "text": "付款分两期 [1]"}]}}),
         frame("turn/end", {"turn": 2, "reason": {"kind": "completed"}}, time=END))
    assert summaries.current_turn(cid) is None
    await summaries.drain()
    done = await summary(sessionmaker, cid, 2)
    assert (done.status, done.end_reason, done.question, done.tools, done.facts, done.user_id) == (
        "completed", "completed", "合同有哪些条款", ["knowledge_search", "knowledge_read"],
        {"knowledge": {"searches": 2, "cited": 1}}, "alice")
    async with sessionmaker() as session:
        stored = await session.scalar(select(RunSummary.answer).where(RunSummary.conversation_id == cid, RunSummary.turn == 2))
    assert stored == "付款分两期", "回答存成可搜的文字"
    assert (done.started_at, done.ended_at) == (datetime.fromtimestamp(START / 1000, UTC),
                                                datetime.fromtimestamp(END / 1000, UTC))
    assert [(e.turn, e.question, e.answer, e.status, e.user_id) for e in seen] == [
        (2, "合同有哪些条款", "付款分两期 [1]", "completed", "alice")], "带上提问人：扩展（例如记忆）按人做自己的事"
    assert seen[0].started_at == datetime.fromtimestamp(START / 1000, UTC), "带上开始时刻：模块按它取这一轮自己的记录"


async def test_modules_get_how_many_tool_calls_the_turn_made_and_how_many_failed(env):
    """运行记录里的工具是去重的名字；模块（例如按工具调用次数排复盘）另拿这一轮的调用次数与失败次数。"""
    sessionmaker, summaries, cid = env
    seen: list[TurnEnded] = []

    async def counting(ended):
        seen.append(ended)

    summaries.contribute("learning", counting)
    failed = {"turn": 1, "message": {"toolCallId": "t2", "isError": True, "content": [{"type": "text", "text": "没有"}]}}
    ok = {"turn": 1, "message": {"toolCallId": "t1", "isError": False, "content": [{"type": "text", "text": "好"}]}}
    feed(summaries, cid, frame("turn/start", {"turn": 1}), frame("user/message", user("查一下")),
         frame("tool/call", {"turn": 1, "callId": "t1", "name": "knowledge_search"}),
         frame("tool/result", ok),
         frame("tool/call", {"turn": 1, "callId": "t2", "name": "knowledge_search"}),
         frame("tool/result", failed),
         frame("tool/call", {"turn": 1, "callId": "t3", "name": "knowledge_read"}),
         frame("turn/end", {"turn": 1, "reason": {"kind": "completed"}}))
    await summaries.drain()
    assert [(e.tool_calls, e.tool_failures) for e in seen] == [(3, 1)]
    assert (await summary(sessionmaker, cid, 1)).tools == ["knowledge_search", "knowledge_read"], "运行记录的工具名照旧去重"

    seen.clear()
    feed(summaries, cid, frame("turn/start", {"turn": 2}), frame("turn/end", {"turn": 2, "reason": {"kind": "completed"}}))
    await summaries.drain()
    assert [(e.tool_calls, e.tool_failures) for e in seen] == [(0, 0)], "下一轮重新计"


async def test_turns_opened_by_the_host_record_what_opened_them(env):
    """定时任务到点、后台任务做完开的一轮：运行记录里记成「定时任务：提示词」「后台任务完成：摘要」，不留空；
    用户这一轮里塞进来的通知不算。"""
    sessionmaker, summaries, cid = env
    reminder = '[SCHEDULE REMINDER]\n说明\nreminder_prompt_json: "写日报"'
    feed(summaries, cid, frame("turn/start", {"turn": 1}), frame("user/message", user(reminder, "schedule")))
    await summaries.drain()
    assert (await summary(sessionmaker, cid, 1)).question == "定时任务：写日报"

    job = {"role": "user", "source": {"kind": "tool-jobs", "summary": "bash npm test [status: exited]"},
           "content": [{"type": "text", "text": "长通知"}]}
    feed(summaries, cid, frame("turn/end", {"turn": 1, "reason": {"kind": "completed"}}),
         frame("turn/start", {"turn": 2}), frame("user/message", job),
         frame("turn/end", {"turn": 2, "reason": {"kind": "completed"}}),
         frame("turn/start", {"turn": 3}), frame("user/message", user("顺便看看测试")), frame("user/message", job))
    await summaries.drain()
    assert (await summary(sessionmaker, cid, 2)).question == "后台任务完成：bash npm test [status: exited]"
    assert (await summary(sessionmaker, cid, 3)).question == "顺便看看测试", "Agent 忙时塞进这一轮的通知不算提问"


@pytest.mark.parametrize(("reason", "status"), [("aborted", "cancelled"), ("error", "failed"), ("blocked", "failed"),
                                                ("max-tokens", "completed"), (None, "failed")])
async def test_end_reasons_become_four_statuses(env, reason, status):
    sessionmaker, summaries, cid = env
    feed(summaries, cid, frame("turn/start", {"turn": 1}),
         frame("turn/end", {"turn": 1, "reason": {"kind": reason} if reason else {}}))
    await summaries.drain()
    assert (await summary(sessionmaker, cid, 1)).status == status


async def test_a_failing_module_does_not_block_the_summary(env):
    sessionmaker, summaries, cid = env

    async def broken(ended):
        raise RuntimeError("知识模块挂了")

    async def nothing(ended):
        return None

    summaries.contribute("knowledge", broken)
    summaries.contribute("skills", nothing)
    feed(summaries, cid, frame("turn/start", {"turn": 1}), frame("turn/end", {"turn": 1, "reason": {"kind": "completed"}}))
    await summaries.drain()
    done = await summary(sessionmaker, cid, 1)
    assert (done.status, done.facts) == ("completed", {})


async def test_an_end_seen_without_its_start_still_lands(env):
    """进程重启后才收到结束帧：进程里没记下这一轮，照样按结束帧补上一行；迟到的开始帧不会把它改回进行中。"""
    sessionmaker, summaries, cid = env
    feed(summaries, cid, frame("turn/end", {"turn": 4, "reason": {"kind": "aborted"}}, time=END))
    await summaries.drain()
    feed(summaries, cid, frame("turn/start", {"turn": 4}))
    await summaries.drain()
    done = await summary(sessionmaker, cid, 4)
    assert (done.status, done.question, done.tools, done.started_at) == (
        "cancelled", "", [], datetime.fromtimestamp(END / 1000, UTC))


async def test_frames_of_unknown_conversations_are_skipped(env):
    sessionmaker, summaries, _ = env
    feed(summaries, "c_gone", frame("turn/start", {"turn": 1}), frame("turn/end", {"turn": 1, "reason": {}}))
    await summaries.drain()
    assert await summary(sessionmaker, "c_gone", 1) is None


async def test_the_question_sticks_even_when_it_is_written_before_the_row(sessionmaker):
    """开始那一行和提问各在后台写，谁先落库都对：负载高时补写提问可能跑在插入前面（以前那样就丢了提问）。"""
    conversation = Conversation(id="c_" + uuid.uuid4().hex, workspace_id=WS, user_id="alice", title="合同")
    async with sessionmaker() as session:
        session.add(conversation)
        await session.commit()
    calls = 0

    async def slow_owner(conversation_id):
        nonlocal calls
        calls += 1
        if calls == 1:  # 开始那一行查主人慢一拍，提问先写
            await asyncio.sleep(0.2)
        return "alice"

    summaries = RunSummaries(sessionmaker, slow_owner)
    feed(summaries, conversation.id, frame("turn/start", {"turn": 1}), frame("user/message", user("合同有哪些条款")))
    await summaries.drain()
    running = await summary(sessionmaker, conversation.id, 1)
    assert (running.status, running.question) == ("running", "合同有哪些条款")


async def test_runs_can_be_narrowed_by_a_module_fact_and_modules_can_mark_unanswered(env):
    """运行记录按模块记的事实筛（问数记的数据源）；模块在事实里写 unanswered: true 的也算「没答上来」。"""
    sessionmaker, summaries, cid = env

    async def analytics(ended):
        return {"projects": ["anprj_1"], "queries": 2, "failed": 2, "unanswered": True} if ended.turn == 1 else \
            {"projects": ["anprj_2"], "queries": 1, "failed": 0}

    summaries.contribute("analytics", analytics)
    for turn in (1, 2):
        feed(summaries, cid, frame("turn/start", {"turn": turn}, time=START + turn),
             frame("turn/end", {"turn": turn, "reason": {"kind": "completed"}}, time=END + turn))
    await summaries.drain()
    query = SummaryQuery(sessionmaker)
    since, until = datetime.fromtimestamp(START / 1000 - 60, UTC), datetime.fromtimestamp(END / 1000 + 60, UTC)

    async def turns(**kwargs):
        return [row.summary.turn for row in await query.page(WS, since=since, until=until, **kwargs)]

    assert await turns(fact=("analytics", "projects", "anprj_1")) == [1]
    assert await turns(fact=("analytics", "projects", "anprj_9")) == []
    assert await turns(signal="unanswered") == [1]


def ui(kind: str, item: str | None = None, turn: int = 3, **data) -> dict:
    """投影出的界面事件（events_v1._event 的形状）"""
    return {"type": kind, "run_id": f"run-{turn}", "item_id": item, "data": data}


async def test_waiting_on_the_person_is_recorded_on_the_turn(env):
    """侧栏「等你」：投影出 run.waiting（审批、提问）记在这一轮上；答了、转入稍后再答、这一轮结束都清掉。
    判断全看投影（同一份官方日志），不另定规则"""
    sessionmaker, summaries, cid = env
    feed(summaries, cid, frame("turn/start", {"turn": 3}))
    summaries.projected(cid, WS, [ui("item.started", "a1"), ui("run.waiting", "a1", reason="approval")])
    await summaries.drain()
    assert (await summary(sessionmaker, cid, 3)).waiting == "approval"
    summaries.projected(cid, WS, [ui("run.waiting", "q1", reason="input")])
    summaries.projected(cid, WS, [ui("item.completed", "a1")])
    await summaries.drain()
    assert (await summary(sessionmaker, cid, 3)).waiting == "input", "还有一个提问没答"
    summaries.projected(cid, WS, [ui("item.updated", "q1", state="continued")])
    await summaries.drain()
    assert (await summary(sessionmaker, cid, 3)).waiting is None, "转入稍后再答，这一轮接着跑了"
    summaries.projected(cid, WS, [ui("run.waiting", "a2", reason="approval")])
    feed(summaries, cid, frame("turn/end", {"turn": 3, "reason": {"kind": "aborted"}}, time=END))
    summaries.projected(cid, WS, [ui("run.cancelled")])
    await summaries.drain()
    done = await summary(sessionmaker, cid, 3)
    assert (done.status, done.waiting) == ("cancelled", None)


async def test_waiting_left_over_from_before_a_restart_is_cleared(env):
    """进程重启后内存里不知道在等什么：之后头一个相关事件（答了审批）照样把库里记着的等待清掉"""
    sessionmaker, summaries, cid = env
    feed(summaries, cid, frame("turn/start", {"turn": 3}))
    summaries.projected(cid, WS, [ui("run.waiting", "a1", reason="approval")])
    await summaries.drain()
    async def owner_of(conversation_id):
        return "alice"
    restarted = RunSummaries(sessionmaker, owner_of)
    restarted.projected(cid, WS, [ui("item.completed", "a1")])
    await restarted.drain()
    assert (await summary(sessionmaker, cid, 3)).waiting is None
    restarted.projected(cid, WS, [ui("item.completed", "t9")])
    assert not restarted._tasks, "知道了没在等，之后不再写"
