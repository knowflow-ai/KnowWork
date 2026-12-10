"""业务服务侧工具接口：令牌、可用性重新判定、参数校验、动作回执的幂等与截断。真实 PostgreSQL。"""

import uuid
from dataclasses import replace

import httpx
import pytest
from fastapi import FastAPI
from sqlalchemy import select

import knowwork_server.tools.models  # noqa: F401  注册表结构
from knowwork_server.db.base import Base, make_engine, make_sessionmaker
from knowwork_server.kernel.tokens import TokenError, TokenSigner, derive_key
from knowwork_server.tools import build_tool_service
from knowwork_server.tools.api import PUBLIC_PREFIX, build_internal_router
from knowwork_server.tools.models import ActionReceipt, ActionResultBlob
from knowwork_server.tools.registry import BuiltinTool, StaticToolRegistry, ToolFailure, ToolOutput, ToolSpec
from knowwork_server.tools.tokens import ToolTokenSigner

from .tool_samples import KW_NOW

pytestmark = pytest.mark.anyio
MASTER = "m" * 40
PREFIX = "/internal/extensions/tools"


class Counting:
    def __init__(self) -> None:
        self.calls: list[dict] = []
        self.contexts: list = []

    async def __call__(self, ctx, arguments):
        self.calls.append(arguments)
        self.contexts.append(ctx)
        if arguments.get("q") == "boom":
            raise RuntimeError("数据库密码是 hunter2")
        if arguments.get("q") == "refuse":
            raise ToolFailure("台账已锁定，不能写入")
        if arguments.get("q") == "big":
            return "x" * (70 * 1024)
        if arguments.get("q") == "card":
            return ToolOutput("给模型的一句", CARD)
        if arguments.get("q") == "badcard":
            return ToolOutput("给模型的一句", {"version": 1, "cards": [{"type": "chart"}]})
        return f"已记录：{arguments['q']}"


CARD = {"version": 1, "cards": [{"type": "table", "columns": [{"name": "region", "label": "区域"}],
                                 "rows": [["华东"], ["华南"]], "row_count": 2}]}
NOTE_SCHEMA = {"type": "object", "properties": {"q": {"type": "string"}}, "required": ["q"],
               "additionalProperties": False}


@pytest.fixture
async def env(database_url):
    engine = make_engine(database_url)
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)
    sessionmaker = make_sessionmaker(engine)
    handler = Counting()
    registry = StaticToolRegistry.of([KW_NOW, BuiltinTool(ToolSpec("kw_note", "记一笔", NOTE_SCHEMA, "write"), handler)])
    service = build_tool_service(MASTER, sessionmaker, registry=registry)
    app = FastAPI()
    app.include_router(build_internal_router(service))
    client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://internal")
    session_id = f"conv-{uuid.uuid4().hex[:8]}"
    token = await service.issue_session_token("ws1", session_id, user_id="u1")
    yield {"client": client, "service": service, "registry": registry, "handler": handler,
           "sessionmaker": sessionmaker, "session_id": session_id, "token": token}
    await client.aclose()
    await engine.dispose()


def call(env, q, *, call_id="call-1", agent=None, token=None):
    agent = agent or env["session_id"]
    return env["client"].post(f"{PREFIX}/execute",
                              json={"toolName": "kw_note", "arguments": {"q": q}, "agentSessionId": agent, "callId": call_id},
                              headers={"authorization": f"Bearer {token or env['token']}", "idempotency-key": f"{agent}:{call_id}"})


def test_approval_defaults_follow_risk_and_can_be_set_explicitly():
    """审批与风险分开：不写 approval 时按风险推导（只读不问、写入与高风险要问），也可以显式声明。"""
    def spec(risk, approval=None, guidance=None):
        return ToolSpec("kw_x", "x", NOTE_SCHEMA, risk, approval=approval, guidance=guidance)

    assert [spec(r).approval_mode for r in ("read", "write", "dangerous")] == ["never", "ask", "ask"]
    assert spec("dangerous", "never").describe()["approval"] == "never"
    assert spec("dangerous", "never").describe()["risk"] == "dangerous", "免审批不能改写真实风险等级"
    assert spec("read", "ask").approval_mode == "ask"
    assert spec("read", guidance="交付规则").describe()["guidance"] == "交付规则"
    with pytest.raises(ValueError):
        spec("read", "sometimes")
    with pytest.raises(ValueError):
        spec("unknown")
    with pytest.raises(ValueError):
        spec("read", guidance="x" * 1001)


