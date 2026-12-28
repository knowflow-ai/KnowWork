"""插件：管理员给空间定预置插件的档，成员在上架到市场的里面自己装；编运行配置时算出每个人生效的插件，进开会话的合同。"""

import json
import uuid

import httpx
import pytest
from fastapi import FastAPI, Header

from knowwork_server.access.service import AccessService
from knowwork_server.auth.principal import Principal
from knowwork_server.kernel.contract import SessionSpec, UploadRef
from knowwork_server.kernel.wire import session_body
from knowwork_server.plugins import CatalogPlugin, PluginService, build_me_router, build_router
from knowwork_server.plugins.catalog import CatalogCommand
from knowwork_server.profile.compiler import ProfileFacts, compile_profile
from knowwork_server.profile.snapshot import ProfileUpload

pytestmark = pytest.mark.anyio
# 测管理员怎么改档，从未上架开始；真目录里的默认档见 test_presets_reach_everyone_by_default
CATALOG = (CatalogPlugin("goal", "长任务目标", "记目标", default_mode="off",
                         commands=(CatalogCommand("goal", "记目标", definition_id="g"),)),
           CatalogPlugin("plan", "规划模式", "先出计划", default_mode="off"))


@pytest.fixture
async def env(sessionmaker):
    ws = "ws_" + uuid.uuid4().hex[:10]
    access = AccessService(sessionmaker)
    assert await access.reload()
    await access.create_workspace(workspace_id=ws, name="插件", owner_user_id="boss")
    await access.add_member("boss", ws, "alice", "editor")
    await access.add_member("boss", ws, "bob", "editor")
    access.add_resource_types(frozenset({"plugin"}))  # build_plugins 里登记的资源类型（plugin:<键或编号>）
    service = PluginService(sessionmaker, access, catalog=CATALOG)

    async def principal(x_user: str = Header()) -> Principal:
        return Principal(user_id=x_user, auth_method="session")

    app = FastAPI()
    app.include_router(build_me_router(service, principal))
    app.include_router(build_router(service, principal))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://kw") as http:
        yield ws, http, service, sessionmaker, access


async def test_admin_sets_modes_and_members_switch_optional_ones(env):
    ws, http, service, *_ = env
    admin, alice, bob = {"x-user": "boss"}, {"x-user": "alice"}, {"x-user": "bob"}
    base = f"/api/workspaces/{ws}"

    listed = (await http.get(f"{base}/plugins", headers=admin)).json()["plugins"]
    assert [(p["key"], p["mode"]) for p in listed] == [("goal", "off"), ("plan", "off")], "没设过就是目录里的默认档"
    assert (await http.get(f"{base}/me/plugins", headers=alice)).json() == {"plugins": []}
    assert await service.effective(ws, "alice") == ()

    assert (await http.put(f"{base}/plugins/goal", json={"mode": "on"}, headers=admin)).status_code == 200
    assert (await http.put(f"{base}/plugins/plan", json={"mode": "optional"}, headers=admin)).json()["mode"] == "optional"
    mine = (await http.get(f"{base}/me/plugins", headers=alice)).json()["plugins"]
    assert [(p["key"], p["enabled"]) for p in mine] == [("goal", True), ("plan", False)], "默认安装的不用装就有"
    assert mine[0]["commands"] == [{"name": "goal", "description": "记目标", "hint": None, "definition_id": "g"}], \
        "插件带的 / 命令一起给（新对话页列命令用）"

    assert (await http.put(f"{base}/me/plugins/plan", json={"enabled": True}, headers=alice)).json()["enabled"] is True
    assert await service.effective(ws, "alice") == ("goal", "plan")
    assert await service.effective(ws, "bob") == ("goal",), "别人的开关不影响他"

    # 默认安装的自己能卸，只影响他自己；卸过的，管理员重新设一遍默认安装也不会再装回来，自己装得回来
    assert (await http.put(f"{base}/me/plugins/goal", json={"enabled": False}, headers=bob)).json()["enabled"] is False
    assert await service.effective(ws, "bob") == ()
    assert await service.effective(ws, "alice") == ("goal", "plan")
    for mode in ("optional", "on"):
        await http.put(f"{base}/plugins/goal", json={"mode": mode}, headers=admin)
    assert await service.effective(ws, "bob") == ()
    assert await service.effective(ws, "alice") == ("goal", "plan")
    await http.put(f"{base}/me/plugins/goal", json={"enabled": True}, headers=bob)
    assert await service.effective(ws, "bob") == ("goal",)

    # 管理员改成未上架：装了的也不再生效；再上架时，之前装过的人还是装着
    await http.put(f"{base}/plugins/plan", json={"mode": "off"}, headers=admin)
    assert await service.effective(ws, "alice") == ("goal",)
    off = await http.put(f"{base}/me/plugins/plan", json={"enabled": True}, headers=alice)
    assert off.status_code == 422
    await http.put(f"{base}/plugins/plan", json={"mode": "optional"}, headers=admin)
    assert await service.effective(ws, "alice") == ("goal", "plan")


