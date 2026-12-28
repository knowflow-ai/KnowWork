"""收集编译输入并编译。只依赖各模块已有的「按调用者过滤」入口，不另写一套权限判定：

- 工具：注册表全部工具 + ToolClearance（口径见 clearance）；
- 技能：skills 包的会话技能清单（已发布、已启用、按 skill 的 use 权限过滤，撞名撞认领已跳过）；
- 知识：knowledge 包的可查知识库，按知识源分组（knowledge_base 的 use 授权 ∩ 知识源的开放范围）；
- 空间角色：workspace_member 表。

任何一类事实取不到都抛 ProfileUnavailable：配置不全就不打开会话（失败关闭），原因只写日志。
"""

import logging
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from typing import Any, Protocol

from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker

from ..access.models import WorkspaceMember
from ..access.rls import set_workspace
from ..tools.registry import ToolContext, ToolSpec
from .clearance import ToolClearance
from .compiler import KnowledgeEntry, ProfileFacts, compile_profile
from .errors import ProfileUnavailable
from .snapshot import IM_ASSISTANT_PRESET, NO_SELECTION, ProfileNarrowing, ProfileUpload, RuntimeProfile, TurnSelection

log = logging.getLogger(__name__)

RoleOf = Callable[[str, str], Awaitable[str | None]]
AllTools = Callable[[ToolContext], Awaitable[list[ToolSpec]]]
# (user_id, workspace_id) → 这个用户可用的知识源
KnowledgeOf = Callable[[str, str], Awaitable[tuple[KnowledgeEntry, ...]]]
# (workspace_id, session_id) → 扩展给这段对话的范围收窄（conversations/scopes.py）；None 不收窄
NarrowingOf = Callable[[str, str], Awaitable[ProfileNarrowing | None]]
# (workspace_id, user_id) → 这个人此刻生效的预置插件键
PluginsOf = Callable[[str, str, bool], Awaitable[tuple[str, ...]]]  # （空间, 人, 在不在用户设备上执行）
# (workspace_id, user_id) → 这个人的云端对话要在共享宿主里装的空间插件（包名、试装通过的那份包的摘要）
UploadsOf = Callable[[str, str], Awaitable[tuple[ProfileUpload, ...]]]
# (workspace_id, user_id, 生效的预置插件键, 是不是在用户设备上执行) → 插件登记的会话设置（.settings）与要收掉的工具（.denied），见 plugins/hooks.py
PluginFactsOf = Callable[[str, str, tuple[str, ...], bool], Awaitable[Any]]


class SkillSource(Protocol):
    async def for_session(self, workspace_id: str, user_id: str, *, named: Sequence[str] = ()) -> tuple[Any, ...]: ...


class ModelSource(Protocol):
    async def capabilities_of(self, workspace_id: str, alias: str | None) -> frozenset[str] | None: ...


# 要模型能看图才有用的宿主官方工具。官方 dsh-tool-fs 的 read_image 对所有会话可见、执行时才因模型不收图而失败，
# 模型会先转图片再去调它，白做几步（官方的做法是由组合方用作用域收窄收掉，见 dsh-tool-fs README）。
# 这一轮用的模型没勾「看图」（或查不到）时进 denied_tools，宿主经官方 tools.restrict 收掉。
VISION_TOOLS: tuple[str, ...] = ("read_image",)

# 个人助理（官方 IM）：官方 dsh-im 的 im_* 工具挂在服务端宿主的全局，只有个人助理的对话（会话预设 IM_ASSISTANT_PRESET，
# 宿主 multi-user/im.mjs 登记）用得上；别的对话一律进 denied_tools，模型看不到。名单照官方 dsh-im 0.4.0-rc.1 注册的，
# 宿主测试 im-assistant.test.mjs 钉住两边一致，升级 DSH 时对照官方工具清单。
IM_TOOLS: tuple[str, ...] = ("im_history", "im_members", "im_read", "im_read_file", "im_read_image", "im_reply",
                             "im_send", "im_send_file")


class SourceLister(Protocol):
    """knowledge.admin.SourceAdmin 满足它：只列调用者可查的知识源，带上可查的知识库范围。"""

    async def queryable(self, actor: str, workspace_id: str) -> list[Any]: ...


