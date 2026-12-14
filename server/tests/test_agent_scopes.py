"""子会话范围（conversations/agent_scopes.py）：交集规则、只管子会话、失败关闭、工具服务派发前按它拒掉范围外的 MCP 工具。"""

import uuid

import httpx
import pytest
from fastapi import FastAPI

import knowwork_server.tools.models  # noqa: F401  注册表结构
from knowwork_server.conversations.agent_scopes import (
    AgentScope,
    AgentScopes,
    AgentScopeUnavailable,
    intersect_bases,
    mcp_server_of,
)
from knowwork_server.db.base import Base, make_engine, make_sessionmaker
from knowwork_server.tools import build_tool_service
from knowwork_server.tools.api import build_internal_router
from knowwork_server.tools.registry import BuiltinTool, StaticToolRegistry, ToolContext, ToolSpec

pytestmark = pytest.mark.anyio
MASTER = "m" * 40
PREFIX = "/internal/extensions/tools"
SCHEMA = {"type": "object", "properties": {"q": {"type": "string"}}, "required": ["q"], "additionalProperties": False}


def ctx(agent: str | None = "child-1") -> ToolContext:
    return ToolContext(workspace_id="ws1", session_id="s1", user_id="u1", agent_session_id=agent)


def test_intersect_bases_treats_source_wildcards_as_the_whole_source():
    assert intersect_bases(None, ("kb.a",)) == ("kb.a",)
    assert intersect_bases(("kb.a",), None) == ("kb.a",)
    assert intersect_bases(None, None) is None
    # 这一轮选了整个来源，子会话只给其中一个库：只剩那一个
    assert intersect_bases(("kb.*",), ("kb.a",)) == ("kb.a",)
    assert intersect_bases(("kb.a", "kb.b"), ("kb.*",)) == ("kb.a", "kb.b")
    # 没有重叠：什么都不剩（检索按「没有能查的库」处理，不是放开）
    assert intersect_bases(("kb.a",), ("other.x",)) == ()


def test_mcp_server_of_reads_the_server_part_of_the_public_name():
    from knowwork_server.conversations.agent_scopes import MCP_PREFIX
    from knowwork_server.tools.mcp.naming import PREFIX

    assert MCP_PREFIX == PREFIX
    assert mcp_server_of("mcp__crm__search") == "crm"
    assert mcp_server_of("mcp__ent_legal__lookup_case") == "ent_legal"
    assert mcp_server_of("knowledge_search") is None
    assert mcp_server_of("mcp__broken") is None


async def test_only_child_sessions_are_narrowed_and_the_first_provider_that_answers_wins():
    scopes = AgentScopes()
    assert not scopes and await scopes.of(ctx()) is None  # 没登记：和没有这个功能一样
    seen: list[tuple[str, str, str]] = []

    async def other(workspace_id: str, session_id: str, agent: str) -> AgentScope | None:
        seen.append((workspace_id, session_id, agent))
        return None  # 不归我管

    async def flows(_workspace_id: str, _session_id: str, agent: str) -> AgentScope | None:
        return AgentScope(knowledge_bases=("kb.a",)) if agent == "child-1" else None

    scopes.add(other)
    scopes.add(flows)
    assert await scopes.of(ctx()) == AgentScope(knowledge_bases=("kb.a",))
    assert seen == [("ws1", "s1", "child-1")]
    assert await scopes.of(ctx("child-2")) is None
    # 根会话自己发起的、没报发起方的都不问
    assert await scopes.of(ctx("s1")) is None
    assert await scopes.of(ctx(None)) is None
    assert len(seen) == 2


async def test_a_failing_provider_closes_the_call():
    scopes = AgentScopes()

    async def broken(*_args) -> AgentScope | None:
        raise RuntimeError("库连不上")

    scopes.add(broken)
    with pytest.raises(AgentScopeUnavailable):
        await scopes.of(ctx())
    reason = await scopes.denies_tool(ctx(), "mcp__crm__search")
    assert reason is not None and "没能确认" in reason
    assert await scopes.denies_tool(ctx(), "knowledge_search") is None  # 现在只管 MCP


