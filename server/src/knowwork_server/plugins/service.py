"""插件：管理员给空间定每个预置插件的档，成员在上架了的里面自己装、自己卸；每次编运行配置时算出这个人生效的插件。

一个人实际生效的预置插件 = 给了他的（「给谁用」）里，管理员上架了的，减去他没装的：设了默认安装的不用装就有、
自己卸了才没有，其余的自己装了才有。
「给谁用」和空间插件同一套资源授权（资源 plugin:<键>，两种插件保持一致）：没收窄是全空间，收窄后只给选中的
对象，管理员一直有。预置插件只有「使用」一档（官方插件不用插件数据，编辑、管理在它上面没有意义）。
没有任何空间设过档时，一条库都不查（清单为空同理）：可选功能没用上时热路径不变。
"""

import uuid
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, replace
from typing import Any, Protocol

from sqlalchemy import func, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import async_sessionmaker

from ..db.base import in_workspace
from .catalog import CATALOG, SYSTEM_CATALOG, CatalogCommand, CatalogComponent, CatalogPlugin, SystemPlugin
from .models import (
    MODE_OFF,
    MODE_ON,
    MODES,
    SOURCE_BUILTIN,
    TARGET_CLOUD,
    TARGET_DEVICE,
    PluginInstallation,
    PluginSwitch,
)
from .pins import own_pins, set_own_pin, with_pin

WORKSPACE = "workspace"
RESOURCE_TYPE = "plugin"  # 同上传的插件（uploads.py）：预置插件是 plugin:<键>，上传的是 plugin:<插件编号>
SCOPE_WORKSPACE, SCOPE_SYSTEM = "workspace", "system"
EVERYONE = "role:editor"  # 「全体成员」：同技能、MCP、空间插件的「给谁用」


class AccessChecker(Protocol):
    def check(self, user_id: str, workspace_id: str, resource: str, action: str) -> bool: ...

    async def set_grants(self, actor_id: str, workspace_id: str, resource: str,
                         grants: Mapping[str, str]) -> tuple[Any, ...]: ...

    async def list_grants(self, actor_id: str, workspace_id: str, *, subject: str | None = None,
                          resource: str | None = None) -> tuple[Any, ...]: ...


class SystemSwitch(Protocol):
    """系统级插件的开关，由它自己的服务实现（例如品牌）：开没开存在那边，生效也在那边。"""

    async def is_admin(self, actor: str) -> bool: ...

    async def enabled(self) -> bool: ...

    async def set_enabled(self, actor: str, enabled: bool) -> None: ...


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
    targets: tuple[str, ...] = ()  # 适用于哪一端：云端对话 cloud、本机对话 device
    category: str = ""
    pinned: bool = False  # 给所有人固定到侧栏
    scope: str = SCOPE_WORKSPACE  # system 是系统级的（catalog.SystemPlugin）：只有启用、停用，没有给谁用


@dataclass(frozen=True)
class MyPlugin:
    """成员看到的一行：enabled 是装了没有（默认安装的、没自己卸过的也算装了）。"""

    key: str
    name: str
    description: str
    source: str
    enabled: bool
    commands: tuple[CatalogCommand, ...] = ()  # 这个插件带的 / 命令（新对话页列命令用）
    detail: str = ""
    components: tuple[CatalogComponent, ...] = ()
    targets: tuple[str, ...] = ()
    own_settings: bool = False  # 有自己的设置页（桌面端打开）
    category: str = ""
    pinned: bool = False  # 在我的侧栏里（管理员给所有人固定的，或自己固定的）
    pinned_for_all: bool = False  # 管理员给所有人固定的


@dataclass(frozen=True)
class Setting:
    """空间里一个预置插件定成了什么样。"""

    mode: str
    narrowed: bool = False  # 给谁用收窄了没有
    pinned: bool = False


def _system_view(plugin: SystemPlugin, enabled: bool) -> WorkspacePlugin:
    return WorkspacePlugin(key=plugin.key, name=plugin.name, description=plugin.description, source=SOURCE_BUILTIN,
                           mode=MODE_ON if enabled else MODE_OFF, detail=plugin.detail, category=plugin.category,
                           scope=SCOPE_SYSTEM)