@dataclass(frozen=True)
class ProfileSources:
    all_tools: AllTools
    clearance: ToolClearance
    skills: SkillSource
    models: ModelSource
    knowledge: KnowledgeOf
    role_of: RoleOf
    # 宿主里的官方工具（不经工具桥）中这一部署一律收掉的，例如没开沙箱时的 bash、文件工具与 present
    host_denied: tuple[str, ...] = ()
    narrowing_of: NarrowingOf | None = None
    plugins_of: PluginsOf | None = None
    uploads_of: UploadsOf | None = None
    plugin_facts_of: PluginFactsOf | None = None


class ProfileCompiler:
    def __init__(self, sources: ProfileSources) -> None:
        self._s = sources

    async def compile(self, *, workspace_id: str, user_id: str, session_id: str,
                      selection: TurnSelection = NO_SELECTION, preset: str = "",
                      device: bool = False) -> RuntimeProfile:
        """preset：对话的会话预设，决定宿主官方工具里哪些跟着预设走（现在只有个人助理的 im_*）。device：在用户设备上执行，
        预置插件的就绪检查要用（plugins/hooks.py）。"""
        try:
            facts = await self._facts(workspace_id, user_id, session_id, selection, preset, device)
        except ProfileUnavailable:
            raise
        except Exception as error:
            log.exception("runtime profile facts unavailable for session %s", session_id)
            raise ProfileUnavailable() from error
        return compile_profile(facts)

    async def _facts(self, workspace_id: str, user_id: str, session_id: str,
                     selection: TurnSelection, preset: str = "", device: bool = False) -> ProfileFacts:
        clearance = self._s.clearance
        deployed = self._s.host_denied if preset == IM_ASSISTANT_PRESET else (*self._s.host_denied, *IM_TOOLS)
        specs = tuple(await self._s.all_tools(ToolContext(workspace_id=workspace_id, session_id=session_id,
                                                          user_id=user_id)))
        if not clearance.member(user_id, workspace_id):
            return ProfileFacts(workspace_id=workspace_id, user_id=user_id, role=None, member=False, tools=specs,
                                selection=selection, host_denied=deployed)
        # 这一轮用的模型（输入框选的，没选按 default）能不能看图
        capabilities = await self._s.models.capabilities_of(workspace_id, selection.model) or frozenset()
        host_denied = deployed if "vision" in capabilities else (*deployed, *VISION_TOOLS)
        plugins = await self._s.plugins_of(workspace_id, user_id, device) if self._s.plugins_of else ()
        plugin_facts = (await self._s.plugin_facts_of(workspace_id, user_id, plugins, device)
                        if self._s.plugin_facts_of else None)
        narrowing = await self._s.narrowing_of(workspace_id, session_id) if self._s.narrowing_of else None
        # 范围点了名的技能（例如专家带的）没装也给，和宿主拉到的清单同一个口径（skills/catalog.py）
        named = narrowing.skills if narrowing is not None and narrowing.skills else ()
        return ProfileFacts(
            workspace_id=workspace_id, user_id=user_id, role=await self._s.role_of(user_id, workspace_id),
            member=True, tools=specs, permitted_tools=clearance.permitted(user_id, workspace_id, [s.name for s in specs]),
            builtin_tools=clearance.builtin_names(),
            skills=tuple(await self._s.skills.for_session(workspace_id, user_id, named=named)),
            knowledge=await self._s.knowledge(user_id, workspace_id), selection=selection,
            host_denied=host_denied,
            narrowing=narrowing,
            plugins=plugins,
            uploads=await self._s.uploads_of(workspace_id, user_id) if self._s.uploads_of else (),
            plugin_settings=plugin_facts.settings if plugin_facts is not None else {},
            plugin_denied=tuple(plugin_facts.denied) if plugin_facts is not None else ())


def knowledge_from_admin(admin: SourceLister) -> KnowledgeOf:
    async def knowledge_of(user_id: str, workspace_id: str) -> tuple[KnowledgeEntry, ...]:
        return tuple(KnowledgeEntry(id=s.id, name=s.name, kind=s.kind, enabled=s.enabled, bases=tuple(s.bases))
                     for s in await admin.queryable(user_id, workspace_id))

    return knowledge_of


def member_role_lookup(sessionmaker: async_sessionmaker) -> RoleOf:
    """查 workspace_member 的空间角色。表开了行级安全，每个事务先声明工作空间。"""

    async def role_of(user_id: str, workspace_id: str) -> str | None:
        async with sessionmaker() as session, session.begin():
            await set_workspace(session, workspace_id)
            return await session.scalar(select(WorkspaceMember.role).where(
                WorkspaceMember.workspace_id == workspace_id, WorkspaceMember.user_id == user_id))

    return role_of