def test_tool_token_round_trip_and_isolation():
    signer = ToolTokenSigner.from_master_key(MASTER)
    token = signer.issue(workspace_id="ws1", session_id="s1", user_id="u1", tools=["b", "a", "a"], ttl_seconds=60,
                         now=1000)
    claims = signer.verify(token, now=1030)
    assert (claims.workspace_id, claims.session_id, claims.user_id, claims.tools) == ("ws1", "s1", "u1",
                                                                                    frozenset({"a", "b"}))
    with pytest.raises(TokenError):
        signer.verify(token, now=1060)
    with pytest.raises(ValueError):
        signer.issue(workspace_id="ws1", session_id="s1", user_id="", tools=[], ttl_seconds=60)
    with pytest.raises(TokenError):
        signer.verify(token[:-2] + ("AA" if not token.endswith("AA") else "BB"), now=1001)
    model_token = TokenSigner(derive_key(MASTER, "host-callback")).issue(audience="tools", workspace_id="ws1", ttl_seconds=60)
    with pytest.raises(TokenError):
        signer.verify(model_token)  # 用途子密钥不同，别的令牌冒充不了


async def test_list_returns_session_tools(env):
    response = await env["client"].get(f"{PREFIX}/list", headers={"authorization": f"Bearer {env['token']}"})
    assert response.status_code == 200
    tools = {t["name"]: t for t in response.json()["tools"]}
    assert set(tools) == {"kw_now", "kw_note"}
    assert tools["kw_note"]["risk"] == "write"
    assert (tools["kw_note"]["approval"], tools["kw_now"]["approval"]) == ("ask", "never")
    assert "guidance" not in tools["kw_note"]
    assert tools["kw_note"]["inputSchema"] == NOTE_SCHEMA
    assert (await env["client"].get(f"{PREFIX}/list")).status_code == 401


async def test_sessions_without_a_server_sandbox_do_not_get_sandbox_tools(env):
    """会话不在服务端跑（桌面端的本机会话）：没有服务端沙箱，要往沙箱里放文件的工具不签进令牌，执行时也就用不了。"""
    put = BuiltinTool(ToolSpec("kw_put", "放进工作区", NOTE_SCHEMA, needs_sandbox=True), Counting())
    service = build_tool_service(MASTER, env["sessionmaker"], registry=StaticToolRegistry.of([KW_NOW, put]),
                                 token_ttl_seconds=600)
    local = service.verify(await service.issue_session_token("ws1", "s-local", user_id="u1", sandbox=False))
    assert local.tools == frozenset({"kw_now"})
    server = service.verify(await service.issue_session_token("ws1", "s-server", user_id="u1"))
    assert server.tools == frozenset({"kw_now", "kw_put"})
    assert service.token_ttl_seconds == 600


async def test_preset_only_tools_go_only_to_conversations_with_that_preset(env):
    """声明了 presets 的工具只签进带这几种会话预设的对话（照官方：一段会话选一种预设，能力跟着预设走）：别的对话、
    没有对话预设的会话（本机会话、工作流）拿不到，执行时也就用不了。没声明的工具不受影响。"""
    model = BuiltinTool(ToolSpec("kw_model", "改模型", NOTE_SCHEMA, "write", presets=frozenset({"kw-model"})), Counting())
    peek = BuiltinTool(ToolSpec("kw_peek", "看模型", NOTE_SCHEMA, presets=frozenset({"kw-model", "kw-draft"})),
                       Counting())
    service = build_tool_service(MASTER, env["sessionmaker"], registry=StaticToolRegistry.of([KW_NOW, model, peek]))

    async def tools(preset=None, **kwargs):
        return service.verify(await service.issue_session_token("ws1", "s1", user_id="u1", preset=preset,
                                                                **kwargs)).tools

    assert await tools() == frozenset({"kw_now"})
    assert await tools("kw-other") == frozenset({"kw_now"})
    assert await tools("kw-model") == frozenset({"kw_now", "kw_model", "kw_peek"})
    assert await tools("kw-draft") == frozenset({"kw_now", "kw_peek"})
    assert await tools("kw-model", sandbox=False) == frozenset({"kw_now", "kw_model", "kw_peek"})


