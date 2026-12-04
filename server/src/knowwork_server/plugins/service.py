"""插件：管理员给空间定每个预置插件的档，成员在「可选」的里面自己开关；每次编运行配置时算出这个人生效的插件。

一个人实际生效的预置插件 = 给了他的（「给谁用」）里，管理员定为全员启用的 + 管理员定为可选、且他自己开着的。
「给谁用」和空间插件同一套资源授权（资源 plugin:<键>，两种插件保持一致）：没收窄是全空间，收窄后只给选中的
对象，管理员一直有。预置插件只有「使用」一档（官方插件不用插件数据，编辑、管理在它上面没有意义）。
没有任何空间设过档时，一条库都不查（清单为空同理）：可选功能没用上时热路径不变。
"""

import uuid
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Protocol

from sqlalchemy import func, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import async_sessionmaker

from ..db.base import in_workspace
from .catalog import CATALOG, CatalogCommand, CatalogComponent, CatalogPlugin
from .models import MODE_OFF, MODE_ON, MODE_OPTIONAL, MODES, SOURCE_BUILTIN, PluginInstallation, PluginSwitch

WORKSPACE = "workspace"
RESOURCE_TYPE = "plugin"  # 同上传的插件（uploads.py）：预置插件是 plugin:<键>，上传的是 plugin:<插件编号>
EVERYONE = "role:editor"  # 「全体成员」：同技能、MCP、空间插件的「给谁用」


class AccessChecker(Protocol):
    def check(self, user_id: str, workspace_id: str, resource: str, action: str) -> bool: ...

    async def set_grants(self, actor_id: str, workspace_id: str, resource: str,
                         grants: Mapping[str, str]) -> tuple[Any, ...]: ...

    async def list_grants(self, actor_id: str, workspace_id: str, *, subject: str | None = None,
                          resource: str | None = None) -> tuple[Any, ...]: ...


class Forbidden(Exception):
    pass


class Invalid(ValueError):
    """请求不合规则；message 直接给人看。"""


@dataclass(frozen=True)
class WorkspacePlugin:
    """管理员看到的一行。"""

    key: str
    name: str
    description: str
    source: str
    mode: str
    detail: str = ""  # 插件详情里的说明文档
    components: tuple[CatalogComponent, ...] = ()
    narrowed: bool = False  # 「给谁用」收窄了没有
    # 给了谁：[{subject, action}]，预置插件只有 use；没收窄时含「全体成员 使用」（同空间插件）
    grants: tuple[dict, ...] = ()


@dataclass(frozen=True)
class MyPlugin:
    """成员看到的一行：locked 是管理员定了全员启用、自己不能关。"""

    key: str
    name: str
    description: str
    source: str
    enabled: bool
    locked: bool
    commands: tuple[CatalogCommand, ...] = ()  # 这个插件带的 / 命令（新对话页列命令用）
    detail: str = ""
    components: tuple[CatalogComponent, ...] = ()


