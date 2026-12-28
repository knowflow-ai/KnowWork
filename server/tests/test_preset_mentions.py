"""预置插件的 @（plugins/mentions.py）：按规则自动进菜单，只列对这个人生效、此刻有工具可用的。"""

import pytest

from knowwork_server.plugins.catalog import CATALOG, CatalogCommand, CatalogPlugin
from knowwork_server.plugins.hooks import PresetPluginHooks
from knowwork_server.plugins.mentions import PresetMentions

SEARCH = CatalogPlugin(key="look", name="查一查", description="", tools=("look_up", "look_at"))
COMMAND = CatalogPlugin(key="todo-run", name="有命令的", description="", tools=("run_it",),
                        commands=(CatalogCommand("run", "跑"),))
PLAIN = CatalogPlugin(key="silent", name="没有工具的", description="")
CATALOG_UNDER_TEST = (SEARCH, COMMAND, PLAIN)


def test_the_rule_on_the_real_catalog():
    assert {p.key for p in CATALOG if p.mentionable} == {"web-search", "computer-use", "conversation-history"}, "长任务目标有 /goal，不再给第二个入口"


@pytest.mark.anyio
async def test_only_enabled_plugins_with_usable_tools_can_be_mentioned():
    on = {"look", "todo-run", "silent"}
    denied = {False: {"look_up", "look_at"}, True: {"look_up"}}

    async def effective(workspace_id, user_id, device):
        return tuple(sorted(on))

    async def denied_of(workspace_id, user_id, device):
        return denied[device]

    hooks = PresetPluginHooks(frozenset(p.key for p in CATALOG_UNDER_TEST))
    hooks.register("look", denied=denied_of)
    presets = PresetMentions(effective, hooks, CATALOG_UNDER_TEST)
    assert await presets.usable("w", "u", False) == {}, "工具全收掉了就不能 @"
    assert await presets.usable("w", "u", True) == {"look": ("查一查", ("look_at",))}
    assert await presets.listing("w", "u") == [{"id": "look", "title": "查一查", "tools": ["look_at"]}]
    denied[False] = set()
    assert (await presets.listing("w", "u"))[0]["tools"] == ["look_up", "look_at"]
    on.remove("look")
    assert await presets.listing("w", "u") == [], "没对他生效的不列"


@pytest.mark.anyio
async def test_nothing_is_queried_when_no_plugin_qualifies():
    async def effective(workspace_id, user_id, device):
        raise AssertionError("没有能 @ 的预置插件时不该去查")

    assert await PresetMentions(effective, PresetPluginHooks(frozenset()), (COMMAND, PLAIN)).listing("w", "u") == []