class PluginService:
    def __init__(self, sessionmaker: async_sessionmaker, access: AccessChecker, *,
                 catalog: Sequence[CatalogPlugin] = CATALOG,
                 system_catalog: Sequence[SystemPlugin] = SYSTEM_CATALOG) -> None:
        self._sessions = sessionmaker
        self._access = access
        self._catalog = tuple(catalog)
        self._by_key = {plugin.key: plugin for plugin in self._catalog}
        self._system_catalog = tuple(system_catalog)
        self._switches_of_system: dict[str, SystemSwitch] = {}

    def add_system(self, key: str, switch: SystemSwitch) -> None:
        """登记一个系统级插件的开关（装配时调）。没登记的不列。"""
        if key not in {plugin.key for plugin in self._system_catalog}:
            raise ValueError(f"系统级插件目录里没有 {key}")
        self._switches_of_system = {**self._switches_of_system, key: switch}

    # ---- 系统级插件 ----

    async def _system_plugins(self, actor: str) -> tuple[WorkspacePlugin, ...]:
        return tuple([_system_view(plugin, await switch.enabled()) for plugin in self._system_catalog
                      if (switch := self._switches_of_system.get(plugin.key)) and await switch.is_admin(actor)])

    async def _update_system(self, actor: str, key: str, mode: str | None, other_changes: bool) -> WorkspacePlugin:
        plugin = next(p for p in self._system_catalog if p.key == key)
        switch = self._switches_of_system[key]
        if not await switch.is_admin(actor):
            raise Forbidden("只有系统管理员能管理这个插件")
        if other_changes or mode not in (MODE_ON, MODE_OFF):
            raise Invalid("这个插件管整个平台，只能启用或停用")
        await switch.set_enabled(actor, mode == MODE_ON)
        return _system_view(plugin, mode == MODE_ON)

    # ---- 读库 ----

    async def _settings(self, workspace_id: str) -> dict[str, Setting]:
        """这个空间各预置插件的设置：没设过的是目录里的默认档、全空间，默认关闭的不在里面。清单以外的旧键不算。"""
        with in_workspace(workspace_id):
            async with self._sessions() as session:
                rows = await session.execute(
                    select(PluginInstallation.plugin, PluginInstallation.mode, PluginInstallation.narrowed,
                           PluginInstallation.pinned).where(
                        PluginInstallation.workspace_id == workspace_id, PluginInstallation.owner_user_id == "",
                        PluginInstallation.source == SOURCE_BUILTIN))
        defaults = {p.key: Setting(p.default_mode) for p in self._catalog if p.default_mode != MODE_OFF}
        return defaults | {plugin: Setting(*values) for plugin, *values in rows if plugin in self._by_key}

    async def _given(self, workspace_id: str, user_id: str) -> dict[str, Setting]:
        """给了这个人的、上架了的预置插件（收窄后没给他的不算，管理员一直有）。"""
        settings = await self._settings(workspace_id)
        return {key: setting for key, setting in settings.items()
                if setting.mode != MODE_OFF and (not setting.narrowed or self._granted(user_id, workspace_id, key))}

    def _granted(self, user_id: str, workspace_id: str, key: str) -> bool:
        return (self._access.check(user_id, workspace_id, WORKSPACE, "edit")
                or self._access.check(user_id, workspace_id, f"{RESOURCE_TYPE}:{key}", "use"))

    async def _switches(self, workspace_id: str, user_id: str) -> dict[str, bool]:
        """他自己装过（真）、卸过（假）的；没动过的没有，看管理员设没设默认安装。"""
        with in_workspace(workspace_id):
            async with self._sessions() as session:
                rows = await session.execute(select(PluginSwitch.plugin, PluginSwitch.enabled).where(
                    PluginSwitch.workspace_id == workspace_id, PluginSwitch.user_id == user_id))
        return dict(rows.all())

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

    async def _view(self, actor: str, workspace_id: str, plugin: CatalogPlugin, setting: Setting) -> WorkspacePlugin:
        return WorkspacePlugin(key=plugin.key, name=plugin.name, description=plugin.description, source=SOURCE_BUILTIN,
                               mode=setting.mode, detail=plugin.detail, components=plugin.components,
                               narrowed=setting.narrowed, pinned=setting.pinned,
                               targets=plugin.targets, category=plugin.category,
                               grants=await self._grants_of(actor, workspace_id, plugin.key, setting.narrowed))

    async def workspace_plugins(self, actor: str, workspace_id: str) -> tuple[WorkspacePlugin, ...]:
        self._require_admin(actor, workspace_id)
        settings = await self._settings(workspace_id) if self._catalog else {}
        return (*[await self._view(actor, workspace_id, p, settings.get(p.key, Setting(MODE_OFF)))
                  for p in self._catalog], *await self._system_plugins(actor))

    async def set_mode(self, actor: str, workspace_id: str, key: str, mode: str) -> WorkspacePlugin:
        return await self.update(actor, workspace_id, key, mode=mode)

    async def update(self, actor: str, workspace_id: str, key: str, *, mode: str | None = None,
                     grants: Mapping[str, str] | None = None, pinned: bool | None = None) -> WorkspacePlugin:
        """改一个预置插件的档、给谁用、给不给所有人固定到侧栏（没给的项不动；固定了就是默认安装，pins.py）。给谁用：选了全体成员就是不收窄，否则收窄到选中的对象；只有使用一档。
        授权与标记分两步写，顺序同空间插件：收窄时先写授权再立标记，放开时先撤标记再写授权，中途失败也不会放大。"""
        if key in self._switches_of_system:
            return await self._update_system(actor, key, mode, grants is not None or pinned is not None)
        self._require_admin(actor, workspace_id)
        plugin = self._by_key.get(key)
        if plugin is None:
            raise Invalid("没有这个插件")
        if mode is None and grants is None and pinned is None:
            raise Invalid("要改档、给谁用或固定")
        if mode is not None and mode not in MODES:
            raise Invalid("状态只能是未上架、已上架或已上架并默认安装")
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
        values = with_pin(values, pinned)
        with in_workspace(workspace_id):
            async with self._sessions.begin() as session:
                await session.execute(
                    insert(PluginInstallation)
                    .values(id=f"pi_{uuid.uuid4().hex}", workspace_id=workspace_id, owner_user_id="", plugin=key,
                            source=SOURCE_BUILTIN, **{"mode": plugin.default_mode, **values})
                    .on_conflict_do_update(constraint="uq_plugin_installation", set_=values))
        if narrowed is False:
            await self._access.set_grants(actor, workspace_id, resource, grants or {})
        return await self._view(actor, workspace_id, plugin, (await self._settings(workspace_id))[key])

    # ---- 成员 ----

    def _require_member(self, actor: str, workspace_id: str) -> None:
        if not self._access.check(actor, workspace_id, WORKSPACE, "use"):
            raise Forbidden()

    async def my_plugins(self, actor: str, workspace_id: str) -> tuple[MyPlugin, ...]:
        """管理员给了这个人的插件：上架了的都列，带他装了没有。未上架的不列。"""
        self._require_member(actor, workspace_id)
        given = await self._given(workspace_id, actor) if self._catalog else {}
        if not given:
            return ()
        switches = await self._switches(workspace_id, actor)
        pins = await own_pins(self._sessions, workspace_id, actor)
        return tuple(MyPlugin(key=p.key, name=p.name, description=p.description, source=SOURCE_BUILTIN,
                              enabled=switches.get(p.key, given[p.key].mode == MODE_ON),
                              commands=p.commands, detail=p.detail, components=p.components,
                              targets=p.targets, own_settings=p.own_settings, category=p.category,
                              pinned=pins.get(p.key, given[p.key].pinned), pinned_for_all=given[p.key].pinned)
                     for p in self._catalog if p.key in given)

    async def _mine(self, actor: str, workspace_id: str, key: str) -> MyPlugin:
        mine = next((p for p in await self.my_plugins(actor, workspace_id) if p.key == key), None)
        if mine is None:
            raise Invalid("没有这个插件，或管理员没有上架它、没有给你用")
        return mine

    async def switch(self, actor: str, workspace_id: str, key: str, enabled: bool) -> MyPlugin:
        mine = await self._mine(actor, workspace_id, key)
        with in_workspace(workspace_id):
            async with self._sessions.begin() as session:
                await session.execute(
                    insert(PluginSwitch).values(workspace_id=workspace_id, user_id=actor, plugin=key, enabled=enabled)
                    .on_conflict_do_update(index_elements=["workspace_id", "user_id", "plugin"],
                                           set_={"enabled": enabled, "updated_at": func.now()}))
        return replace(mine, enabled=enabled)

    async def pin(self, actor: str, workspace_id: str, key: str, pinned: bool) -> MyPlugin:
        """固定到自己的侧栏、取消固定（管理员给所有人固定的也能取消，只影响自己）。"""
        mine = await self._mine(actor, workspace_id, key)
        await set_own_pin(self._sessions, workspace_id, actor, key, pinned, for_all=mine.pinned_for_all)
        return replace(mine, pinned=pinned)

    # ---- 编运行配置时 ----

    async def effective(self, workspace_id: str, user_id: str, device: bool = False) -> tuple[str, ...]:
        """这个人此刻生效的预置插件键（排好序），只算适用于这一端的：device 是在用户设备上执行的本机对话，否则是云端对话。
        每一轮编运行配置都会调：清单为空不查库；这一端一个都没上架时只查一次。"""
        if not self._catalog:
            return ()
        side = TARGET_DEVICE if device else TARGET_CLOUD
        given = {key: setting for key, setting in (await self._given(workspace_id, user_id)).items()
                 if side in self._by_key[key].targets}
        if not given:
            return ()
        switches = await self._switches(workspace_id, user_id)
        return tuple(sorted(key for key, setting in given.items()
                            if switches.get(key, setting.mode == MODE_ON)))
