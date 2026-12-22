"""通用 MCP 端点（mcp_endpoints.py）：每个请求现场判身份（不通过连工具列表都拿不到），按登记的 schema 校验参数，
工具报的错转成 MCP 的工具错误、意外的错不把内部细节带出去，按凭证限并发；登记表校验名字、不重名，扩展装配失败时退回。"""

import asyncio
import json
from dataclasses import dataclass

import httpx
import mcp.types
import pytest
from fastapi import FastAPI, HTTPException, Request
from starlette.routing import Route

from knowwork_server.mcp_endpoints import (
    BUSY,
    McpEndpoint,
    McpEndpoints,
    McpServer,
    McpTool,
    McpToolError,
    endpoint_path,
)

pytestmark = pytest.mark.anyio
HEADERS = {"accept": "application/json, text/event-stream", "content-type": "application/json"}
SCOPE = "things:read"


@dataclass(frozen=True)
class Actor:
    user_id: str
    workspace_id: str


@dataclass(frozen=True)
class Member:
    actor: Actor
    credential: str
    scopes: frozenset[str] = frozenset()


def authenticator(scope: str):
    """测试用的身份：x-user 头当作凭证校验通过后的用户，x-scope 头是凭证带的范围，x-key 是哪把凭证。"""

    async def authenticate(request: Request) -> Member:
        user = request.headers.get("x-user")
        if not user:
            raise HTTPException(status_code=401, detail="要带 API Key")
        scopes = frozenset(request.headers.get("x-scope", "").split())
        if scope not in scopes:
            raise HTTPException(status_code=403, detail="API Key 没有这个范围")
        return Member(Actor(user, "ws1"), request.headers.get("x-key", user), scopes)

    return authenticate


ECHO_SCHEMA = {"type": "object", "properties": {"text": {"type": "string"}, "times": {"type": "integer"}},
               "required": ["text"], "additionalProperties": False}


class Gate:
    """让 slow 工具停在半路，好测同时进行的调用。"""

    def __init__(self) -> None:
        self.entered = asyncio.Event()
        self.release = asyncio.Event()


@pytest.fixture
async def served():
    gate = Gate()

    async def echo(actor, arguments):
        return {"user": actor.user_id, "text": arguments["text"] * arguments.get("times", 1)}

    async def refuse(actor, arguments):
        raise McpToolError("这个查不了：没有权限")

    async def broken(actor, arguments):
        raise RuntimeError("连接串 postgresql://secret@db 出错")

    async def slow(actor, arguments):
        gate.entered.set()
        await gate.release.wait()
        return {"done": True}

    endpoint = McpEndpoint(name="things", scope=SCOPE, title="测试服务", instructions="先 echo",
                           tools=(McpTool("echo", "原样返回", ECHO_SCHEMA, echo),
                                  McpTool("refuse", "总是拒绝", {"type": "object"}, refuse),
                                  McpTool("broken", "总是出错", {"type": "object"}, broken),
                                  McpTool("slow", "等放行", {"type": "object"}, slow),
                                  McpTool("change", "改东西", ECHO_SCHEMA, echo, read_only=False, scope="things:write")))
    server = McpServer(endpoint, endpoint_path(endpoint.name), authenticator(endpoint.scope), max_concurrency=1)
    app = FastAPI()
    app.router.routes.append(Route(server.path, endpoint=server, methods=["GET", "POST", "DELETE"]))
    await server.start()
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://kw") as client:
        yield client, server, gate
    await server.stop()


async def rpc(client, method, params=None, *, user="alice", scope=SCOPE, key=None, rid=1):
    headers = {**HEADERS, **({"x-user": user} if user else {}), **({"x-scope": scope} if scope else {}),
               **({"x-key": key} if key else {})}
    return await client.post("/api/v1/mcp/things", headers=headers,
                             json={"jsonrpc": "2.0", "id": rid, "method": method, "params": params or {}})


async def call(client, name, arguments, **kwargs):
    response = await rpc(client, "tools/call", {"name": name, "arguments": arguments}, **kwargs)
    assert response.status_code == 200, response.text
    return response.json()["result"]


async def test_identity_is_checked_on_every_request(served):
    client, _, _ = served
    assert (await rpc(client, "tools/list", user=None)).status_code == 401, "不带凭证连工具列表都拿不到"
    wrong = await rpc(client, "tools/list", scope="other:read")
    assert wrong.status_code == 403 and wrong.json()["detail"] == "API Key 没有这个范围"


async def test_initialize_and_list_tools(served):
    client, _, _ = served
    init = await rpc(client, "initialize", {"protocolVersion": mcp.types.LATEST_PROTOCOL_VERSION, "capabilities": {},
                                            "clientInfo": {"name": "测试", "version": "1"}})
    assert init.status_code == 200
    result = init.json()["result"]
    assert result["serverInfo"]["name"] == "测试服务" and result["instructions"] == "先 echo"
    tools = {t["name"]: t for t in (await rpc(client, "tools/list", rid=2)).json()["result"]["tools"]}
    assert list(tools) == ["echo", "refuse", "broken", "slow"]
    assert tools["echo"]["inputSchema"] == ECHO_SCHEMA and tools["echo"]["description"] == "原样返回"
    assert tools["echo"]["annotations"]["readOnlyHint"] is True


