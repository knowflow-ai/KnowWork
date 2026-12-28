"""每轮重算运行配置：版本变了就以新策略恢复宿主会话；权限收回后下一轮工具不可见、执行被拒。"""

import asyncio

import pytest

import knowwork_server.tools.models  # noqa: F401
from knowwork_server.conversations.listeners import Broadcaster
from knowwork_server.conversations.models import RunEvent
from knowwork_server.conversations.pump import EventPump, PumpTimings
from knowwork_server.conversations.replay import EventFeed
from knowwork_server.conversations.service import ConversationService
from knowwork_server.conversations.tool_credentials import ToolCredentials
from knowwork_server.conversations.turn_context import TurnContextHook, TurnContextRequest
from knowwork_server.conversations.turn_state import TurnStateHook
from knowwork_server.conversations.writer import BatchWriter
from knowwork_server.kernel.contract import (
    KernelError,
    KnowledgeCatalog,
    KnowledgeEntry,
    SessionNotFound,
    TurnContext,
    TurnInput,
)
from knowwork_server.kernel.wire import turn_body
from knowwork_server.profile.clearance import AuthorizedToolRegistry, ToolClearance
from knowwork_server.profile.errors import ProfileUnavailable
from knowwork_server.profile.facts import IM_TOOLS
from knowwork_server.profile.snapshot import NO_SELECTION, PinnedScope, TurnSelection
from knowwork_server.tools import build_tool_service
from knowwork_server.tools.service import ExecuteRequest, ToolAccessError

from .fakes import FakeKernel
from .profile_support import WS, Grants, ensure_profile_tables, registry, skill

pytestmark = pytest.mark.anyio
USER = "ed"


class Skills:
    async def for_session(self, workspace_id, user_id, *, named=()):
        return (skill("weekly-report"),)


class Models:
    async def capabilities_of(self, workspace_id, alias=None):
        return frozenset({"chat", "vision"})  # 能看图：本文件只关心授权收窄，看图工具的收窄见 test_profile_facts


class Admin:
    async def queryable(self, actor, workspace_id):
        return []


async def editor(user_id, workspace_id):
    return "editor"


@pytest.fixture
async def db(sessionmaker):
    return await ensure_profile_tables(sessionmaker)


class Env:
    def __init__(self, sessionmaker, kernel=None, knowledge_catalog=None, turn_context=None, turn_state=None):
        from knowwork_server.profile.assembly import build_profiles

        self.kernel = kernel or FakeKernel()
        self.grants = Grants({USER: "editor"})
        clearance = ToolClearance(self.grants, builtin=frozenset({"kw_now"}))
        self.registry = AuthorizedToolRegistry(registry(), clearance)
        self.tools = build_tool_service("m" * 40, sessionmaker, registry=self.registry)
        self.profiles = build_profiles(sessionmaker, self.registry, clearance, skills=Skills(), models=Models(),
                                       knowledge=Admin(), role_of=editor)

        async def issue(conversation):
            return await self.tools.issue_session_token(conversation.workspace_id, conversation.id,
                                                        user_id=conversation.user_id)

        writer, broadcaster = BatchWriter(sessionmaker), Broadcaster()
        self.pump = EventPump(self.kernel, sessionmaker, writer, broadcaster, timings=PumpTimings(idle_timeout=0.2))
        self.service = ConversationService(self.kernel, sessionmaker, self.pump,
                                           EventFeed(sessionmaker, writer, broadcaster, self.pump.produced_upto),
                                           tool_credentials=ToolCredentials(self.kernel, issue),
                                           profiles=self.profiles, knowledge_catalog=knowledge_catalog,
                                           turn_context=turn_context, turn_state=turn_state,
                                           resume_retry_delays=(0.01,))

    def deny(self, index=-1):
        return set(self.kernel.opened[index].policy.deny)

    def claims(self, index=-1):
        return self.tools.verify(self.kernel.opened[index].tools_token)


async def test_create_opens_with_compiled_deny_and_records_version(db):
    env = Env(db)
    conversation = await env.service.create(workspace_id=WS, user_id=USER)
    assert env.deny() == {"crm_write", "erp_read", *IM_TOOLS}
    assert await env.profiles.bound_version(conversation) == (await env.profiles.compile(conversation)).version
    await env.pump.close()


async def test_unchanged_profile_does_not_reopen(db):
    env = Env(db)
    conversation = await env.service.create(workspace_id=WS, user_id=USER)
    await env.service.send(conversation, TurnInput(text="一"))
    await env.service.send(conversation, TurnInput(text="二"))
    assert len(env.kernel.opened) == 1 and env.kernel.disposed == []
    await env.pump.close()


