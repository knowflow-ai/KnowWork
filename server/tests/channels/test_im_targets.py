"""IM 机器人挂对象（把专家发布到 IM；channels/targets.py，扩展登记的，例如专家）：

- 管理：企业微信、飞书、钉钉渠道也能挂，存对象的回答方式，渠道账号的授权跟着对象能查的资料；不认人时对象一样资料都没选
  不让挂（所有人都用机器人的身份查，什么都查不到）；认人时可以挂；
- 收消息：新开的会话挂到对象上（私聊认出的人挂在本人名下，群聊、不认人挂在渠道账号名下），按对象的回答方式发；
  认人的渠道挂的对象没有能给渠道账号查的资料时只开私聊，群聊回一句；
- 对象改了：授权跟着同步；删了：授权收回、机器人回一句不再作答，不建会话；
- 挂上失败：这一条不答、不记对话位置，下一条另起；挂了对象的渠道开的会话，对象自己没认领时什么都不给查（web.py 的对话范围）。"""

from dataclasses import replace

import pytest

from knowwork_server.channels.admin import Invalid
from knowwork_server.db.base import in_workspace

from .conftest import FakeConnection, answer, make_channel
from .test_people import member_channel, person
from .test_people import message as member_message
from .test_service import message, sessions
from .test_web_targets import EXPERT, grants_of

pytestmark = pytest.mark.anyio

BARE = replace(EXPERT, id="bare", name="周报助手", answer_mode="quick", resources=("skill:周报",))


async def test_im_bots_answer_as_the_expert(env):
    env.experts.items["ex1"] = EXPERT
    channel = await make_channel(env, target="expert:ex1")
    settings = channel.settings
    assert (settings["target"], settings["answer_mode"], settings["bases"], settings["resources"]) == \
        ("expert:ex1", "numbers", [], [])
    assert await grants_of(env, channel.id) == [("data_source:ds1", "use"), ("knowledge_base:builtin.kb1", "use")]
    env.conversations.scripts = [answer(1, "上月营收 1200 万。"), answer(1, "群里的回答")]
    connection = FakeConnection()
    await env.channels.service.handle(message(channel, "上月营收是多少"), connection)
    await env.channels.service.handle(message(channel, "本季度呢", user="lisi", group="chat-1"), connection)
    private, group = (created[0] for created in env.conversations.created)
    # 不认人：私聊、群聊都用渠道账号，会话挂到专家上，按专家的回答方式发
    assert env.experts.attached == [(private.id, "ex1", channel.id), (group.id, "ex1", channel.id)]
    assert [turn.answer_mode for _, turn, _ in env.conversations.sent] == ["numbers", "numbers"]
    assert [stream.final for stream in connection.streams] == ["上月营收 1200 万。", "群里的回答"]
    view = next(item for item in await _views(env) if item.id == channel.id)
    assert view.target == {"ref": "expert:ex1", "label": "专家", "name": "经营分析"}


async def test_saving_checks_the_expert_resources(env):
    env.experts.items["bare"] = BARE
    # 不认人：所有人都用机器人的身份查，专家一样渠道管的资料都没选就什么都查不到
    with pytest.raises(Invalid, match="所有人都用机器人自己的身份查"):
        await make_channel(env, target="expert:bare")
    with pytest.raises(Invalid, match="不在了"):
        await make_channel(env, target="expert:nope")
    # 认人：私聊按本人权限，可以挂
    channel = await member_channel(env, target="expert:bare")
    assert channel.settings["answer_mode"] == "quick"


async def test_recognized_people_ask_the_expert_privately_and_groups_use_the_bot(env):
    env.experts.items["ex1"] = EXPERT
    channel = await member_channel(env, target="expert:ex1")
    zhang = await person(env, "u-zhang", "zhangsan")
    await env.access.grant("boss", env.ws, f"user:{zhang}", "data_source:ds1", "use")  # 他自己能用问数
    env.conversations.scripts = [answer(1, "你负责的客户回款 300 万。"), answer(1, "群里的回答")]
    connection = FakeConnection()
    await env.channels.service.handle(member_message(channel, "我这季度回款多少"), connection)
    await env.channels.service.handle(member_message(channel, "项目进度", user="lisi", group="chat-1"), connection)
    private, group = (created[0] for created in env.conversations.created)
    assert (private.user_id, group.user_id) == (zhang, channel.id)
    assert env.experts.attached == [(private.id, "ex1", zhang), (group.id, "ex1", channel.id)]


async def test_member_bots_without_expert_resources_only_answer_privately(env):
    env.experts.items["bare"] = BARE
    channel = await member_channel(env, target="expert:bare")
    await person(env, "u-zhang", "zhangsan")
    env.conversations.scripts = [answer(1, "周报写好了。")]
    connection = FakeConnection()
    await env.channels.service.handle(member_message(channel, "帮我写周报", group="chat-1"), connection)
    assert connection.replies == ["这个机器人在群里没有可查的知识库。要按你自己的权限查，请私聊我。"]
    await env.channels.service.handle(member_message(channel, "帮我写周报"), connection)
    assert [stream.final for stream in connection.streams] == ["周报写好了。"]


async def test_a_deleted_expert_closes_the_bot(env):
    env.experts.items["ex1"] = EXPERT
    channel = await make_channel(env, target="expert:ex1")
    env.experts.items["ex1"] = replace(EXPERT, resources=("knowledge_base:builtin.kb2",), answer_mode="quick")
    await env.targets.changed(env.ws, "expert:ex1")
    assert await grants_of(env, channel.id) == [("knowledge_base:builtin.kb2", "use")]
    del env.experts.items["ex1"]
    await env.targets.changed(env.ws, "expert:ex1")
    assert await grants_of(env, channel.id) == []
    connection = FakeConnection()
    await env.channels.service.handle(message(channel), connection)
    assert connection.replies == ["这个机器人挂的专家已经不在了，请联系管理员。"]
    assert env.conversations.created == []


async def test_failed_attach_answers_nothing_and_the_scope_stays_empty(env, monkeypatch):
    env.experts.items["ex1"] = EXPERT
    channel = await make_channel(env, target="expert:ex1")

    async def broken(*args):
        raise RuntimeError("专家库连不上")

    monkeypatch.setattr(env.experts, "attach", broken)
    connection = FakeConnection()
    await env.channels.service.handle(message(channel, "上月营收是多少"), connection)
    assert connection.streams[0].final == "现在没法回答，请稍后再试。"
    assert env.conversations.sent == [] and await sessions(env, channel) == []
    # 没挂上的会话：什么都不给查，不退回渠道账号的授权
    [(orphan, _, _)] = env.conversations.created
    scope = await env.channels.web.scope(env.ws, orphan.id)
    assert scope is not None and scope.label == "经营分析"
    assert (scope.knowledge_bases, scope.resources, scope.skills, scope.mcp_servers) == ((), (), (), ())
    # 不挂对象的 IM 渠道照旧不管
    plain = await make_channel(env, answer_mode="quick")
    env.conversations.scripts = [answer(1, "好")]
    await env.channels.service.handle(message(plain, "你好"), FakeConnection())
    assert await env.channels.web.scope(env.ws, env.conversations.created[-1][0].id) is None


async def _views(env):
    with in_workspace(env.ws):
        return await env.channels.admin.channels("boss", env.ws)


