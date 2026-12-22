"""对外的 MCP 端点（Streamable HTTP）：知识检索挂在 /api/v1/mcp，扩展经 ApiContext.mcp 登记的挂在 /api/v1/mcp/<名字>。

一个端点 = 一个要求的 API Key 范围 + 一组工具；个别工具还能另外要求一个范围（例如只读的端点里有个写的工具），凭证没有这个范围时
列工具看不到它、按名字调也不行。扩展除了登记自己的端点，也能往已有的端点里补工具（extend），客户只配一个地址。这里只管和能力无关的部分，各端点共用一份：
- 用官方 MCP SDK 的底层服务器（无状态、JSON 响应）：工具按登记的 JSON schema 列出来，调用时先按 schema 校验参数
  （同对话里工具的校验，tools/service.py），再交给处理函数；
- 每个请求都在外层现场判身份（范围、绑定的空间、是不是成员，principals.scoped_member），不在服务端缓存会话与身份，
  没通过的连工具列表都拿不到（401 / 403）；身份放进这次请求的 state，工具从那里取；
- 官方 SDK 默认按本机服务开 DNS 重绑定防护，只放行 localhost 的 Host 头；部署在网关后面会挡掉真实域名。这里每次请求
  都核对凭证，所以关掉它；
- 按凭证（API Key）限同时进行的请求数，超了回 429：对外端点背后可能是客户的业务库，外部智能体一次并发很多也不能都放进去。
  计数在进程内，多副本部署时每个副本各算一份（同登录限流的第一阶段做法）；
- 处理函数返回字典，编成 JSON 文本放进内容，同一份也放进结构化结果；抛 McpToolError 时把它的话作为工具错误返回，
  别的异常只记日志、回一句笼统的话，不把连接串、堆栈这类内部细节带给外部调用方；
- 会话管理器要在应用启动时跑起来（start / stop 由运行时调）。

扩展不能自己挂 ASGI 应用：FastAPI 的 include_router 不带挂载（Mount）过去，判身份、无状态配置、启停也不该每个扩展抄一遍。
"""

import json
import logging
import re
from collections.abc import Awaitable, Callable, Mapping, Sequence
from contextlib import AsyncExitStack
from dataclasses import dataclass, field, replace
from typing import Any, Protocol

import mcp_types as types
from fastapi import HTTPException
from jsonschema import Draft202012Validator
from mcp.server.context import ServerRequestContext
from mcp.server.lowlevel import Server
from mcp.server.streamable_http_manager import StreamableHTTPASGIApp
from mcp.server.transport_security import TransportSecuritySettings
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.types import Receive, Scope, Send

log = logging.getLogger(__name__)

PREFIX = "/api/v1/mcp"
NAME_PATTERN = re.compile(r"^[a-z][a-z0-9-]{0,31}$")
BUSY = "同时进行的请求太多，请稍后再试"
FAILED = "工具执行出错，请稍后重试；一直这样请联系管理员"
STATE_KEY = "knowwork_mcp_identity"
MAX_MESSAGE = 200


class McpToolError(Exception):
    """处理函数抛它：它的话原样作为工具错误返回给调用方（写给人看的中文，不带内部细节）。"""


ToolHandler = Callable[[Any, dict[str, Any]], Awaitable[dict[str, Any]]]


@dataclass(frozen=True)
class McpTool:
    """一个工具：处理函数拿到调用者（user_id、workspace_id）和校验过的参数，返回字典。"""

    name: str
    description: str
    input_schema: Mapping[str, Any]
    handler: ToolHandler
    read_only: bool = True  # 给客户端的提示（readOnlyHint）：只读的工具客户端可以不逐次确认
    scope: str | None = None  # 除端点的范围外还要求 API Key 带的范围；没带的看不到、也调不动


@dataclass(frozen=True)
class McpEndpoint:
    name: str           # 路径名：analytics → /api/v1/mcp/analytics
    scope: str          # 要求 API Key 带的范围
    title: str          # 服务器名（客户端里按它分组显示）
    instructions: str   # 服务器说明：工具的用法顺序
    tools: tuple[McpTool, ...]