async def test_tool_result_is_json_text_and_structured(served):
    client, _, _ = served
    result = await call(client, "echo", {"text": "数", "times": 2}, user="bob")
    assert not result.get("isError")
    assert json.loads(result["content"][0]["text"]) == {"user": "bob", "text": "数数"}
    assert result["structuredContent"] == {"user": "bob", "text": "数数"}


async def test_arguments_are_checked_against_the_schema(served):
    client, _, _ = served
    missing = await call(client, "echo", {"times": 2})
    assert missing["isError"] and "参数不符合工具 echo 的定义" in missing["content"][0]["text"]
    extra = await call(client, "echo", {"text": "a", "other": 1})
    assert extra["isError"], "多给的参数同样拦下"


async def test_tool_errors_are_reported_without_internals(served):
    client, _, _ = served
    refused = await call(client, "refuse", {})
    assert refused["isError"] and refused["content"][0]["text"] == "这个查不了：没有权限"
    broken = await call(client, "broken", {})
    assert broken["isError"] and "secret" not in broken["content"][0]["text"]
    unknown = await call(client, "nothing", {})
    assert unknown["isError"] and "nothing" in unknown["content"][0]["text"]


async def test_concurrent_calls_are_limited_per_credential(served):
    client, _, gate = served
    first = asyncio.create_task(call(client, "slow", {}, key="k1"))
    await asyncio.wait_for(gate.entered.wait(), 5)
    busy = await rpc(client, "tools/call", {"name": "echo", "arguments": {"text": "a"}}, key="k1", rid=2)
    assert busy.status_code == 429 and busy.json()["detail"] == BUSY
    other = await call(client, "echo", {"text": "a"}, key="k2", rid=3)
    assert not other.get("isError"), "别的凭证不受影响"
    gate.release.set()
    assert (await first)["structuredContent"] == {"done": True}
    again = await call(client, "echo", {"text": "a"}, key="k1", rid=4)
    assert not again.get("isError"), "前一个结束后名额还回来"


def test_registry_checks_names_and_rolls_back():
    registry = McpEndpoints()
    tool = McpTool("t", "说明", {"type": "object"}, lambda actor, arguments: None)
    registry.register(McpEndpoint(name="analytics", scope="a:read", title="甲", instructions="", tools=(tool,)))
    with pytest.raises(ValueError, match="已经登记"):
        registry.register(McpEndpoint(name="analytics", scope="a:read", title="乙", instructions="", tools=(tool,)))
    for bad in ("", "Bad", "a/b", "x" * 40):
        with pytest.raises(ValueError, match="名字"):
            registry.register(McpEndpoint(name=bad, scope="a:read", title="丙", instructions="", tools=(tool,)))
    with pytest.raises(ValueError, match="至少"):
        registry.register(McpEndpoint(name="empty", scope="a:read", title="丁", instructions="", tools=()))
    with pytest.raises(ValueError, match="重名"):
        registry.register(McpEndpoint(name="twice", scope="a:read", title="戊", instructions="", tools=(tool, tool)))
    mark = registry.mark()
    registry.register(McpEndpoint(name="later", scope="b:read", title="己", instructions="", tools=(tool,)))
    registry.rollback(mark)
    assert [e.name for e in registry.all()] == ["analytics"]
    assert endpoint_path("analytics") == "/api/v1/mcp/analytics"


async def test_a_tool_may_ask_for_one_more_scope(served):
    """凭证没带工具另外要的范围：列工具看不到，按名字调和不存在的工具一个说法；带了就能用。"""
    client, _, _ = served
    listed = (await rpc(client, "tools/list")).json()["result"]["tools"]
    assert "change" not in [tool["name"] for tool in listed]
    refused = await call(client, "change", {"text": "a"})
    assert refused["isError"] and refused["content"][0]["text"] == "没有这个工具：change"
    both = f"{SCOPE} things:write"
    [change] = [tool for tool in (await rpc(client, "tools/list", scope=both)).json()["result"]["tools"]
                if tool["name"] == "change"]
    assert change["annotations"]["readOnlyHint"] is False
    assert (await call(client, "change", {"text": "a"}, scope=both))["structuredContent"]["text"] == "a"
    assert (await rpc(client, "tools/list", scope="things:write")).status_code == 403, "端点自己的范围照样要"


def test_extensions_add_tools_to_an_existing_endpoint():
    registry = McpEndpoints()
    read, write = (McpTool(name, "说明", {"type": "object"}, lambda actor, arguments: None) for name in ("read", "write"))
    builtin = McpEndpoint(name="knowledge", scope="k:read", title="知识", instructions="先看", tools=(read,))
    assert registry.all((builtin,)) == (builtin,), "没人补工具时原样"
    mark = registry.mark()
    registry.extend("knowledge", (write,), instructions="再传")
    [extended] = registry.all((builtin,))
    assert [tool.name for tool in extended.tools] == ["read", "write"] and extended.instructions == "先看\n再传"
    with pytest.raises(ValueError, match="重名"):
        registry.extend("knowledge", (write,))
    registry.rollback(mark)
    assert registry.all((builtin,)) == (builtin,), "扩展装配失败，补的工具一起撤回"
    registry.extend("knowledge", (read,))
    with pytest.raises(ValueError, match="重名"):
        registry.all((builtin,))
    registry.rollback(mark)
    registry.extend("nowhere", (write,))
    with pytest.raises(ValueError, match="没有这个 MCP 端点"):
        registry.all((builtin,))
    with pytest.raises(ValueError, match="重名"):
        McpEndpoints().all((builtin, builtin))