async def test_admin_pins_for_everyone_and_members_pin_or_opt_out(env):
    ws, http, service, *_ = env
    admin, alice, bob = {"x-user": "boss"}, {"x-user": "alice"}, {"x-user": "bob"}
    base = f"/api/workspaces/{ws}"

    async def seen(who) -> dict:
        found = (await http.get(f"{base}/me/plugins", headers=who)).json()["plugins"]
        return {p["key"]: (p["pinned"], p["pinned_for_all"]) for p in found}

    # 管理员固定的同时就是默认安装；没固定时点过取消的，不算「不要」
    await http.put(f"{base}/plugins/goal", json={"mode": "optional"}, headers=admin)
    await http.put(f"{base}/me/plugins/goal/pin", json={"pinned": False}, headers=bob)
    put = await http.put(f"{base}/plugins/goal", json={"pinned": True}, headers=admin)
    assert (put.json()["mode"], put.json()["pinned"]) == ("on", True), put.text
    assert await seen(alice) == await seen(bob) == {"goal": (True, True)}
    assert await service.effective(ws, "alice") == ("goal",)

    # 自己取消只影响自己，管理员再固定一遍也不塞回来
    off = await http.put(f"{base}/me/plugins/goal/pin", json={"pinned": False}, headers=alice)
    assert (off.json()["pinned"], off.json()["pinned_for_all"]) == (False, True)
    await http.put(f"{base}/plugins/goal", json={"pinned": True}, headers=admin)
    assert (await seen(alice), await seen(bob)) == ({"goal": (False, True)}, {"goal": (True, True)})

    # 改给谁用不动固定；取消默认安装就不再给所有人固定，自己固定的留着
    await http.put(f"{base}/plugins/goal", json={"grants": [{"subject": "role:editor"}]}, headers=admin)
    assert await seen(bob) == {"goal": (True, True)}
    await http.put(f"{base}/me/plugins/goal/pin", json={"pinned": True}, headers=alice)
    await http.put(f"{base}/plugins/goal", json={"mode": "optional"}, headers=admin)
    assert (await seen(alice), await seen(bob)) == ({"goal": (True, False)}, {"goal": (False, False)})

    assert (await http.put(f"{base}/plugins/goal", json={"pinned": True}, headers=alice)).status_code == 403
    assert (await http.put(f"{base}/me/plugins/plan/pin", json={"pinned": True}, headers=alice)).status_code == 422


async def test_permissions_and_validation(env):
    ws, http, *_ = env
    base = f"/api/workspaces/{ws}"
    assert (await http.get(f"{base}/plugins", headers={"x-user": "alice"})).status_code == 403, "成员不能管理空间的插件"
    assert (await http.put(f"{base}/plugins/goal", json={"mode": "on"}, headers={"x-user": "alice"})).status_code == 403
    assert (await http.get(f"{base}/me/plugins", headers={"x-user": "mallory"})).status_code == 403
    assert (await http.put(f"{base}/plugins/nope", json={"mode": "on"}, headers={"x-user": "boss"})).status_code == 422
    assert (await http.put(f"{base}/plugins/goal", json={"mode": "maybe"}, headers={"x-user": "boss"})).status_code == 422