async def test_grant_then_revoke_reopens_each_time(db):
    env = Env(db)
    conversation = await env.service.create(workspace_id=WS, user_id=USER)
    env.grants.grant(USER, "tool:crm_write")
    await env.service.send(conversation, TurnInput(text="写台账"))
    assert env.kernel.disposed == [conversation.id]
    assert env.kernel.opened[-1].resume is True
    assert "crm_write" not in env.deny() and "crm_write" in env.claims().tools
    granted_claims = env.claims()

    env.grants.revoke(USER, "tool:crm_write")
    await env.service.send(conversation, TurnInput(text="再写一次"))
    assert len(env.kernel.disposed) == 2 and len(env.kernel.opened) == 3
    assert "crm_write" in env.deny(), "权限收回后下一轮宿主应收窄该工具"
    assert "crm_write" not in env.claims().tools
    with pytest.raises(ToolAccessError) as denied:
        await env.tools.execute(granted_claims, ExecuteRequest(tool_name="crm_write", arguments={"q": "x"},
                                                               agent_session_id=conversation.id,
                                                               call_key=f"{conversation.id}:call-1"))
    assert denied.value.code == "tool_not_available", "旧令牌在执行时也要按当前授权被拒"
    await env.pump.close()


async def test_selection_change_rebinds_without_reopening(db):
    env = Env(db)
    conversation = await env.service.create(workspace_id=WS, user_id=USER)
    first = await env.profiles.bound_version(conversation)
    await env.service.send(conversation, TurnInput(text="用周报技能"), TurnSelection(skills=("weekly-report",)))
    assert len(env.kernel.opened) == 1 and await env.profiles.bound_version(conversation) != first
    await env.service.send(conversation, TurnInput(text="还是周报"), TurnSelection(skills=("weekly-report",)))
    assert len(env.kernel.opened) == 1
    await env.pump.close()


async def test_lost_host_session_resumes_with_current_profile(db):
    env = Env(db)
    conversation = await env.service.create(workspace_id=WS, user_id=USER)
    env.kernel.send_effects = [SessionNotFound("session_not_found", "x", 404)]
    await env.service.send(conversation, TurnInput(text="宿主重启后"))
    assert [s.resume for s in env.kernel.opened] == [False, True]
    assert env.deny() == {"crm_write", "erp_read", *IM_TOOLS}
    await env.pump.close()


async def test_reopen_failure_does_not_record_new_version(db):
    env = Env(db)
    conversation = await env.service.create(workspace_id=WS, user_id=USER)
    old = await env.profiles.bound_version(conversation)
    env.grants.grant(USER, "tool:erp_read")
    env.kernel.open_effects = [OSError("host down")]
    with pytest.raises(OSError):
        await env.service.send(conversation, TurnInput(text="x"))
    assert await env.profiles.bound_version(conversation) == old
    await env.service.send(conversation, TurnInput(text="再试"))
    assert "erp_read" not in env.deny()
    assert await env.profiles.bound_version(conversation) != old
    await env.pump.close()


# DSH 第一轮跑起来才写会话记录：一轮都没开始过的会话「接着记录」打开时宿主报 session_open_failed
NOTHING_PERSISTED = KernelError("session_open_failed", "会话打开失败，详情见宿主日志", 400)
SKILL = TurnSelection(skills=("weekly-report",))


async def test_first_message_that_changes_the_profile_opens_fresh_when_nothing_was_persisted(db):
    """建会话后、第一条消息前宿主相关的配置变了（例如刚授了一个工具），要重开；宿主那边还没有记录，
    「接着记录」打不开，改成新开（2026-10-26 新会话第一条带 @ 必然报「运行时暂时不可用」）。"""
    env = Env(db)
    conversation = await env.service.create(workspace_id=WS, user_id=USER)
    env.grants.grant(USER, "tool:erp_read")
    env.kernel.open_effects = [NOTHING_PERSISTED]
    await env.service.send(conversation, TurnInput(text="查一下 ERP"))
    assert [s.resume for s in env.kernel.opened] == [False, False]
    assert env.kernel.sent[-1].text == "查一下 ERP"
    assert await env.profiles.bound_version(conversation) == (await env.profiles.compile(conversation)).version
    await env.pump.close()