def test_tool_presets_are_checked_and_not_sent_to_the_host():
    """预设名同合同里的会话预设（kernel/contract.SessionSpec.preset）；只在签令牌时用，不随描述交给宿主。"""
    spec = ToolSpec("kw_x", "x", NOTE_SCHEMA, presets=frozenset({"kw-model"}))
    assert "presets" not in spec.describe()
    for bad in (frozenset({"Model"}), frozenset({""}), frozenset({"kw_model"})):
        with pytest.raises(ValueError):
            ToolSpec("kw_x", "x", NOTE_SCHEMA, presets=bad)


async def test_the_same_router_can_be_mounted_at_a_public_prefix(env):
    """原生应用的本机宿主从公开入口回调：同一套接口、同一种令牌，只是路径前缀不同。"""
    app = FastAPI()
    app.include_router(build_internal_router(env["service"], path_prefix=PUBLIC_PREFIX))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://public") as public:
        auth = {"authorization": f"Bearer {env['token']}"}
        assert (await public.get(f"{PUBLIC_PREFIX}/list", headers=auth)).status_code == 200
        assert (await public.get(f"{PREFIX}/list", headers=auth)).status_code == 404
        assert (await public.get(f"{PUBLIC_PREFIX}/list")).status_code == 401


async def test_execute_writes_receipt_and_replays_without_rerunning(env):
    first = await call(env, "第一笔")
    assert first.status_code == 200, first.text
    assert first.json()["content"] == "已记录：第一笔"
    assert first.json()["replayed"] is False
    again = await call(env, "第一笔")
    assert again.json()["replayed"] is True
    assert again.json()["actionId"] == first.json()["actionId"]
    assert again.json()["content"] == "已记录：第一笔"
    assert len(env["handler"].calls) == 1, "同一调用被执行了两次"
    ctx = env["handler"].contexts[0]
    assert (ctx.workspace_id, ctx.session_id, ctx.user_id) == ("ws1", env["session_id"], "u1")
    assert ctx.call_id == "call-1", "工具拿得到这次调用的编号（检索记录据此对上运行详情）"
    async with env["sessionmaker"]() as session:
        rows = (await session.execute(select(ActionReceipt).where(ActionReceipt.session_id == env["session_id"]))).scalars().all()
    assert len(rows) == 1
    assert rows[0].status == "succeeded"
    assert rows[0].idempotency_key == f"{env['session_id']}|{env['session_id']}:call-1"
    other = await call(env, "第二笔", call_id="call-2")
    assert other.json()["actionId"] != first.json()["actionId"]
    assert len(env["handler"].calls) == 2


async def test_tool_output_carries_a_card_for_the_ui_and_replays_it(env):
    """处理函数可以另交一份只给界面的卡片：执行接口单独返回（宿主交给 DSH 的 presentationMeta），重放时一并交回。"""
    first = (await call(env, "card", call_id="card-1")).json()
    assert first["content"] == "给模型的一句", "给模型的文本里不带卡片"
    assert first["presentation"] == {"version": 1, "cards": [{"type": "table", "columns": [{"name": "region", "label": "区域"}],
                                                              "rows": [["华东"], ["华南"]], "row_count": 2, "more_rows": False}]}
    again = (await call(env, "card", call_id="card-1")).json()
    assert again["replayed"] is True and again["presentation"] == first["presentation"]
    dropped = (await call(env, "badcard", call_id="card-2")).json()
    assert dropped["status"] == "succeeded" and dropped["content"] == "给模型的一句" and "presentation" not in dropped, \
        "认不出的卡片丢掉，结果照常交给模型"
    assert "presentation" not in (await call(env, "普通的一笔", call_id="card-3")).json()


async def test_same_call_id_with_other_arguments_is_rejected(env):
    await call(env, "原始")
    conflict = await call(env, "篡改")
    assert conflict.status_code == 409
    assert conflict.json()["error"]["code"] == "idempotency_conflict"
    assert len(env["handler"].calls) == 1


