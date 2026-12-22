"""预置插件的 @：哪些能在输入框里点名，和点名后告诉模型优先用哪些工具（方案 tech-design-preset-plugins 4.6）。

规则在这一处，不为单个插件写特例：有给模型的工具、又没有自己 / 命令的预置插件能 @（有命令的已经有主动启动的入口，不再给
第二个）。对这个人生效的才列；配置不全、这一端做不到而收掉的工具不算，一个工具都不剩的不列。编号就是插件的键。
"""

from collections.abc import Awaitable, Callable

from .catalog import CATALOG, CatalogPlugin
from .hooks import PresetPluginHooks

EffectiveOf = Callable[[str, str], Awaitable[tuple[str, ...]]]


class PresetMentions:
    def __init__(self, effective: EffectiveOf, hooks: PresetPluginHooks,
                 catalog: tuple[CatalogPlugin, ...] = CATALOG) -> None:
        self._effective = effective
        self._hooks = hooks
        self._catalog = tuple(plugin for plugin in catalog if plugin.mentionable)

    async def usable(self, workspace_id: str, user_id: str, device: bool) -> dict[str, tuple[str, tuple[str, ...]]]:
        """这个人在云端或本机对话里能 @ 的：键 →（显示的名字，此刻能用的工具名）。发消息时按它核对。"""
        return await self._usable(await self._enabled(workspace_id, user_id), workspace_id, user_id, device)

    async def _enabled(self, workspace_id: str, user_id: str) -> frozenset[str]:
        return frozenset(await self._effective(workspace_id, user_id)) if self._catalog else frozenset()

    async def _usable(self, on: frozenset[str], workspace_id: str, user_id: str,
                      device: bool) -> dict[str, tuple[str, tuple[str, ...]]]:
        found = {}
        for plugin in self._catalog:
            if plugin.key not in on:
                continue
            denied = (await self._hooks.for_session(workspace_id, user_id, (plugin.key,), device)).denied
            tools = tuple(tool for tool in plugin.tools if tool not in denied)
            if tools:
                found[plugin.key] = (plugin.name, tools)
        return found

    async def listing(self, workspace_id: str, user_id: str) -> list[dict]:
        """@ 菜单的候选。菜单不分云端、本机（新对话页还没定在哪执行），有一端能用就列；发消息时再按那段对话核对。"""
        on = await self._enabled(workspace_id, user_id)
        cloud = await self._usable(on, workspace_id, user_id, False)
        device = await self._usable(on, workspace_id, user_id, True)
        listed = []
        for plugin in self._catalog:
            tools = {tool for side in (cloud, device) for tool in side.get(plugin.key, ("", ()))[1]}
            if tools:
                listed.append({"id": plugin.key, "title": plugin.name, "tools": [t for t in plugin.tools if t in tools]})
        return listed