async def test_a_conversation_with_turns_is_never_silently_reopened_fresh(db):
    """跑过回合的会话打不开时照旧报错：新开会丢掉前面的上下文，不能悄悄这么做。"""
    env = Env(db)
    conversation = await env.service.create(workspace_id=WS, user_id=USER)
    async with db() as session:
        session.add(RunEvent(conversation_id=conversation.id, seq=1, workspace_id=WS, host_epoch="e1", host_cursor=1,
                             kind="session/event", data={"type": "turn/start", "data": {"turn": 1}}))
        await session.commit()
    env.grants.grant(USER, "tool:erp_read")
    env.kernel.open_effects = [NOTHING_PERSISTED]
    with pytest.raises(KernelError):
        await env.service.send(conversation, TurnInput(text="查一下 ERP"))
    assert [s.resume for s in env.kernel.opened] == [False]
    await env.pump.close()


async def test_host_restart_before_the_first_message_opens_fresh(db):
    env = Env(db)
    conversation = await env.service.create(workspace_id=WS, user_id=USER)
    env.kernel.send_effects = [SessionNotFound("session_not_found", "x", 404)]
    env.kernel.open_effects = [NOTHING_PERSISTED]
    await env.service.send(conversation, TurnInput(text="宿主刚重启"))
    assert [s.resume for s in env.kernel.opened] == [False, False]
    assert env.kernel.sent[-1].text == "宿主刚重启"
    await env.pump.close()


async def test_creating_with_the_first_selection_does_not_reopen(db):
    """建会话时就带上第一条消息的选择：第一条发出去不用先释放再重开。"""
    env = Env(db)
    conversation = await env.service.create(workspace_id=WS, user_id=USER, selection=SKILL)
    await env.service.send(conversation, TurnInput(text="用周报技能"), SKILL)
    assert len(env.kernel.opened) == 1 and env.kernel.disposed == []
    await env.pump.close()


async def test_profile_unavailable_blocks_create_without_orphan(db):
    env = Env(db)

    async def broken(conversation, selection=None):
        raise ProfileUnavailable()

    env.profiles.compile = broken
    with pytest.raises(ProfileUnavailable):
        await env.service.create(workspace_id=WS, user_id="orphan-check")
    assert env.kernel.opened == []
    page = await env.service.list_page(workspace_id=WS, user_id="orphan-check")
    assert page.items == ()
    await env.pump.close()


async def test_selection_only_changes_rebind_without_reopening(db):
    """只是本轮选择变了（@ 文件、标签、知识库、技能，撤掉检索条件，或回到什么都不 @）：只改绑定，不释放宿主会话。
    释放会结束会话里还在跑的后台任务、结算待决的审批与提问；这些选择只在执行检索时从绑定读，宿主用不到。"""
    env = Env(db)
    conversation = await env.service.create(workspace_id=WS, user_id=USER)
    host = await env.profiles.bound_host_version(conversation)
    pinned = TurnSelection(pins=(PinnedScope(base="kb.kb1", documents=("d1",)),))
    dropped = TurnSelection(dropped_conditions=("部门 = 财务部",))
    for text, selection in (("@ 一个文件", pinned), ("什么都不 @", NO_SELECTION), ("撤掉一个条件", dropped),
                            ("@ 一个技能", SKILL), ("@ 一个知识库", TurnSelection(knowledge_bases=("kb.kb1",)))):
        await env.service.send(conversation, TurnInput(text=text), selection)
        bound = await env.profiles.bound(conversation)
        assert bound.version == (await env.profiles.compile(conversation, selection)).version, text
        assert await env.profiles.bound_host_version(conversation) == host, "「不再询问」的授权不因 @ 失效"
    assert len(env.kernel.opened) == 1 and env.kernel.disposed == []
    await env.service.send(conversation, TurnInput(text="又 @ 一个文件"), pinned)
    assert [(p.base, p.documents) for p in (await env.profiles.bound(conversation)).pins] == [("kb.kb1", ("d1",))]
    await env.pump.close()


async def test_host_facing_change_together_with_a_selection_still_reopens(db):
    env = Env(db)
    conversation = await env.service.create(workspace_id=WS, user_id=USER)
    host = await env.profiles.bound_host_version(conversation)
    env.grants.grant(USER, "tool:erp_read")
    await env.service.send(conversation, TurnInput(text="@ 一个技能，顺便刚授了工具"), SKILL)
    assert env.kernel.disposed == [conversation.id] and "erp_read" not in env.deny()
    assert await env.profiles.bound_host_version(conversation) != host
    await env.pump.close()