async def test_tailored_description_only_changes_what_the_host_sees(env):
    """按会话裁剪交给宿主的描述（去掉这个会话用不上的参数）；执行仍按完整定义校验，会话中途情况变了也照样能调。
    裁剪出错就给完整描述，不能因此整个会话没有这个工具。"""
    full = {**NOTE_SCHEMA, "properties": {**NOTE_SCHEMA["properties"], "deep": {"type": "boolean"}}}
    seen = []

    async def trim(ctx, spec):
        seen.append(ctx.session_id)
        return replace(spec, input_schema={**spec.input_schema, "properties": {"q": {"type": "string"}}})

    async def broken(ctx, spec):
        raise RuntimeError("列不出知识库")

    def listed():
        return env["client"].get(f"{PREFIX}/list", headers={"authorization": f"Bearer {env['token']}"})

    env["registry"].tools["kw_note"] = BuiltinTool(ToolSpec("kw_note", "记一笔", full, "write", tailor=trim),
                                                   env["handler"])
    tools = {t["name"]: t for t in (await listed()).json()["tools"]}
    assert tools["kw_note"]["inputSchema"]["properties"] == {"q": {"type": "string"}} and seen == [env["session_id"]]
    agent = env["session_id"]
    executed = await env["client"].post(
        f"{PREFIX}/execute", json={"toolName": "kw_note", "arguments": {"q": "x", "deep": True}, "agentSessionId": agent,
                                   "callId": "call-t"},
        headers={"authorization": f"Bearer {env['token']}", "idempotency-key": f"{agent}:call-t"})
    assert executed.status_code == 200 and env["handler"].calls == [{"q": "x", "deep": True}]
    assert len(seen) == 1, "只在列清单时裁剪，执行不再算一遍"
    env["registry"].tools["kw_note"] = BuiltinTool(ToolSpec("kw_note", "记一笔", full, "write", tailor=broken),
                                                   env["handler"])
    tools = {t["name"]: t for t in (await listed()).json()["tools"]}
    assert tools["kw_note"]["inputSchema"] == full


async def test_availability_is_rejudged_at_execution(env):
    narrow = env["service"]._signer.issue(workspace_id="ws1", session_id=env["session_id"], user_id="u1",
                                         tools=["kw_now"], ttl_seconds=60)
    denied = await call(env, "x", token=narrow)
    assert denied.status_code == 403
    env["registry"].tools.pop("kw_note")
    removed = await call(env, "x", call_id="call-9")
    assert removed.status_code == 403
    assert "已不在" in removed.json()["error"]["message"]
    assert env["handler"].calls == []


async def test_input_validation(env):
    client, headers = env["client"], {"authorization": f"Bearer {env['token']}"}
    bad_args = await client.post(f"{PREFIX}/execute", json={"toolName": "kw_note", "arguments": {"q": 1}, "agentSessionId": env["session_id"], "callId": "c"},
                                 headers={**headers, "idempotency-key": f"{env['session_id']}:c"})
    assert bad_args.status_code == 400
    assert bad_args.json()["error"]["code"] == "invalid_arguments"
    mismatch = await client.post(f"{PREFIX}/execute", json={"toolName": "kw_note", "arguments": {"q": "x"}, "agentSessionId": env["session_id"], "callId": "c"},
                                 headers={**headers, "idempotency-key": "other:c"})
    assert mismatch.status_code == 400
    extra = await client.post(f"{PREFIX}/execute", json={"toolName": "kw_note", "agentSessionId": "s", "callId": "c", "x": 1},
                              headers={**headers, "idempotency-key": "s:c"})
    assert extra.status_code == 400
    assert (await call(env, "x", token="nope")).status_code == 401
    assert env["handler"].calls == []


async def test_failures_are_recorded_without_leaking_internals(env):
    refused = await call(env, "refuse", call_id="r1")
    assert refused.json()["status"] == "failed"
    assert refused.json()["content"] == "台账已锁定，不能写入"
    crashed = await call(env, "boom", call_id="r2")
    assert crashed.json()["status"] == "failed"
    assert "hunter2" not in crashed.text
    assert (await call(env, "boom", call_id="r2")).json()["replayed"] is True
    assert len(env["handler"].calls) == 2


