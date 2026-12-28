"""让模型查本人以前的对话（conversations/history_tools.py）：只查得到本人的、不含后台的和正在聊的这一段；几个词要都命中；
日期按部署时区、含当天；读原文从指定的一轮开始、没读完说从哪接；渠道和后台的对话不给，插件关了马上不给。"""

import uuid
from datetime import UTC, datetime
from zoneinfo import ZoneInfo

import pytest

from knowwork_server.conversations.history_tools import ConversationHistory, history_tools
from knowwork_server.conversations.models import Conversation, RunEvent, RunSummary
from knowwork_server.conversations.transcripts import Transcripts
from knowwork_server.tools.registry import ToolContext, ToolFailure

pytestmark = pytest.mark.anyio


class Plugins:
    def __init__(self) -> None:
        self.keys = ("conversation-history",)
        self.asked: list[bool] = []

    async def __call__(self, workspace_id, user_id, device):
        self.asked.append(device)
        return self.keys


@pytest.fixture
def ws() -> str:
    return "ws_" + uuid.uuid4().hex[:12]


@pytest.fixture
def plugins() -> Plugins:
    return Plugins()


@pytest.fixture
def history(sessionmaker, plugins) -> ConversationHistory:
    return ConversationHistory(sessionmaker, Transcripts(sessionmaker), plugins_of=plugins,
                               timezone=ZoneInfo("Asia/Shanghai"))


async def talk(sessionmaker, ws: str, title: str, *turns: tuple[str, str], user: str = "alice",
               at: datetime = datetime(2026, 12, 10, 2, tzinfo=UTC), **extra) -> str:
    cid = "c_" + uuid.uuid4().hex
    async with sessionmaker() as session:
        session.add(Conversation(id=cid, workspace_id=ws, user_id=user, title=title, **extra))
        await session.flush()
        for turn, (question, answer) in enumerate(turns, start=1):
            session.add(RunSummary(conversation_id=cid, turn=turn, workspace_id=ws, user_id=user, question=question,
                                   answer=answer, status="completed", started_at=at))
            for offset, (kind, data) in enumerate((
                    ("turn/start", {"turn": turn}),
                    # 真实的日志里用户的话不带轮次；宿主注入的说明也是 user/message
                    ("user/message", {"source": {"kind": "time-context"}, "content": [{"type": "text", "text": "现在几点"}]}),
                    ("user/message", {"source": {"kind": "user"},
                                      "content": [{"type": "text", "text": question}]}),
                    ("assistant/message", {"turn": turn, "message": {"content": [{"type": "text", "text": answer}]}}),
                    ("turn/end", {"turn": turn, "reason": {"kind": "completed"}}))):
                seq = turn * 100 + offset
                session.add(RunEvent(conversation_id=cid, seq=seq, workspace_id=ws, host_epoch="e", host_cursor=seq,
                                     kind="session/event", data={"type": kind, "data": data}))
        await session.commit()
    return cid


async def test_finds_only_my_own_earlier_conversations(sessionmaker, ws, history):
    now = await talk(sessionmaker, ws, "现在这段", ("供应商合同上次怎么定的", ""))
    mine = await talk(sessionmaker, ws, "采购", ("供应商 A 的合同怎么定", "账期定 60 天"), ("再改改", "改成 45 天"))
    await talk(sessionmaker, ws, "别人的", ("供应商合同", "保密"), user="bob")
    await talk(sessionmaker, ws, "后台", ("供应商合同", "评测"), background=True)
    await talk(sessionmaker, "ws_other", "别的空间", ("供应商合同", "另一个空间"))
    found = await history.search(ToolContext(ws, now, "alice"), {"query": "合同 供应商"})
    assert found.count("conversation_id:") == 1 and mine in found
    assert "第 1 轮" in found and "账期定 60 天" in found and "2026-12-10 10:00" in found, "时间按部署时区"
    assert "没有找到" in await history.search(ToolContext(ws, now, "alice"), {"query": "合同 不存在的词"})
    assert "没有找到" in await history.search(ToolContext(ws, now, "alice"), {"query": "%"}), "通配符当普通字"


async def test_dates_include_the_whole_local_day(sessionmaker, ws, history):
    ctx = ToolContext(ws, "c_now", "alice")
    # 北京时间 12-10 23:30
    await talk(sessionmaker, ws, "晚上聊的", ("问", "答"), at=datetime(2026, 12, 10, 15, 30, tzinfo=UTC))
    assert "晚上聊的" in await history.search(ctx, {"since": "2026-12-10", "until": "2026-12-10"})
    assert "没有找到" in await history.search(ctx, {"since": "2026-12-11"})
    assert "没有找到" in await history.search(ctx, {"until": "2026-12-09"})
    with pytest.raises(ToolFailure, match="since"):
        await history.search(ctx, {"since": "上周"})


async def test_more_than_a_page_is_said(sessionmaker, ws, history):
    for index in range(11):
        await talk(sessionmaker, ws, f"周报 {index}", ("写周报", "好"))
    found = await history.search(ToolContext(ws, "c_now", "alice"), {"query": "周报"})
    assert found.count("conversation_id:") == 10 and "还有更多" in found


