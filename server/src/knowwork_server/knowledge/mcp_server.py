"""对外检索的 MCP 端点：把列出知识库、检索、阅读包成三个工具，挂在 /api/v1/mcp（已经发布、客户配过，地址不改）。

判身份、无状态、限并发都在通用端点里（mcp_endpoints.py），这里只给工具：要 knowledge:read 范围，处理函数把调用者换成
知识服务的调用方、调对外检索（同 REST 接口，reader.py），知识服务报的错转成工具错误。
入参 schema 照改用通用端点之前官方 SDK 按函数签名生成的那份写（可空的参数允许 null），客户端原来怎么传现在照样能传。
"""

from typing import Any

from pydantic import ValidationError

from ..mcp_endpoints import McpEndpoint, McpTool, McpToolError
from ..principals import KNOWLEDGE_READ_SCOPE
from .errors import KnowledgeError
from .models import MetaFilter
from .reader import KnowledgeReader, ReadBody, SearchBody

PATH = "/api/v1/mcp"
TITLE = "KnowWork 知识检索"
INSTRUCTIONS = ("检索企业知识库。先用 knowledge_bases 看能查哪些库、有哪些元数据字段，再用 knowledge_search 检索，"
                "需要上下文时用 knowledge_read 从结果里的 span_ref 接着读。回答时注明出处（title、locator）。")
STRINGS = {"type": ["array", "null"], "items": {"type": "string"}}
TEXT = {"type": ["string", "null"]}
FLAG = {"type": ["boolean", "null"]}

BASES_SCHEMA = {"type": "object", "properties": {"knowledge_bases": STRINGS}}
SEARCH_SCHEMA = {
    "type": "object",
    "properties": {
        "query": {"type": "string"},
        "top_n": {"type": "integer", "default": 8},
        "knowledge_bases": STRINGS,
        "mode": {"type": "string", "default": "hybrid"},
        "folders": STRINGS,
        "tags": STRINGS,
        "filters": {"type": ["array", "null"], "items": {"type": "object"}},
        "multi_hop": FLAG,
        "visual": FLAG,
    },
    "required": ["query"],
}
READ_SCHEMA = {
    "type": "object",
    "properties": {"source_id": {"type": "string"}, "doc_ref": {"type": "string"}, "cursor": TEXT, "chunk": TEXT,
                   "section": TEXT, "find": TEXT},
    "required": ["source_id", "doc_ref"],
}


def knowledge_endpoint(reader: KnowledgeReader) -> McpEndpoint:
    async def caller_of(actor):
        return await reader.service.caller(actor.workspace_id, actor.user_id)

    async def bases(actor, arguments: dict[str, Any]) -> dict[str, Any]:
        return await _run(lambda caller: reader.bases(caller, arguments.get("knowledge_bases")), await caller_of(actor))

    async def search(actor, arguments: dict[str, Any]) -> dict[str, Any]:
        def call(caller):
            body = SearchBody(query=arguments["query"], top_n=arguments.get("top_n", 8),
                              knowledge_bases=arguments.get("knowledge_bases"), mode=arguments.get("mode", "hybrid"),
                              folders=arguments.get("folders") or [], tags=arguments.get("tags") or [],
                              filters=[MetaFilter.model_validate(f) for f in arguments.get("filters") or []],
                              multi_hop=arguments.get("multi_hop"), visual=arguments.get("visual"))
            return reader.search(caller, body)

        return await _run(call, await caller_of(actor))

    async def read(actor, arguments: dict[str, Any]) -> dict[str, Any]:
        def call(caller):
            body = ReadBody(source_id=arguments["source_id"], doc_ref=arguments["doc_ref"],
                            cursor=arguments.get("cursor"), chunk=arguments.get("chunk"),
                            section=arguments.get("section"), find=arguments.get("find"))
            return reader.read(caller, body)

        return await _run(call, await caller_of(actor))

    return McpEndpoint(name="knowledge", scope=KNOWLEDGE_READ_SCOPE, title=TITLE, instructions=INSTRUCTIONS, tools=(
        McpTool("knowledge_bases", "列出能检索的知识库：说明、元数据字段（类型、可选值）、标签，写检索条件之前用",
                BASES_SCHEMA, bases),
        McpTool("knowledge_search", "在能查的知识库里检索，返回带定位与原文的片段。编号、型号这类要原样命中的用 mode=keyword；"
                                    "知识库支持时（knowledge_bases 的 routes）可以用 multi_hop、visual 打开或关掉多跳、视觉检索",
                SEARCH_SCHEMA, search),
        McpTool("knowledge_read", "按文档引用连续阅读原文；chunk 填检索结果的 span_ref 从那里读，用 next_cursor 续读",
                READ_SCHEMA, read),
    ))


async def _run(call, caller) -> dict[str, Any]:
    """组请求体时的校验错（pydantic）和知识服务报的错都是给调用方看的原因，转成工具错误。"""
    try:
        return await call(caller)
    except ValidationError as error:
        raise McpToolError(f"参数不对：{error.errors()[0].get('msg', '')}") from error
    except KnowledgeError as error:
        raise McpToolError(str(error)) from error