async def test_who_can_use_a_builtin_plugin(env):
    """预置插件也接进资源授权（plugin:<键>），和空间插件同一套「给谁用」：收窄后没给的人不生效、插件页看不到、自己开不了；
    管理员一直有；资源授权页授的同一张表。预置插件只有「使用」一档（官方插件不用插件数据，编辑、管理没有意义）。"""
    ws, http, service, _, access = env
    admin, alice, bob = {"x-user": "boss"}, {"x-user": "alice"}, {"x-user": "bob"}
    base = f"/api/workspaces/{ws}"
    await http.put(f"{base}/plugins/goal", json={"mode": "on"}, headers=admin)
    await http.put(f"{base}/plugins/plan", json={"mode": "optional"}, headers=admin)
    listed = {p["key"]: p for p in (await http.get(f"{base}/plugins", headers=admin)).json()["plugins"]}
    assert (listed["goal"]["narrowed"], listed["goal"]["grants"]) == (False, [{"subject": "role:editor", "action": "use"}])

    only_alice = {"grants": [{"subject": "user:alice", "action": "use"}]}
    narrowed = await http.put(f"{base}/plugins/goal", json=only_alice, headers=admin)
    assert narrowed.status_code == 200, narrowed.text
    assert (narrowed.json()["mode"], narrowed.json()["narrowed"], narrowed.json()["grants"]) == \
        ("on", True, only_alice["grants"]), "改给谁用不动档"
    assert (await service.effective(ws, "alice"), await service.effective(ws, "bob")) == (("goal",), ())
    assert await service.effective(ws, "boss") == ("goal",), "管理员一直有"
    assert [p["key"] for p in (await http.get(f"{base}/me/plugins", headers=bob)).json()["plugins"]] == ["plan"]

    await http.put(f"{base}/plugins/plan", json=only_alice, headers=admin)
    refused = await http.put(f"{base}/me/plugins/plan", json={"enabled": True}, headers=bob)
    assert refused.status_code == 422, "没给他的自己装不了"

    await access.grant("boss", ws, "user:bob", "plugin:goal", "use")  # 资源授权页授的同一张表
    assert await service.effective(ws, "bob") == ("goal",)

    tiered = await http.put(f"{base}/plugins/goal", json={"grants": [{"subject": "user:bob", "action": "edit"}]},
                            headers=admin)
    assert tiered.status_code == 422 and "使用" in tiered.json()["detail"]
    assert (await http.put(f"{base}/plugins/goal", json=only_alice, headers=alice)).status_code == 403
    assert (await http.put(f"{base}/plugins/goal", json={}, headers=admin)).status_code == 422, "什么都没给"

    widened = await http.put(f"{base}/plugins/goal", json={"grants": [{"subject": "role:editor", "action": "use"}]},
                             headers=admin)
    assert widened.json()["narrowed"] is False
    assert await service.effective(ws, "bob") == ("goal",)


async def test_a_plugin_can_be_on_by_default_and_only_on_the_users_device(env):
    """目录里写了默认打开的：没设过的空间就是开着，管理员能关、关了就是关；只适用于本机对话的，云端对话当它没开。"""
    ws, _, _, sessionmaker, access = env
    service = PluginService(sessionmaker, access, catalog=(
        *CATALOG, CatalogPlugin("computer-use", "电脑操作", "操作应用", default_mode="on", targets=("device",))))
    assert await service.effective(ws, "alice", True) == ("computer-use",)
    assert await service.effective(ws, "alice") == ()
    assert {p.key: p.mode for p in await service.workspace_plugins("boss", ws)}["computer-use"] == "on"
    assert [(p.key, p.enabled) for p in await service.my_plugins("alice", ws)] == [("computer-use", True)]

    only_alice = await service.update("boss", ws, "computer-use", grants={"user:alice": "use"})
    assert (only_alice.mode, only_alice.narrowed) == ("on", True), "只改给谁用，档还是默认的"
    assert await service.effective(ws, "bob", True) == ()
    await service.set_mode("boss", ws, "computer-use", "off")
    assert await service.effective(ws, "alice", True) == ()


async def test_presets_reach_everyone_by_default(env):
    """预置插件没人设过时全体成员都装好，成员能自己卸；电脑操作只在本机对话里有。"""
    from knowwork_server.plugins.catalog import CATALOG as REAL_CATALOG

    ws, _, _, sessionmaker, access = env
    service = PluginService(sessionmaker, access, catalog=REAL_CATALOG)
    assert {p.mode for p in await service.workspace_plugins("boss", ws)} == {"on"}
    keys = {p.key for p in REAL_CATALOG}
    for user in ("alice", "bob"):
        assert set(await service.effective(ws, user, True)) == keys
        assert set(await service.effective(ws, user)) == keys - {"computer-use"}


