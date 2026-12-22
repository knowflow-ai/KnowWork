"""对话过程的只读摘录（conversations/transcripts.py）：从运行日志里只挑用户亲自发的话、助手回答、工具调用与结果、技能加载，
按先后给出；按条截断、遮掉像凭据的片段；只给会话的主人；条数有上限时留最近的。"""

import uuid

import pytest

from knowwork_server.conversations.models import Conversation, RunEvent
from knowwork_server.conversations.transcripts import TranscriptNotFound, Transcripts

pytestmark = pytest.mark.anyio
WS = "ws_tr"


def session_event(kind: str, data: dict) -> tuple[str, dict]:
    return "session/event", {"type": kind, "time": 1793025165294, "data": data}


def user(text: str, source: str = "user") -> dict:
    return {"turn": 1, "role": "user", "source": {"kind": source}, "content": [{"type": "text", "text": text}]}


def result(call_id: str, text: str, *, failed: bool = False) -> dict:
    return {"turn": 1, "message": {"toolCallId": call_id, "isError": failed, "content": [{"type": "text", "text": text}]}}


@pytest.fixture
async def conversation(sessionmaker):
    row = Conversation(id="c_" + uuid.uuid4().hex, workspace_id=WS, user_id="alice", title="排查")
    async with sessionmaker() as session:
        session.add(row)
        await session.commit()
    return row.id


async def write(sessionmaker, cid: str, *frames: tuple[str, dict]) -> None:
    async with sessionmaker() as session:
        for seq, (kind, data) in enumerate(frames, start=1):
            session.add(RunEvent(conversation_id=cid, seq=seq, workspace_id=WS, host_epoch="e1", host_cursor=seq,
                                 kind=kind, data=data))
        await session.commit()


async def test_only_what_matters_for_looking_back_comes_out_in_order(sessionmaker, conversation):
    await write(sessionmaker, conversation,
                session_event("turn/start", {"turn": 1}),
                session_event("user/message", user("3 号泵振动大，以前遇到过吗")),
                session_event("user/message", user("<runtime>当前时间</runtime>", "runtime-context")),
                ("skill/loaded", {"skill": "设备排障", "mode": "model"}),
                session_event("tool/call", {"turn": 1, "callId": "t1", "name": "knowledge_search",
                                            "arguments": {"query": "给水泵 振动"}}),
                session_event("tool/result", result("t1", "找到两次机封磨损")),
                session_event("tool/call", {"turn": 1, "callId": "t2", "name": "bash", "arguments": "ls /nope"}),
                session_event("tool/result", result("t2", "没有这个目录", failed=True)),
                session_event("assistant/message", {"turn": 1, "message": {
                    "content": [{"type": "thinking", "text": "想一想"}, {"type": "text", "text": "多半是机封老化"}]}}),
                session_event("turn/end", {"turn": 1, "reason": {"kind": "completed"}}))
    entries = await Transcripts(sessionmaker).read(WS, conversation, "alice")
    assert [(e.role, e.name, e.text, e.failed) for e in entries] == [
        ("user", "", "3 号泵振动大，以前遇到过吗", False),
        ("skill", "设备排障", "model", False),
        ("tool_call", "knowledge_search", '{"query": "给水泵 振动"}', False),
        ("tool_result", "knowledge_search", "找到两次机封磨损", False),
        ("tool_call", "bash", "ls /nope", False),
        ("tool_result", "bash", "没有这个目录", True),
        ("assistant", "", "多半是机封老化", False),
    ], "宿主注入的运行时上下文不算用户的话，思考不算回答；工具结果带上是哪个工具的"
    assert entries[0].turn == 1 and entries[0].seq == 2


async def test_long_text_is_cut_and_secrets_are_hidden(sessionmaker, conversation):
    await write(sessionmaker, conversation,
                session_event("user/message", user("我的密钥是 sk-abcdef1234567890，帮我调接口")),
                session_event("tool/call", {"turn": 1, "callId": "t1", "name": "http",
                                            "arguments": {"url": "https://x", "api_key": "plain-value",
                                                          "headers": {"Authorization": "Bearer abc.def"}}}),
                session_event("tool/result", result("t1", "好" * 5000)))
    entries = await Transcripts(sessionmaker, result_limit=100).read(WS, conversation, "alice")
    assert "sk-abcdef1234567890" not in entries[0].text and "[已脱敏]" in entries[0].text
    assert "plain-value" not in entries[1].text and "abc.def" not in entries[1].text, "键名像凭据的值、值像令牌的都遮掉"
    assert entries[2].text.startswith("好" * 100) and entries[2].text.endswith("（截断）")
    assert len(entries[2].text) < 120


async def test_only_the_owner_can_read_it(sessionmaker, conversation):
    await write(sessionmaker, conversation, session_event("user/message", user("你好")))
    transcripts = Transcripts(sessionmaker)
    with pytest.raises(TranscriptNotFound):
        await transcripts.read(WS, conversation, "bob")
    with pytest.raises(TranscriptNotFound):
        await transcripts.read("ws_other", conversation, "alice")
    with pytest.raises(TranscriptNotFound):
        await transcripts.read(WS, "c_missing", "alice")


async def test_a_long_conversation_keeps_the_most_recent_frames(sessionmaker, conversation):
    await write(sessionmaker, conversation, *(session_event("user/message", user(f"第 {i} 句")) for i in range(10)))
    entries = await Transcripts(sessionmaker, max_frames=3).read(WS, conversation, "alice")
    assert [e.text for e in entries] == ["第 7 句", "第 8 句", "第 9 句"]