class McpIdentity(Protocol):
    """判身份的结果：交给工具的调用者，限并发按哪把凭证算，凭证带了哪些范围（工具另外要求范围时按它判；没有这一项当作都没带）。"""

    actor: Any
    credential: str


Authenticate = Callable[[Request], Awaitable[McpIdentity]]  # 不通过抛 HTTPException


def endpoint_path(name: str) -> str:
    return f"{PREFIX}/{name}"


@dataclass
class McpEndpoints:
    """扩展登记 MCP 端点的地方（ApiContext.mcp）：在 setup_api 里 register 自己的端点，或 extend 往已有的端点补工具；
    业务服务装配完扩展后逐个挂上。"""

    _endpoints: list[McpEndpoint] = field(default_factory=list)
    _additions: list[tuple[str, tuple[McpTool, ...], str]] = field(default_factory=list)

    def register(self, endpoint: McpEndpoint) -> None:
        if not NAME_PATTERN.match(endpoint.name):
            raise ValueError(f"MCP 端点的名字只能是小写字母开头的小写字母、数字、连字符，最多 32 个：{endpoint.name!r}")
        if any(e.name == endpoint.name for e in self._endpoints):
            raise ValueError(f"MCP 端点 {endpoint.name} 已经登记过")
        _check_tools(endpoint.name, endpoint.tools)
        self._endpoints.append(endpoint)

    def extend(self, name: str, tools: Sequence[McpTool], *, instructions: str = "") -> None:
        """往已有的端点（知识检索是 knowledge）补工具；instructions 接在端点的说明后面，讲这几个工具怎么用。"""
        added = [tool for target, more, _ in self._additions if target == name for tool in more]
        _check_tools(name, (*added, *tools))
        self._additions.append((name, tuple(tools), instructions))

    def all(self, builtin: Sequence[McpEndpoint] = ()) -> tuple[McpEndpoint, ...]:
        """业务服务自带的（builtin）在前、扩展登记的在后，都带上补进来的工具。"""
        endpoints = (*builtin, *self._endpoints)
        names = [endpoint.name for endpoint in endpoints]
        if len(set(names)) != len(names):
            raise ValueError(f"MCP 端点重名：{'、'.join(names)}")
        unknown = {name for name, _, _ in self._additions} - set(names)
        if unknown:
            raise ValueError(f"没有这个 MCP 端点，补不了工具：{'、'.join(sorted(unknown))}")
        return tuple(self._extended(endpoint) for endpoint in endpoints)

    def _extended(self, endpoint: McpEndpoint) -> McpEndpoint:
        mine = [(tools, text) for name, tools, text in self._additions if name == endpoint.name]
        if not mine:
            return endpoint
        tools = (*endpoint.tools, *(tool for more, _ in mine for tool in more))
        _check_tools(endpoint.name, tools)
        return replace(endpoint, tools=tools, instructions="\n".join(
            text for text in (endpoint.instructions, *(text for _, text in mine)) if text))

    def mark(self) -> tuple[int, int]:
        """装配一个扩展前记下位置；它装配失败时 rollback 回去，不留半截登记。"""
        return len(self._endpoints), len(self._additions)

    def rollback(self, mark: tuple[int, int]) -> None:
        del self._endpoints[mark[0]:]
        del self._additions[mark[1]:]


def _check_tools(name: str, tools: Sequence[McpTool]) -> None:
    if not tools:
        raise ValueError(f"MCP 端点 {name} 至少要有一个工具")
    names = [tool.name for tool in tools]
    if len(set(names)) != len(names):
        raise ValueError(f"MCP 端点 {name} 里有重名的工具")
    for tool in tools:
        Draft202012Validator.check_schema(tool.input_schema)