async def test_workspaces_do_not_see_each_other(env):
    ws, http, service, _, access = env
    other = "ws_" + uuid.uuid4().hex[:10]
    await access.create_workspace(workspace_id=other, name="另一个", owner_user_id="boss")
    await http.put(f"/api/workspaces/{ws}/plugins/goal", json={"mode": "on"}, headers={"x-user": "boss"})
    assert await service.effective(ws, "boss") == ("goal",)
    assert await service.effective(other, "boss") == ()


async def test_an_empty_catalog_never_touches_the_database():
    class Exploding:
        def __call__(self):
            raise AssertionError("清单为空时不该查库")

        begin = __call__

    service = PluginService(Exploding(), access=None, catalog=())
    assert await service.effective("ws", "u") == ()


def test_builtin_components_copy_the_official_chinese_meta():
    """预置插件组件清单的标题和说明照抄官方包 locale/zh.json 的 meta：升级 DSH 后对不上就跟着改。"""
    from pathlib import Path

    from knowwork_server.plugins.catalog import CATALOG as REAL_CATALOG

    modules = Path(__file__).resolve().parents[2] / "runtime-host" / "node_modules"
    for plugin in REAL_CATALOG:
        assert plugin.detail and (plugin.components or plugin.key == "conversation-history"), plugin.key
        for component in plugin.components:
            meta = json.loads((modules / component.module / "locale" / "zh.json").read_text("utf-8"))["meta"]
            assert (component.title, component.description) == (meta["title"], meta["description"]), component.module


def test_the_skills_version_follows_the_skill_list_only():
    """技能清单的版本（开会话合同的 skills_version）：装了、换了技能就变；只是这一轮选了哪个技能、插件变了不变。"""
    from types import SimpleNamespace

    from knowwork_server.profile.snapshot import TurnSelection

    def skill(name, version="1"):
        return SimpleNamespace(name=name, version=version, digest=("d" * 63) + version[-1], description="x", scope="personal")

    def compiled(skills, **extra):
        return compile_profile(ProfileFacts(workspace_id="w", user_id="u", role="editor", member=True, skills=skills, **extra))

    base = compiled((skill("weekly"),))
    assert base.skills_version == compiled((skill("weekly"),)).skills_version
    assert base.skills_version != compiled((skill("weekly"), skill("doc-outline"))).skills_version, "装了新技能"
    assert base.skills_version != compiled((skill("weekly", "2"),)).skills_version, "换了新版本"
    assert base.skills_version == compiled((skill("weekly"),), plugins=("goal",)).skills_version, "插件变了不算"
    assert base.skills_version == compiled((skill("weekly"),), selection=TurnSelection(skills=("weekly",))).skills_version, \
        "这一轮选了哪个技能不算"


def test_plugins_enter_the_profile_and_the_session_contract():
    plain = compile_profile(ProfileFacts(workspace_id="w", user_id="u", role="editor", member=True))
    with_plugins = compile_profile(ProfileFacts(workspace_id="w", user_id="u", role="editor", member=True,
                                                plugins=("plan", "goal", "goal")))
    assert with_plugins.plugins == ("goal", "plan"), "排序去重"
    assert "plugins" not in plain.payload() and "plugins" not in plain.host_payload(), \
        "没有插件时快照里不带这一项：加字段之前的版本号不变"
    assert plain.version != with_plugins.version and plain.host_version != with_plugins.host_version, \
        "插件变了，宿主会话要重开"

    assert "plugins" not in session_body(SessionSpec(session_id="c1"))
    assert session_body(SessionSpec(session_id="c1", plugins=("goal",)))["plugins"] == ["goal"]
    with pytest.raises(ValueError):
        SessionSpec(session_id="c1", plugins=("Bad Key",))