async def test_steer_does_not_reopen_mid_turn(db):
    env = Env(db)
    conversation = await env.service.create(workspace_id=WS, user_id=USER)
    env.grants.grant(USER, "tool:erp_read")
    await env.service.send(conversation, TurnInput(text="插一句", mode="steer"))
    assert env.kernel.disposed == [] and len(env.kernel.opened) == 1
    await env.service.send(conversation, TurnInput(text="下一轮"))
    assert "erp_read" not in env.deny()
    await env.pump.close()


CATALOG = KnowledgeCatalog(bases=(KnowledgeEntry(id="builtin.kb1", name="合同库"),))


async def test_each_turn_carries_the_knowledge_catalog(db):
    seen = []

    async def catalog(conversation, profile):
        seen.append(profile.version)
        return CATALOG

    env = Env(db, knowledge_catalog=catalog)
    conversation = await env.service.create(workspace_id=WS, user_id=USER)
    await env.service.send(conversation, TurnInput(text="查合同"))
    assert env.kernel.sent[-1].knowledge == CATALOG and len(seen) == 1
    await env.pump.close()


async def test_a_failing_or_slow_catalog_does_not_block_the_turn(db, monkeypatch):
    async def broken(conversation, profile):
        raise RuntimeError("知识源挂了")

    env = Env(db, knowledge_catalog=broken)
    conversation = await env.service.create(workspace_id=WS, user_id=USER)
    await env.service.send(conversation, TurnInput(text="查合同"))
    assert env.kernel.sent[-1].knowledge is None, "没算出来就不带，宿主沿用上一轮的"
    await env.pump.close()

    async def slow(conversation, profile):
        await asyncio.sleep(5)
        return CATALOG

    monkeypatch.setattr("knowwork_server.conversations.service.CATALOG_TIMEOUT", 0.05)
    env = Env(db, knowledge_catalog=slow)
    conversation = await env.service.create(workspace_id=WS, user_id=USER)
    await env.service.send(conversation, TurnInput(text="查合同"))
    assert env.kernel.sent[-1].knowledge is None
    await env.pump.close()


async def test_turns_carry_the_extension_context_only_when_one_is_provided(db):
    """扩展登记了提供者才带（问的是这一轮的人与提问）；没登记时和没有这个功能一样；插话进的是正在跑的一轮，不另算。"""
    asked = []

    async def memory(request):
        asked.append((request.user_id, request.text, request.answer_mode, request.preset))
        return TurnContext(standing="你的记忆：回答用表格", turn="相关：A 项目 11 月 15 日截标")

    env = Env(db)
    conversation = await env.service.create(workspace_id=WS, user_id=USER)
    await env.service.send(conversation, TurnInput(text="查合同"))
    assert env.kernel.sent[-1].context is None
    await env.pump.close()

    hook = TurnContextHook()
    hook.add(memory)
    env = Env(db, turn_context=hook)
    conversation = await env.service.create(workspace_id=WS, user_id=USER)
    await env.service.send(conversation, TurnInput(text="招标还剩几天", answer_mode="quick"))
    assert env.kernel.sent[-1].context == TurnContext(standing="你的记忆：回答用表格", turn="相关：A 项目 11 月 15 日截标")
    await env.service.send(conversation, TurnInput(text="补充一句", mode="steer"))
    assert env.kernel.sent[-1].context is None and asked == [(USER, "招标还剩几天", "quick", "")]
    # 扩展按会话预设判断只给某种对话补的（例如只在某种预设的对话里给的规矩）
    preset = await env.service.create(workspace_id=WS, user_id=USER, preset="kw-demo")
    await env.service.send(preset, TurnInput(text="开始"))
    assert asked[-1] == (USER, "开始", "agent", "kw-demo")
    await env.pump.close()