async def test_reads_from_a_turn_and_says_where_to_go_on(sessionmaker, ws, history):
    ctx = ToolContext(ws, "c_now", "alice")
    cid = await talk(sessionmaker, ws, "长对话", *((f"问题{i}", f"回答{i}" + "字" * 1900) for i in range(1, 13)))
    text = await history.read(ctx, {"conversation_id": cid, "turn": 3})
    assert text.startswith("【第 3 轮】\n用户：问题3\n回答：回答3") and "问题2" not in text
    assert "turn=11" in text and "问题11" not in text
    assert "问题11" in await history.read(ctx, {"conversation_id": cid, "turn": 11})
    with pytest.raises(ToolFailure, match="没有内容"):
        await history.read(ctx, {"conversation_id": cid, "turn": 99})
    with pytest.raises(ToolFailure, match="没有这段对话"):
        await history.read(ToolContext(ws, "c_now", "bob"), {"conversation_id": cid})


async def test_an_early_turn_of_a_very_long_conversation_is_still_readable(sessionmaker, ws, plugins):
    cid = await talk(sessionmaker, ws, "很长", *((f"问题{i}", "好") for i in range(1, 9)))
    said = await Transcripts(sessionmaker, max_frames=8).said(ws, cid, "alice", 2)
    assert [(e.turn, e.role, e.text) for e in said.entries] == [(2, "user", "问题2"), (2, "assistant", "好")]
    assert said.next_turn == 3


async def test_a_question_written_before_its_turn_started_belongs_to_that_turn(sessionmaker, ws):
    """两轮之间记下的用户消息归后一轮；上一轮崩溃没记到结束时，它的内容不混进来。"""
    cid = await talk(sessionmaker, ws, "交错")
    frames = [("turn/start", {"turn": 1}), ("assistant/message", {"turn": 1, "message": {"content": [{"type": "text", "text": "答1"}]}}),
              ("turn/end", {"turn": 1}), ("user/message", {"source": {"kind": "user"}, "content": "问2"}),
              ("turn/start", {"turn": 2}), ("user/message", {"source": {"kind": "user"}, "content": "补充2"}),
              ("turn/start", {"turn": 3}), ("user/message", {"source": {"kind": "user"}, "content": "问3"})]
    async with sessionmaker() as session:
        for seq, (kind, data) in enumerate(frames, start=1):
            session.add(RunEvent(conversation_id=cid, seq=seq, workspace_id=ws, host_epoch="e", host_cursor=seq,
                                 kind="session/event", data={"type": kind, "data": data}))
        await session.commit()
    read = Transcripts(sessionmaker)
    assert [(e.turn, e.text) for e in (await read.said(ws, cid, "alice", 2)).entries] == [(2, "问2"), (2, "补充2"), (3, "问3")]
    assert [(e.turn, e.text) for e in (await read.said(ws, cid, "alice", 3)).entries] == [(3, "问3")]
    assert (await read.said(ws, cid, "alice", 4)).entries == ()


async def test_only_my_own_pages_get_it_and_the_switch_works_at_once(sessionmaker, ws, history, plugins):
    async def names(cid: str, user: str = "alice") -> list[str]:
        return [t.tool.spec.name for t in history_tools(history) if await t.available(ToolContext(ws, cid, user))]

    web = await talk(sessionmaker, ws, "网页")
    local = await talk(sessionmaker, ws, "本机", source="device")
    robot = await talk(sessionmaker, ws, "机器人", channel_id="ch_1", source="feishu")
    evaluation = await talk(sessionmaker, ws, "评测", background=True)
    assert await names(web) == await names(local) == ["conversation_search", "conversation_read"]
    assert plugins.asked == [False, False, True, True], "本机对话按本机那一端问"
    assert await names(robot) == await names(evaluation) == await names(web, "bob") == []
    plugins.keys = ()
    assert await names(web) == []


async def steps(sessionmaker, ws: str, cid: str, turn: int, start: int, *texts: str) -> None:
    """往一轮里补助手中间说的话（智能体一轮分好几步，每步一条）。"""
    async with sessionmaker() as session:
        for seq, text in enumerate(texts, start=start):
            session.add(RunEvent(conversation_id=cid, seq=seq, workspace_id=ws, host_epoch="e", host_cursor=seq,
                                 kind="session/event", data={"type": "assistant/message", "data": {
                                     "turn": turn, "message": {"content": [{"type": "text", "text": text}]}}}))
        await session.commit()


async def test_one_very_long_turn_keeps_the_question_and_the_conclusion(sessionmaker, ws, history):
    cid = await talk(sessionmaker, ws, "一轮很长", ("帮我查", "开始"))
    await steps(sessionmaker, ws, cid, 1, 110, *("过程" * 900 for _ in range(30)), "结论在这里")
    text = await history.read(ToolContext(ws, "c_now", "alice"), {"conversation_id": cid})
    assert len(text) < 17_000 and "用户：帮我查" in text and text.endswith("结论在这里") and "省略" in text


async def test_running_into_the_frame_limit_is_said(sessionmaker, ws, plugins):
    ctx = ToolContext(ws, "c_now", "alice")
    short = ConversationHistory(sessionmaker, Transcripts(sessionmaker, max_frames=10), plugins_of=plugins,
                                timezone=ZoneInfo("Asia/Shanghai"))
    cid = await talk(sessionmaker, ws, "轮次多", *((f"问题{i}", "好") for i in range(1, 6)))
    text = await short.read(ctx, {"conversation_id": cid})
    assert "问题2" in text and "问题3" not in text and "turn=3" in text, "没取全的那一轮留到下一次"
    one = await talk(sessionmaker, ws, "一轮记录很多", ("问", "答"))
    await steps(sessionmaker, ws, one, 1, 110, *("步骤" for _ in range(20)))
    assert "turn=2" in await short.read(ctx, {"conversation_id": one})