async def test_plugin_hooks_give_settings_and_denied_tools_only_for_enabled_keys():
    """预置插件的会话钩子（plugins/hooks.py）：插件模块登记「会话设置」「配置不全时收掉的工具」两个回调，编档案时只对这个人
    生效的键调用；没登记的键、没生效的键都不调。目录里没有的键、重复登记、设置超过上限都是插件的错，直接报出来。"""
    from knowwork_server.plugins.hooks import MAX_SETTINGS_BYTES, PresetPluginHooks

    calls = []

    async def settings(workspace_id, user_id):
        calls.append(("settings", workspace_id, user_id))
        return {"fetch": "remote"}

    async def denied(workspace_id, user_id, device):
        calls.append(("denied", workspace_id, user_id, device))
        return ["web_search"]

    async def empty(workspace_id, user_id):
        return {}

    hooks = PresetPluginHooks(keys=frozenset({"goal", "plan", "web-search"}))
    hooks.register("web-search", settings=settings, denied=denied)
    hooks.register("plan", settings=empty)
    facts = await hooks.for_session("w", "u", ("goal", "plan", "web-search"))
    assert facts.settings == {"web-search": {"fetch": "remote"}}, "设置为空的不带"
    assert facts.denied == ("web_search",)
    assert calls == [("settings", "w", "u"), ("denied", "w", "u", False)]
    await hooks.for_session("w", "u", ("web-search",), True)
    assert calls[-1] == ("denied", "w", "u", True), "在用户设备上执行的告诉回调：有的条件只管云端"
    calls.clear()
    off = await hooks.for_session("w", "u", ("goal",))
    assert off.settings == {} and off.denied == () and calls == [], "没生效的插件不调它的回调"

    with pytest.raises(ValueError):
        hooks.register("nope", settings=empty)
    with pytest.raises(ValueError):
        hooks.register("plan", denied=denied)

    async def huge(workspace_id, user_id):
        return {"x": "a" * MAX_SETTINGS_BYTES}

    big = PresetPluginHooks(keys=frozenset({"goal"}))
    big.register("goal", settings=huge)
    with pytest.raises(ValueError):
        await big.for_session("w", "u", ("goal",))


def test_plugin_settings_and_denied_tools_enter_the_profile_and_the_session_contract():
    """插件的会话设置进运行配置的宿主部分（变了宿主会话按新合同重开）与开会话合同的 pluginSettings；没有时快照里不带这一项，
    加字段之前存下的版本号不变。配置不全时插件要收掉的工具并进 denied_tools。"""
    def compiled(**extra):
        return compile_profile(ProfileFacts(workspace_id="w", user_id="u", role="editor", member=True, **extra))

    plain = compiled(plugins=("goal",))
    assert "plugin_settings" not in plain.payload() and "plugin_settings" not in plain.host_payload()
    remote = compiled(plugins=("goal",), plugin_settings={"goal": {"mode": "b", "a": 1}})
    assert remote.host_payload()["plugin_settings"] == {"goal": {"mode": "b", "a": 1}}
    assert plain.host_version != remote.host_version
    assert remote.host_version != compiled(plugins=("goal",), plugin_settings={"goal": {"mode": "c"}}).host_version, \
        "设置变了宿主会话要重开"
    assert "web_search" in compiled(plugin_denied=("web_search",)).denied_tools

    assert "pluginSettings" not in session_body(SessionSpec(session_id="c1"))
    assert session_body(SessionSpec(session_id="c1", plugin_settings={"web-search": {"fetch": "remote"}}))[
        "pluginSettings"] == {"web-search": {"fetch": "remote"}}
    with pytest.raises(ValueError):
        SessionSpec(session_id="c1", plugin_settings={"Bad Key": {}})


def test_catalog_tools_are_the_official_tool_names():
    """预置插件目录里声明的工具名（桌面端按它禁掉本空间没开的插件）要和官方组件登记的工具名一致：升级 DSH 后改了名就跟着改。"""
    from pathlib import Path

    from knowwork_server.conversations.history_tools import PLUGIN_KEY, READ_NAME, SEARCH_NAME
    from knowwork_server.plugins.catalog import CATALOG as REAL_CATALOG

    modules = Path(__file__).resolve().parents[2] / "runtime-host" / "node_modules"
    for plugin in REAL_CATALOG:
        if plugin.key == PLUGIN_KEY:  # 工具是业务服务自己登记的，不来自官方组件
            assert plugin.tools == (SEARCH_NAME, READ_NAME)
            continue
        code = "".join(path.read_text("utf-8") for component in plugin.components
                       for path in (modules / component.module / "lib").rglob("*.js"))
        for tool in plugin.tools:
            assert f'"{tool}"' in code or f"'{tool}'" in code, (plugin.key, tool)