async def test_turns_carry_extension_state_by_name_and_a_failing_provider_drops_only_its_own(db):
    """扩展给宿主插件的状态（turn_state.py）：按名字放进这一轮；出错、超时的只少它那一项；插话不另算；没登记时不带。"""
    asked = []

    async def office(request):
        asked.append((request.user_id, request.conversation_id, request.source, request.answer_mode))
        return {"documents": ["output/报告.docx"]}

    async def nothing(request):
        return None

    async def broken(request):
        raise RuntimeError("编辑器连不上")

    async def slow(request):
        await asyncio.sleep(5)
        return {"x": 1}

    env = Env(db)
    conversation = await env.service.create(workspace_id=WS, user_id=USER)
    await env.service.send(conversation, TurnInput(text="改一下"))
    assert env.kernel.sent[-1].extension_state is None
    await env.pump.close()

    hook = TurnStateHook(timeout=0.05)
    for name, provider in (("office", office), ("quiet", nothing), ("broken", broken), ("slow", slow)):
        hook.add(name, provider)
    with pytest.raises(ValueError):
        hook.add("office", office)
    with pytest.raises(ValueError):
        hook.add("Bad Name", office)
    env = Env(db, turn_state=hook)
    conversation = await env.service.create(workspace_id=WS, user_id=USER)
    await env.service.send(conversation, TurnInput(text="改一下"))
    sent = env.kernel.sent[-1]
    assert sent.extension_state == {"office": {"documents": ["output/报告.docx"]}}
    assert turn_body(sent)["extensionState"] == {"office": {"documents": ["output/报告.docx"]}}
    assert asked == [(USER, conversation.id, conversation.source, "agent")]
    await env.service.send(conversation, TurnInput(text="补一句", mode="steer"))
    assert env.kernel.sent[-1].extension_state is None and len(asked) == 1
    await env.pump.close()


def test_extension_state_names_and_size_are_checked():
    assert TurnInput(text="x", extension_state={"office": {"documents": []}}).extension_state is not None
    with pytest.raises(ValueError):
        TurnInput(text="x", extension_state={"Office": {}})
    with pytest.raises(ValueError):
        TurnInput(text="x", extension_state={"office": {"blob": "x" * 70_000}})


async def test_context_from_several_providers_joins_text_and_keeps_the_first_persona(db):
    """几个扩展各补一段：常驻与这一轮的按登记顺序拼；身份只能有一个，先登记的说了算。"""
    async def expert(request):
        return TurnContext(persona="你是专家「经营分析」")

    async def memory(request):
        return TurnContext(standing="你的记忆：回答用表格", persona="别的身份")

    hook = TurnContextHook()
    hook.add(expert)
    hook.add(memory)
    env = Env(db, turn_context=hook)
    conversation = await env.service.create(workspace_id=WS, user_id=USER)
    await env.service.send(conversation, TurnInput(text="你是谁"))
    assert env.kernel.sent[-1].context == TurnContext(standing="你的记忆：回答用表格", persona="你是专家「经营分析」")
    await env.pump.close()


async def test_the_platform_persona_is_used_unless_an_extension_sets_one(db):
    async def platform():
        return "你是「星河智能」"

    async def expert(request):
        return TurnContext(persona="你是专家「经营分析」" if request.text == "找专家" else "")

    hook = TurnContextHook(default_persona=platform)
    env = Env(db, turn_context=hook)
    conversation = await env.service.create(workspace_id=WS, user_id=USER)
    await env.service.send(conversation, TurnInput(text="你是谁"))
    assert env.kernel.sent[-1].context == TurnContext(persona="你是「星河智能」"), "没有扩展也带"
    hook.add(expert)
    await env.service.send(conversation, TurnInput(text="你是谁"))
    assert env.kernel.sent[-1].context.persona == "你是「星河智能」"
    await env.service.send(conversation, TurnInput(text="找专家"))
    assert env.kernel.sent[-1].context.persona == "你是专家「经营分析」"
    await env.pump.close()


async def test_a_failing_or_slow_context_provider_does_not_block_the_turn(db):
    async def broken(request):
        raise RuntimeError("记忆服务挂了")

    async def slow(request):
        await asyncio.sleep(5)
        return TurnContext(standing="x")

    async def fine(request):
        return TurnContext(standing="你的记忆：回答用表格")

    for provider, hook in ((broken, TurnContextHook()), (slow, TurnContextHook(timeout=0.05))):
        hook.add(fine)
        hook.add(provider)
        env = Env(db, turn_context=hook)
        conversation = await env.service.create(workspace_id=WS, user_id=USER)
        await env.service.send(conversation, TurnInput(text="查合同"))
        assert env.kernel.sent[-1].context is None, "有一个没算出来就整段不带，宿主沿用上一轮的常驻那段"
        await env.pump.close()


async def test_several_context_providers_join_in_order():
    async def memory(request):
        return TurnContext(standing="你的记忆：回答用表格", turn="相关：A 项目截标")

    async def examples(request):
        return TurnContext(turn="可信查询：上月华东的净收入")

    hook = TurnContextHook()
    hook.add(memory)
    hook.add(examples)
    joined = await hook.collect(TurnContextRequest(workspace_id=WS, user_id=USER, conversation_id="c1", text="查合同",
                                                   answer_mode="agent"))
    assert joined == TurnContext(standing="你的记忆：回答用表格", turn="相关：A 项目截标\n\n可信查询：上月华东的净收入")
