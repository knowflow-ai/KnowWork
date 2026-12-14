"""扩展给一段对话里某个子会话（子智能体）定的范围：它能查哪些知识库与文件、能用哪些 MCP 服务与技能。

对话范围（scopes.py）在编译运行配置时收窄整段对话，根会话和它派出的子智能体一起收窄，分不开每个子智能体；
有些扩展会让每个子智能体只用指定的东西（例如按节点勾选能力的子智能体），这一层在业务工具执行时按「实际发起调用
的子会话」（宿主报的 agent_session_id，ToolContext 里有）再收窄一次：

- 只会更窄：和这一轮的范围、本人的权限取交集，给不了本人没有的；
- 只管子会话：根会话自己发起的调用不看这里；
- 扩展在业务服务启动时登记提供者（ApiContext.agent_scopes），之后只读；没登记、或提供者对这个子会话不管（返回 None），
  和没有这个功能时一样；
- 提供者出错：这次调用拒掉（失败关闭），免得范围没收窄成、子智能体却查到了不该查的；
- 扩展自己的资源（例如数据源）写在 resources 里（<类型>:<id>），开源这边不解读，由那类资源的扩展自己按它收窄。

宿主那边按同一个子会话收窄它看得到的工具（扩展自己的宿主插件做）；这里是业务服务这一侧的那道，两边各管各的。
"""

import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import TYPE_CHECKING

from ..profile.snapshot import base_in

if TYPE_CHECKING:  # 只给类型检查用：工具包会引到知识模块，知识模块又引这里，运行时引就循环了
    from ..tools.registry import ToolContext

# 同 tools/mcp/naming.py 的 PREFIX（不引那个包，理由同上；测试核对两边一致）
MCP_PREFIX = "mcp__"

log = logging.getLogger(__name__)


class AgentScopeUnavailable(Exception):
    """提供者出错：这个子会话的范围这次查不到，调用拒掉。"""


@dataclass(frozen=True)
class AgentScope:
    """一个子会话的范围；None 是那一类不收窄。"""

    knowledge_bases: tuple[str, ...] | None = None  # 写法同 ConversationScope：全局 id 或 <知识源>.*
    # 只查这几个库里的这几份文件：(知识库, (文件, ...))；这几个库也要在 knowledge_bases 里（或它不收窄）
    documents: tuple[tuple[str, tuple[str, ...]], ...] = ()
    mcp_servers: tuple[str, ...] | None = None  # 服务存在库里的名字（企业的带 ent_ 前缀）
    skills: tuple[str, ...] | None = None
    resources: tuple[str, ...] | None = None  # 扩展自己的资源，<类型>:<id>

    def allows_server(self, name: str) -> bool:
        return self.mcp_servers is None or name in self.mcp_servers


# (workspace_id, session_id, agent_session_id) → 这个子会话的范围；不管返回 None
AgentScopeProvider = Callable[[str, str, str], Awaitable[AgentScope | None]]


def intersect_bases(first: tuple[str, ...] | None, second: tuple[str, ...] | None) -> tuple[str, ...] | None:
    """两份知识库范围的交集，<知识源>.* 当作这个来源下的全部；None 是不收窄。"""
    if first is None:
        return second
    if second is None:
        return first
    kept = [base for base in first if base_in(second, base)]
    kept += [base for base in second if base_in(first, base) and base not in kept]
    return tuple(kept)


def mcp_server_of(tool_name: str) -> str | None:
    """MCP 工具属于哪个服务（工具名是 mcp__<服务名>__<原名>，服务名里没有连续两个下划线）；不是 MCP 工具返回 None。"""
    if not tool_name.startswith(MCP_PREFIX):
        return None
    server, sep, _ = tool_name[len(MCP_PREFIX):].partition("__")
    return server if sep and server else None


class AgentScopes:
    """扩展登记的子会话范围提供者。一个子会话只归一个扩展管，按登记顺序问，第一个不返回 None 的算数。"""

    def __init__(self) -> None:
        self._providers: list[AgentScopeProvider] = []

    def add(self, provider: AgentScopeProvider) -> None:
        self._providers.append(provider)

    def __bool__(self) -> bool:
        return bool(self._providers)

    async def of(self, ctx: "ToolContext") -> AgentScope | None:
        """这次调用的子会话范围；根会话自己发起的、没人管的返回 None。查不到抛 AgentScopeUnavailable。"""
        if ctx.from_root:
            return None
        assert ctx.agent_session_id is not None  # from_root 为假时一定有
        return await self.lookup(ctx.workspace_id, ctx.session_id, ctx.agent_session_id)

    async def lookup(self, workspace_id: str, session_id: str, agent_session_id: str | None) -> AgentScope | None:
        """按编号查子会话范围（扩展自己的工具手上只有这几个编号时用，例如按子会话收窄数据源）：
        子会话就是根会话自己、没给、没人管时返回 None。查不到抛 AgentScopeUnavailable。"""
        if not self._providers or not agent_session_id or agent_session_id == session_id:
            return None
        for provider in self._providers:
            try:
                scope = await provider(workspace_id, session_id, agent_session_id)
            except Exception as error:
                log.exception("agent scope provider failed for %s in session %s", agent_session_id, session_id)
                raise AgentScopeUnavailable from error
            if scope is not None:
                return scope
        return None

    async def denies_tool(self, ctx: "ToolContext", tool_name: str) -> str | None:
        """这个子会话不能调这个工具时给出原因（交给模型看）；能调返回 None。现在只管 MCP 服务。"""
        server = mcp_server_of(tool_name)
        if server is None:
            return None
        try:
            scope = await self.of(ctx)
        except AgentScopeUnavailable:
            return "这次没能确认你能用哪些工具，请稍后重试"
        if scope is None or scope.allows_server(server):
            return None
        return f"你这个任务不能用 MCP 服务 {server} 的工具"