async def test_large_result_is_stored_by_reference_and_truncated(env):
    response = await call(env, "big", call_id="big-1")
    body = response.json()
    assert body["truncated"] is True
    assert len(body["content"].encode()) <= 16 * 1024
    assert body["resultRef"]
    async with env["sessionmaker"]() as session:
        blob = await session.get(ActionResultBlob, body["resultRef"])
        receipt = (await session.execute(select(ActionReceipt).where(ActionReceipt.action_id == body["actionId"]))).scalar_one()
    assert len(blob.content) == 70 * 1024
    assert receipt.truncated is True and receipt.result_ref == body["resultRef"]


@pytest.fixture
async def limited(database_url):
    """按给定的上限（回给宿主的结果最多多少字节）建一份工具服务。"""
    engine = make_engine(database_url)
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)
    sessionmaker = make_sessionmaker(engine)
    clients = []

    async def make(limit):
        registry = StaticToolRegistry.of([BuiltinTool(ToolSpec("kw_note", "记一笔", NOTE_SCHEMA, "write"), Counting())])
        service = build_tool_service(MASTER, sessionmaker, registry=registry, result_limit=limit)
        app = FastAPI()
        app.include_router(build_internal_router(service))
        client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://internal")
        clients.append(client)
        session_id = f"conv-{uuid.uuid4().hex[:8]}"
        token = await service.issue_session_token("ws1", session_id, user_id="u1")
        return {"client": client, "session_id": session_id, "token": token, "sessionmaker": sessionmaker}

    yield make
    for client in clients:
        await client.aclose()
    await engine.dispose()


async def test_with_a_result_limit_the_host_gets_the_whole_result(limited):
    """开了会话沙箱：大结果整篇回给宿主（宿主的官方溢出策略决定模型看多少、全文写进会话工作区），回执照旧只存预览加
    全文引用；同一个调用重放时从全文存档取回整篇。"""
    env = await limited(1024 * 1024)
    body = (await call(env, "big", call_id="full-1")).json()
    assert body["truncated"] is False and len(body["content"].encode()) == 70 * 1024
    async with env["sessionmaker"]() as session:
        receipt = (await session.execute(select(ActionReceipt).where(ActionReceipt.action_id == body["actionId"]))).scalar_one()
    assert receipt.truncated is True and len(receipt.result_inline.encode()) <= 16 * 1024, "回执照旧只存预览"
    replay = (await call(env, "big", call_id="full-1")).json()
    assert replay["replayed"] is True and replay["content"] == body["content"], "重放从全文存档取回整篇"


async def test_results_over_the_limit_are_cut_and_marked(limited):
    env = await limited(32 * 1024)
    body = (await call(env, "big", call_id="cut-1")).json()
    assert body["truncated"] is True and len(body["content"].encode()) <= 32 * 1024


async def test_discard_session_removes_receipts_and_blobs(env):
    body = (await call(env, "big", call_id="big-2")).json()
    await call(env, "small", call_id="small-2")
    await env["service"].discard_session(env["session_id"])
    async with env["sessionmaker"]() as session:
        assert await session.get(ActionResultBlob, body["resultRef"]) is None
        left = (await session.execute(select(ActionReceipt).where(ActionReceipt.session_id == env["session_id"]))).all()
    assert left == []


async def test_execute_hands_the_answer_mode_to_the_tool(env):
    """宿主随调用带来这一步的回答方式，交到工具上下文里（例如 show_result 只在智能体收模型直接交的数据）；老的宿主不带，按智能体算。"""
    agent = env["session_id"]
    plain = await call(env, "a", call_id="m1")
    assert plain.status_code == 200 and env["handler"].contexts[-1].answer_mode == "agent"

    def execute(call_id, mode):
        return env["client"].post(f"{PREFIX}/execute",
                                  json={"toolName": "kw_note", "arguments": {"q": "b"}, "agentSessionId": agent,
                                        "callId": call_id, "answerMode": mode},
                                  headers={"authorization": f"Bearer {env['token']}", "idempotency-key": f"{agent}:{call_id}"})

    moded = await execute("m2", "numbers")
    assert moded.status_code == 200 and env["handler"].contexts[-1].answer_mode == "numbers"
    assert (await execute("m3", "Not A Mode")).status_code == 400
