"""主动推回 IM（channels/push.py）：定时任务激活了从 IM 来的对话，跟着下一轮、答完推回那个对话位置（私聊推给人，
群里推回群）；长任务目标（goal）每轮的激活不推；不是从 IM 来的不推；渠道没连着的不推；IM 里认出的人问的那一轮跟太久，
回一句「答完会发到这里」，答完推一条「刚才的问题答完了」。"""

from dataclasses import dataclass, field

import pytest

from knowwork_server.channels.push import message_at
from knowwork_server.channels.store import Location
from knowwork_server.conversations.replay import Outgoing

from .conftest import FakeConnection, answer, make_channel, run
from .test_people import member_channel, person
from .test_people import message as member_message
from .test_service import message

pytestmark = pytest.mark.anyio


@dataclass
class Pushed(FakeConnection):
    pushed: list = field(default_factory=list)

    async def push(self, message, text):
        self.pushed.append((message.platform, message.chat_type, message.chat_id, message.external_id, text))


def connected(env, channel, connection):
    env.channels.pusher.bind(lambda channel_id: (connection, channel) if channel_id == channel.id else None)


async def started(env, channel, msg):
    """IM 里问过一句：这个对话位置有了会话。"""
    env.conversations.scripts = [answer(1, "好的")]
    await env.channels.service.handle(msg, FakeConnection())
    return env.conversations.created[-1][0]


async def test_scheduled_answers_are_pushed_back_to_the_chat(env):
    channel = await make_channel(env, answer_mode="quick")
    private = await started(env, channel, message(channel, "每周一早上发我一份周报"))
    group = await started(env, channel, message(channel, "每天下班前提醒大家填日报", user="lisi", group="chat-9"))
    connection = Pushed()
    connected(env, channel, connection)
    env.conversations.scripts = [answer(2, "本周销售额 100 万[1]。"), answer(2, "请大家填日报。")]
    env.channels.pusher.after_activation(env.ws, private.id, "schedule")
    await env.channels.pusher.drain()
    env.channels.pusher.after_activation(env.ws, group.id, "schedule")
    await env.channels.pusher.drain()
    assert connection.pushed == [("wecom", "direct", "", "zhangsan", "本周销售额 100 万。"),
                                 ("wecom", "group", "chat-9", "lisi", "请大家填日报。")]


async def test_what_is_not_pushed(env):
    channel = await make_channel(env, answer_mode="quick")
    conversation = await started(env, channel, message(channel, "每周一早上发我一份周报"))
    connection = Pushed()
    env.conversations.scripts = [answer(2, "第二轮")]
    # 长任务目标每做一轮也来激活：不推
    env.channels.pusher.after_activation(env.ws, conversation.id, "goal")
    # 不是从 IM 来的对话：不推
    env.channels.pusher.after_activation(env.ws, "c_web_only", "schedule")
    await env.channels.pusher.drain()
    assert len(env.conversations.scripts) == 1, "都没去跟"
    # 渠道没连着：跟完了也推不出去，只记日志
    env.channels.pusher.after_activation(env.ws, conversation.id, "schedule")
    await env.channels.pusher.drain()
    assert connection.pushed == []
    # 这个对话位置另起了新会话：旧对话的定时任务不再推
    await env.channels.service.handle(message(channel, "新会话"), FakeConnection())
    connected(env, channel, connection)
    env.conversations.scripts = [answer(3, "第三轮")]
    env.channels.pusher.after_activation(env.ws, conversation.id, "schedule")
    await env.channels.pusher.drain()
    assert connection.pushed == []


async def test_long_answers_in_private_chats_are_pushed_when_done(env):
    channel = await member_channel(env)
    await person(env, "u-zhang", "zhangsan")
    env.channels.service._answer_timeout = 0.05
    connection = Pushed()
    connected(env, channel, connection)
    env.conversations.scripts = [
        [*run(1, ("item.completed", {"kind": "message", "data": {"role": "assistant", "text": "我先查一下"}})),
         Outgoing(sse_id=None, type="hang", payload={})],
        # 后台接着跟：从这一轮开头重放，跟到它结束
        answer(1, "查完了，一共 3 份合同。"),
    ]
    await env.channels.service.handle(member_message(channel, "帮我把所有合同过一遍"), connection)
    assert "答完会发到这里" in connection.streams[0].final
    await env.channels.pusher.drain()
    assert connection.pushed == [("wecom", "direct", "", "zhangsan", "刚才的问题答完了：\n\n查完了，一共 3 份合同。")]
    assert env.conversations.cancelled == []  # 认出的人的会话不停


def test_message_at_reads_the_session_key():
    from types import SimpleNamespace
    channel = SimpleNamespace(id="ch1", workspace_id="ws", platform="feishu")
    direct = message_at(channel, Location("ch1", "dm:ou_123", "u1"))
    assert (direct.chat_type, direct.chat_id, direct.external_id) == ("direct", "", "ou_123")
    group = message_at(channel, Location("ch1", "group:oc_9:ou_123", "ch1"))
    assert (group.platform, group.chat_type, group.chat_id, group.external_id) == ("feishu", "group", "oc_9", "ou_123")