def test_every_catalog_command_can_be_taken_away_from_a_local_conversation():
    """本机会话所在空间没开的插件，命令按官方稳定编号收掉：目录里的命令都要写编号，漏了就收不掉。"""
    from knowwork_server.plugins.catalog import CATALOG as REAL_CATALOG
    from knowwork_server.plugins.catalog import plugin_denials

    assert all(command.definition_id for plugin in REAL_CATALOG for command in plugin.commands)
    goal = plugin_denials()["goal"]
    assert set(goal.deny) == {"get_goal", "create_goal", "update_goal"}
    assert session_body(SessionSpec(session_id="c1", policy=goal))["policy"]["denyCommands"] == ["@deepseek-ai/dsh-command-goal"]
    assert "denyCommands" not in session_body(SessionSpec(session_id="c1"))["policy"], "没有要收的就不写"


def test_shared_host_uploads_enter_the_profile_and_the_session_contract():
    """进共享宿主的空间插件（包名 + 试装通过的那份包的摘要）进运行配置的宿主部分与开会话合同：换了版本（摘要变了）宿主
    会话要按新合同重开，下一句就用上新版本。没有时快照里不带这一项，版本号不变。"""
    digest = "a" * 64
    plain = compile_profile(ProfileFacts(workspace_id="w", user_id="u", role="editor", member=True))
    one = compile_profile(ProfileFacts(workspace_id="w", user_id="u", role="editor", member=True,
                                       uploads=(ProfileUpload(name="kw-desk", digest=digest),)))
    upgraded = compile_profile(ProfileFacts(workspace_id="w", user_id="u", role="editor", member=True,
                                            uploads=(ProfileUpload(name="kw-desk", digest="b" * 64),)))
    assert "uploads" not in plain.payload() and "uploads" not in plain.host_payload()
    assert one.host_payload()["uploads"] == [{"name": "kw-desk", "digest": digest}]
    assert len({plain.host_version, one.host_version, upgraded.host_version}) == 3

    spec = SessionSpec(session_id="c1", uploads=(UploadRef(name="@kw/desk", digest=digest),))
    assert session_body(spec)["uploads"] == [{"name": "@kw/desk", "digest": digest}]
    assert "uploads" not in session_body(SessionSpec(session_id="c1"))
    assert "skillsVersion" not in session_body(SessionSpec(session_id="c1"))
    assert session_body(SessionSpec(session_id="c1", skills_version="c" * 64))["skillsVersion"] == "c" * 64
    for bad in ({"name": "Bad Name", "digest": digest}, {"name": "kw-desk", "digest": "z" * 64}):
        with pytest.raises(ValueError):
            UploadRef(**bad)