class PluginService:
    def __init__(self, sessionmaker: async_sessionmaker, access: AccessChecker, *,
                 catalog: Sequence[CatalogPlugin] = CATALOG) -> None:
        self._sessions = sessionmaker
        self._access = access
        self._catalog = tuple(catalog)
        self._by_key = {plugin.key: plugin for plugin in self._catalog}

    # ---- 读库 ----

    async def _settings(self, workspace_id: str) -> dict[str, tuple[str, bool]]:
        """这个空间给各预置插件定的（档, 给谁用收窄了没有）；没设过的不在里面（就是关闭、全空间）。清单以外的旧键不算。"""
        with in_workspace(workspace_id):
            async with self._sessions() as session:
                rows = await session.execute(
                    select(PluginInstallation.plugin, PluginInstallation.mode, PluginInstallation.narrowed).where(
                        PluginInstallation.workspace_id == workspace_id, PluginInstallation.owner_user_id == "",
                        PluginInstallation.source == SOURCE_BUILTIN))
        return {plugin: (mode, narrowed) for plugin, mode, narrowed in rows if plugin in self._by_key}

    async def _modes(self, workspace_id: str, user_id: str | None = None) -> dict[str, str]:
        """各预置插件的档；给了 user_id 时只留给了这个人的（收窄后没给他的不算，管理员一直有）。"""
        settings = await self._settings(workspace_id)
        return {key: mode for key, (mode, narrowed) in settings.items()
                if user_id is None or not narrowed or self._granted(user_id, workspace_id, key)}

    def _granted(self, user_id: str, workspace_id: str, key: str) -> bool:
        return (self._access.check(user_id, workspace_id, WORKSPACE, "edit")
                or self._access.check(user_id, workspace_id, f"{RESOURCE_TYPE}:{key}", "use"))

    async def _switched_on(self, workspace_id: str, user_id: str) -> frozenset[str]:
        with in_workspace(workspace_id):
            async with self._sessions() as session:
                rows = await session.scalars(select(PluginSwitch.plugin).where(
                    PluginSwitch.workspace_id == workspace_id, PluginSwitch.user_id == user_id,
                    PluginSwitch.enabled.is_(True)))
        return frozenset(rows)

    # ---- 管理员 ----

    def _require_admin(self, actor: str, workspace_id: str) -> None:
        if not self._access.check(actor, workspace_id, WORKSPACE, "edit"):
            raise Forbidden()

    async def _grants_of(self, actor: str, workspace_id: str, key: str, narrowed: bool) -> tuple[dict, ...]:
        """给了谁（含资源授权页授的），按对象排；没收窄时补一条「全体成员 使用」（同空间插件）。"""
        found = {grant.subject: grant.action
                 for grant in await self._access.list_grants(actor, workspace_id, resource=f"{RESOURCE_TYPE}:{key}")}
        if not narrowed:
            found.setdefault(EVERYONE, "use")
        return tuple({"subject": subject, "action": found[subject]} for subject in sorted(found))

    async def _view(self, actor: str, workspace_id: str, plugin: CatalogPlugin, mode: str,
                    narrowed: bool) -> WorkspacePlugin:
        return WorkspacePlugin(key=plugin.key, name=plugin.name, description=plugin.description, source=SOURCE_BUILTIN,
                               mode=mode, detail=plugin.detail, components=plugin.components, narrowed=narrowed,
                               grants=await self._grants_of(actor, workspace_id, plugin.key, narrowed))

    async def workspace_plugins(self, actor: str, workspace_id: str) -> tuple[WorkspacePlugin, ...]:
        self._require_admin(actor, workspace_id)
        settings = await self._settings(workspace_id) if self._catalog else {}
        return tuple([await self._view(actor, workspace_id, p, *settings.get(p.key, (MODE_OFF, False)))
                      for p in self._catalog])

    async def set_mode(self, actor: str, workspace_id: str, key: str, mode: str) -> WorkspacePlugin:
        return await self.update(actor, workspace_id, key, mode=mode)

    async def update(self, actor: str, workspace_id: str, key: str, *, mode: str | None = None,
                     grants: Mapping[str, str] | None = None) -> WorkspacePlugin:
        """改一个预置插件的档、给谁用（没给的项不动）。给谁用：选了全体成员就是不收窄，否则收窄到选中的对象；只有使用一档。
        授权与标记分两步写，顺序同空间插件：收窄时先写授权再立标记，放开时先撤标记再写授权，中途失败也不会放大。"""
        self._require_admin(actor, workspace_id)
        plugin = self._by_key.get(key)
        if plugin is None:
            raise Invalid("没有这个插件")
        if mode is None and grants is None:
            raise Invalid("要改档或给谁用")
        if mode is not None and mode not in MODES:
            raise Invalid("档位只能是关闭、全员启用或可选")
        if grants is not None and any(action != "use" for action in grants.values()):
            raise Invalid("预置插件只有使用一档")
        resource = f"{RESOURCE_TYPE}:{key}"
        narrowed = None if grants is None else EVERYONE not in grants
        if narrowed:
            await self._access.set_grants(actor, workspace_id, resource, grants or {})
        values: dict[str, Any] = {"updated_by": actor, "updated_at": func.now()}
        if mode is not None:
            values["mode"] = mode
        if narrowed is not None:
            values["narrowed"] = narrowed
        with in_workspace(workspace_id):
            async with self._sessions.begin() as session:
                await session.execute(
                    insert(PluginInstallation)
                    .values(id=f"pi_{uuid.uuid4().hex}", workspace_id=workspace_id, owner_user_id="", plugin=key,
                            source=SOURCE_BUILTIN, **{"mode": MODE_OFF, **values})
                    .on_conflict_do_update(constraint="uq_plugin_installation", set_=values))
        if narrowed is False:
            await self._access.set_grants(actor, workspace_id, resource, grants or {})
        current_mode, current_narrowed = (await self._settings(workspace_id))[key]
        return await self._view(actor, workspace_id, plugin, current_mode, current_narrowed)

    # ---- 成员 ----

    def _require_member(self, actor: str, workspace_id: str) -> None:
        if not self._access.check(actor, workspace_id, WORKSPACE, "use"):
            raise Forbidden()

    async def my_plugins(self, actor: str, workspace_id: str) -> tuple[MyPlugin, ...]:
        """管理员给了这个人的插件：全员启用的（锁着）和可选的（带他自己的开关）。关闭的不列。"""
        self._require_member(actor, workspace_id)
        modes = await self._modes(workspace_id, actor) if self._catalog else {}
        if not modes:
            return ()
        on = await self._switched_on(workspace_id, actor) if MODE_OPTIONAL in modes.values() else frozenset()
        return tuple(MyPlugin(key=p.key, name=p.name, description=p.description, source=SOURCE_BUILTIN,
                              enabled=modes[p.key] == MODE_ON or p.key in on, locked=modes[p.key] == MODE_ON,
                              commands=p.commands, detail=p.detail, components=p.components)
                     for p in self._catalog if modes.get(p.key, MODE_OFF) != MODE_OFF)

    async def switch(self, actor: str, workspace_id: str, key: str, enabled: bool) -> MyPlugin:
        self._require_member(actor, workspace_id)
        plugin = self._by_key.get(key)
        mode = (await self._modes(workspace_id, actor)).get(key, MODE_OFF) if plugin is not None else MODE_OFF
        if plugin is None or mode == MODE_OFF:
            raise Invalid("没有这个插件，或管理员没有启用它、没有给你用")
        if mode == MODE_ON:
            raise Invalid("这个插件由管理员为全员启用，不能自己关")
        with in_workspace(workspace_id):
            async with self._sessions.begin() as session:
                await session.execute(
                    insert(PluginSwitch).values(workspace_id=workspace_id, user_id=actor, plugin=key, enabled=enabled)
                    .on_conflict_do_update(index_elements=["workspace_id", "user_id", "plugin"],
                                           set_={"enabled": enabled, "updated_at": func.now()}))
        return MyPlugin(key=key, name=plugin.name, description=plugin.description, source=SOURCE_BUILTIN,
                        enabled=enabled, locked=False, commands=plugin.commands, detail=plugin.detail,
                        components=plugin.components)

    # ---- 编运行配置时 ----

    async def effective(self, workspace_id: str, user_id: str) -> tuple[str, ...]:
        """这个人此刻生效的预置插件键（排好序）。每一轮编运行配置都会调：清单为空不查库；空间没设过档只查一次。"""
        if not self._catalog:
            return ()
        modes = await self._modes(workspace_id, user_id)
        if not modes:
            return ()
        optional = {key for key, mode in modes.items() if mode == MODE_OPTIONAL}
        on = await self._switched_on(workspace_id, user_id) if optional else frozenset()
        return tuple(sorted(key for key, mode in modes.items() if mode == MODE_ON or (key in optional and key in on)))