class McpServer:
    """一个端点的 ASGI 处理器：先判身份、限并发，再交给官方 SDK 的无状态流式 HTTP。"""

    def __init__(self, endpoint: McpEndpoint, path: str, authenticate: Authenticate, *, max_concurrency: int) -> None:
        self.endpoint, self.path = endpoint, path
        self._authenticate = authenticate
        self._max = max_concurrency
        self._active: dict[str, int] = {}
        self._tools = {tool.name: tool for tool in endpoint.tools}
        self._validators = {tool.name: Draft202012Validator(tool.input_schema) for tool in endpoint.tools}
        self._stack: AsyncExitStack | None = None
        server = Server(endpoint.title, instructions=endpoint.instructions, on_list_tools=self._list_tools,
                        on_call_tool=self._call_tool, get_tool_input_schema=self._input_schema)
        server.streamable_http_app(json_response=True, stateless_http=True,
                                   transport_security=TransportSecuritySettings(enable_dns_rebinding_protection=False))
        self._server = server
        self._handler = StreamableHTTPASGIApp(server.session_manager)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        """身份放进这次请求的 state，工具从那里取。"""
        request = Request(scope, receive)
        try:
            identity = await self._authenticate(request)
        except HTTPException as error:
            await JSONResponse({"detail": error.detail}, status_code=error.status_code)(scope, receive, send)
            return
        key = identity.credential
        if self._active.get(key, 0) >= self._max:
            await JSONResponse({"detail": BUSY}, status_code=429)(scope, receive, send)
            return
        self._active[key] = self._active.get(key, 0) + 1
        try:
            scope.setdefault("state", {})[STATE_KEY] = identity
            await self._handler(scope, receive, send)
        finally:
            left = self._active[key] - 1
            if left:
                self._active[key] = left
            else:
                del self._active[key]  # 不留空计数：凭证很多时字典不涨

    async def _list_tools(self, ctx: ServerRequestContext, params: types.PaginatedRequestParams | None
                          ) -> types.ListToolsResult:
        identity = _identity(ctx)
        return types.ListToolsResult(tools=[_listed(tool) for tool in self.endpoint.tools if _allowed(identity, tool)])

    def _input_schema(self, name: str) -> Mapping[str, Any] | None:
        tool = self._tools.get(name)
        return tool.input_schema if tool else None

    async def _call_tool(self, ctx: ServerRequestContext, params: types.CallToolRequestParams) -> types.CallToolResult:
        identity, tool = _identity(ctx), self._tools.get(params.name)
        if tool is None or not _allowed(identity, tool):  # 没有范围的和不存在的说法一样：列工具时本来就没给他看
            return _error(f"没有这个工具：{params.name}")
        arguments = dict(params.arguments or {})
        problem = next(iter(self._validators[tool.name].iter_errors(arguments)), None)
        if problem is not None:
            return _error(f"参数不符合工具 {tool.name} 的定义：{problem.message[:MAX_MESSAGE]}")
        if identity is None:  # 判身份在外层，走到这里一定有；万一没有也不能无身份执行
            return _error(FAILED)
        try:
            payload = await tool.handler(identity.actor, arguments)
        except McpToolError as error:
            return _error(str(error))
        except Exception:
            log.exception("MCP tool %s on %s failed", tool.name, self.path)
            return _error(FAILED)
        text = json.dumps(payload, ensure_ascii=False, default=str)
        return types.CallToolResult(content=[types.TextContent(text=text)], structured_content=json.loads(text))

    async def start(self) -> None:
        stack = AsyncExitStack()
        await stack.enter_async_context(self._server.session_manager.run())
        self._stack = stack

    async def stop(self) -> None:
        if self._stack is not None:
            await self._stack.aclose()
            self._stack = None


def _identity(ctx: ServerRequestContext) -> McpIdentity | None:
    return getattr(ctx.request.state, STATE_KEY, None) if ctx.request is not None else None


def _allowed(identity: McpIdentity | None, tool: McpTool) -> bool:
    return tool.scope is None or tool.scope in (getattr(identity, "scopes", None) or ())


def _listed(tool: McpTool) -> types.Tool:
    return types.Tool(name=tool.name, description=tool.description, input_schema=dict(tool.input_schema),
                      annotations=types.ToolAnnotations(read_only_hint=tool.read_only))


def _error(message: str) -> types.CallToolResult:
    return types.CallToolResult(content=[types.TextContent(text=message)], is_error=True)