async def test_host_gives_plugin_tools_only_to_sessions_that_enable_it():
    """端到端（真实宿主 + 官方模拟模型）：合同里带 goal 的会话，模型看得到目标工具；不带的看不到；不认识的键被拒。"""
    import asyncio

    from knowwork_server.kernel.contract import TurnInput
    from knowwork_server.kernel.host_client import HostKernel

    from .support import HostProcess
    from .support_mock_llm import OVERLAY, MockLlmProcess

    async def turn(kernel: HostKernel, session_id: str) -> None:
        await kernel.send(session_id, TurnInput(text="你好"))

        async def until_end() -> None:
            async for frame in kernel.subscribe(session_id):
                if frame.kind == "session/event" and (frame.data or {}).get("type") == "turn/end":
                    return

        await asyncio.wait_for(until_end(), timeout=30)

    mock = MockLlmProcess(sequence=["success", "success", "tool_call_success", "success"], successText="好的",
                          toolName="create_goal", toolArguments='{"objective": "把三季度的合同都核对一遍"}')
    async with mock, HostProcess(model_base_url="http://127.0.0.1:1/unused", model_name="deepseek-chat",
                                 patch=OVERLAY, extra_env=mock.host_env()) as host:
        kernel = HostKernel(f"http://127.0.0.1:{host.port}", host.token)
        try:
            await kernel.open_session(SessionSpec(session_id="conv-with-goal", plugins=("goal",)))
            await turn(kernel, "conv-with-goal")
            await kernel.open_session(SessionSpec(session_id="conv-plain"))
            await turn(kernel, "conv-plain")
            # 模型真的调一次目标工具：这一轮照常结束，工具结果回到下一次模型请求
            await kernel.open_session(SessionSpec(session_id="conv-goal-call", plugins=("goal",)))
            await turn(kernel, "conv-goal-call")
            # / 命令：开了「长任务目标」的会话列得出 /goal，执行不经模型；别的会话没有
            listed = await kernel.commands("conv-with-goal")
            goal = next(command for command in listed if command.name == "goal")
            assert goal.definition_id == "@deepseek-ai/dsh-command-goal"
            # 业务服务清单里写的命令（新对话页用）要和宿主实际登记的一致
            from knowwork_server.plugins.catalog import CATALOG as REAL_CATALOG

            declared = next(p for p in REAL_CATALOG if p.key == "goal").commands
            assert [(c.name, c.definition_id, c.hint) for c in declared] == [(goal.name, goal.definition_id, goal.hint)]
            outcome = await kernel.run_command("conv-with-goal", "/goal 把三季度的合同都核对一遍")
            assert outcome.kind == "success" and outcome.command_id.startswith("cmd-")
            assert "三季度" in ((await kernel.run_command("conv-with-goal", "/goal")).text or "")
            assert not any(command.name == "goal" for command in await kernel.commands("conv-plain"))
            from knowwork_server.kernel.contract import CommandUnknown

            with pytest.raises(CommandUnknown):
                await kernel.run_command("conv-plain", "/goal 不该成功")
            with pytest.raises(Exception, match="不认识插件"):
                await kernel.open_session(SessionSpec(session_id="conv-bad", plugins=("no-such-plugin",)))
        finally:
            await kernel.aclose()
        requests = await mock.requests()
    with_goal, plain = ({tool["name"] for tool in request["body"]["tools"]} for request in requests[:2])
    assert {"create_goal", "get_goal", "update_goal"} <= with_goal, with_goal
    assert not {"create_goal", "get_goal", "update_goal"} & plain, "没启用插件的会话不该看到目标工具"
    assert len(requests) == 4, "命令不发给模型"
    assert "把三季度的合同都核对一遍" in json.dumps(requests[3]["body"]["messages"], ensure_ascii=False), \
        "目标工具的结果没有回到模型"


class Switch:
    def __init__(self) -> None:
        self.on = True

    async def is_admin(self, actor: str) -> bool:
        return actor == "root"

    async def enabled(self) -> bool:
        return self.on

    async def set_enabled(self, actor: str, enabled: bool) -> None:
        self.on = enabled


async def test_system_plugins_are_only_for_the_system_admin_and_never_reach_conversations(env):
    ws, http, service, _, access = env
    base, root, boss = f"/api/workspaces/{ws}", {"x-user": "root"}, {"x-user": "boss"}
    access.set_system_admin("root")
    switch = Switch()
    service.add_system("branding", switch)
    with pytest.raises(ValueError, match="没有"):
        service.add_system("unknown", switch)

    keys = lambda body: [p["key"] for p in body["plugins"]]
    assert keys((await http.get(f"{base}/plugins", headers=boss)).json()) == ["goal", "plan"], "空间管理员看不到"
    listed = (await http.get(f"{base}/plugins", headers=root)).json()["plugins"][-1]
    assert (listed["key"], listed["scope"], listed["mode"]) == ("branding", "system", "on")

    path = f"{base}/plugins/branding"
    denied = await http.put(path, json={"mode": "off"}, headers=boss)
    assert denied.status_code == 403 and "系统管理员" in denied.json()["detail"] and switch.on
    for body in ({"mode": "optional"}, {"mode": "on", "pinned": True}, {"grants": []}):
        assert (await http.put(path, json=body, headers=root)).status_code == 422
    assert (await http.put(path, json={"mode": "off"}, headers=root)).json()["mode"] == "off" and not switch.on
    assert keys((await http.get(f"{base}/me/plugins", headers=root)).json()) == []
    assert await service.effective(ws, "root") == ()