class Counting:
    def __init__(self) -> None:
        self.calls = 0

    async def __call__(self, _ctx, arguments):
        self.calls += 1
        return f"查到：{arguments['q']}"


@pytest.fixture
async def gated(database_url):
    engine = make_engine(database_url)
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)
    crm, erp = Counting(), Counting()
    registry = StaticToolRegistry.of([BuiltinTool(ToolSpec("mcp__crm__search", "查客户", SCHEMA, "read"), crm),
                                      BuiltinTool(ToolSpec("mcp__erp__query", "查订单", SCHEMA, "read"), erp)])
    scopes = AgentScopes()

    async def member(_workspace_id: str, _session_id: str, agent: str) -> AgentScope | None:
        return AgentScope(mcp_servers=("erp",)) if agent == "child-1" else None

    scopes.add(member)
    service = build_tool_service(MASTER, make_sessionmaker(engine), registry=registry, gate=scopes.denies_tool)
    app = FastAPI()
    app.include_router(build_internal_router(service))
    client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://internal")
    session_id = f"conv-{uuid.uuid4().hex[:8]}"
    token = await service.issue_session_token("ws1", session_id, user_id="u1")
    yield {"client": client, "session_id": session_id, "token": token, "crm": crm, "erp": erp}
    await client.aclose()
    await engine.dispose()


def run(env, tool: str, agent: str, call_id: str):
    return env["client"].post(f"{PREFIX}/execute",
                              json={"toolName": tool, "arguments": {"q": "x"}, "agentSessionId": agent, "callId": call_id},
                              headers={"authorization": f"Bearer {env['token']}", "idempotency-key": f"{agent}:{call_id}"})


async def test_the_tool_service_refuses_mcp_tools_outside_the_child_scope_before_running_them(gated):
    denied = await run(gated, "mcp__crm__search", "child-1", "c1")
    assert denied.status_code == 403
    assert denied.json()["error"]["code"] == "outside_agent_scope"
    assert "crm" in denied.json()["error"]["message"]
    assert gated["crm"].calls == 0
    allowed = await run(gated, "mcp__erp__query", "child-1", "c2")
    assert allowed.status_code == 200, allowed.text
    assert gated["erp"].calls == 1
    # 根会话和不归扩展管的子会话照旧
    assert (await run(gated, "mcp__crm__search", gated["session_id"], "c3")).status_code == 200
    assert (await run(gated, "mcp__crm__search", "child-9", "c4")).status_code == 200
    assert gated["crm"].calls == 2


def test_retrieval_scope_is_narrowed_for_the_child_and_its_documents_replace_the_round_pins():
    from knowwork_server.knowledge.service import Pinned
    from knowwork_server.knowledge.tools import TurnScope, for_agent

    round_scope = TurnScope(bases=("kb.*",), dropped=frozenset({"年份=2025"}),
                            pins=(Pinned(base="kb.a", documents=("d-user",)), Pinned(base="kb.c", tags=("合同",))))
    assert for_agent(round_scope, None) is round_scope
    narrowed = for_agent(round_scope, AgentScope(knowledge_bases=("kb.a", "kb.b"), documents=(("kb.a", ("d1", "d2")),)))
    assert narrowed.bases == ("kb.a", "kb.b")
    assert narrowed.dropped == round_scope.dropped  # 用户撤掉的条件照旧
    # kb.a 换成子会话给的那几份；用户在 kb.c 上的点名不动（kb.c 已不在范围里，检索也不会查它）
    assert narrowed.pins == (Pinned(base="kb.c", tags=("合同",)), Pinned(base="kb.a", documents=("d1", "d2")))
    # 不收窄知识库的子会话：这一轮的范围原样
    assert for_agent(round_scope, AgentScope(mcp_servers=("crm",))).bases == ("kb.*",)
