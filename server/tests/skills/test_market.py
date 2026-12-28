"""技能市场：管理员上架，成员自己装；默认安装的替大家装好，自己能卸。会话里只有装了的，对话范围点了名的（专家带的）例外。"""

import httpx
import pytest
from sqlalchemy import func, select

from knowwork_server.access.rls import set_workspace
from knowwork_server.skills.available import SkillAvailability
from knowwork_server.skills.bundled import BundledSkills
from knowwork_server.skills.errors import PackageInvalid, SkillNotFound
from knowwork_server.skills.models import SkillSwitch

from .conftest import actor, skill_zip
from .test_api import client, install, who  # noqa: F401
from .test_available import Bundled, Host

pytestmark = pytest.mark.anyio
BASE = "/api/workspaces/ws1"


async def listed(env, name="summary", *, default_install=False):
    """上架一个空间技能，返回它在市场里的键。"""
    svc = env.skills.service
    view = await svc.install(actor("bob"), "workspace", skill_zip(name, version="1.0.0"))
    await svc.publish(actor("bob"), view.id, default_install=default_install)
    return view, f"workspace:{view.id}"


async def names(env, user="dave", **named):
    return [entry.name for entry in await env.skills.delivery.catalog.for_session("ws1", user, **named)]


async def test_optional_skill_needs_installing_and_default_can_be_removed(env):
    market = env.skills.available
    view, key = await listed(env)
    assert await names(env) == [], "只放进市场，没装就没有"
    [shown] = await market.market("ws1", "dave")
    assert (shown.key, shown.source, shown.installed) == (key, "workspace", False)
    await market.set_installed("ws1", "dave", key, True)
    assert await names(env) == ["summary"]
    assert await names(env, "carol") == [], "各装各的"

    await env.skills.service.set_enabled(actor("bob"), view.id, True, default_install=True)
    assert await names(env, "carol") == ["summary"]
    await market.set_installed("ws1", "carol", key, False)
    assert await names(env, "carol") == [], "默认安装的也能自己卸"
    # 下架以后谁都没有，再上架各人的选择还在
    await env.skills.service.set_enabled(actor("bob"), view.id, False)
    assert await market.market("ws1", "dave") == () and await names(env) == []
    with pytest.raises(SkillNotFound):
        await market.set_installed("ws1", "dave", key, True)
    await env.skills.service.set_enabled(actor("bob"), view.id, True)
    assert (await names(env), await names(env, "carol")) == (["summary"], [])


async def test_skills_named_by_the_conversation_do_not_need_installing(env):
    """专家带的技能：使用的人没装、卸了都照样有；没给他用的还是没有。"""
    catalog = env.skills.delivery.catalog
    view, _ = await listed(env)
    await env.skills.layers.set_off(actor("bob"), "bundled:office-docx", False, default_install=False)

    async def scope(workspace_id, session_id):
        return ("summary", "office-docx") if session_id == "expert" else None

    catalog.follow_scopes(scope)
    assert await catalog.named_in("ws1", "plain") == ()
    named = await catalog.named_in("ws1", "expert")
    assert (await names(env), await names(env, named=named)) == ([], ["summary"])
    assert await catalog.bundled_off("ws1", "dave") == ("office-docx",)
    assert await catalog.bundled_off("ws1", "dave", named=named) == ()
    [entry] = await catalog.for_session("ws1", "dave", named=named)
    assert (await catalog.load("ws1", "dave", "summary", entry.digest, named=named)).name == "summary"
    with pytest.raises(SkillNotFound):
        await catalog.load("ws1", "dave", "summary", entry.digest)
    [found] = await env.skills.for_extensions.session_skills("ws1", "dave", session_id="expert")
    assert found.name == "summary"
    await env.access.set_users("alice", "ws1", f"skill:{view.id}", ["user:carol"])
    assert await names(env, named=named) == [], "点了名也要有权限"


async def test_market_lists_bundled_and_follows_who_can_use(env):
    market = SkillAvailability(env.sessionmaker, env.access, env.skills.delivery.catalog,
                               BundledSkills(Host(Bundled("office-docx", "Word"))))
    layers = env.skills.layers
    await layers.set_category(actor("bob"), "bundled:office-docx", " 办公 ")
    [word] = await market.market("ws1", "dave")
    assert (word.key, word.category, word.installed) == ("bundled:office-docx", "办公", True)
    await market.set_installed("ws1", "dave", word.key, False)
    assert await market.for_user("ws1", "dave") == ()
    assert [s.name for s in await market.for_user("ws1", "carol")] == ["office-docx"]
    await layers.set_users(actor("bob"), word.key, ["user:carol"])
    assert await market.market("ws1", "dave") == (), "没给他的不列"
    assert await market.market("ws1", "mallory") == (), "不是成员什么都没有"
    with pytest.raises(PackageInvalid):
        await layers.set_category(actor("bob"), word.key, "长" * 21)


async def test_switches_go_with_the_skill_and_the_member(env):
    view, key = await listed(env)
    _, other = await listed(env, "other")
    for item in (key, other):
        await env.skills.available.set_installed("ws1", "dave", item, True)

    async def left():
        async with env.sessionmaker() as session, session.begin():
            await set_workspace(session, "ws1")
            return await session.scalar(select(func.count()).select_from(SkillSwitch))

    assert await left() == 2
    await env.skills.service.delete(actor("bob"), view.id)
    assert await left() == 1
    env.access.on_member_removed(env.skills.service.forget_member)
    await env.access.remove_member("alice", "ws1", "dave")
    assert await left() == 0


async def test_market_over_http(client: httpx.AsyncClient):  # noqa: F811
    skill = (await install(client, "bob", skill_zip("summary", version="1.0.0"))).json()
    item = f"{BASE}/skills/{skill['id']}"
    published = await client.post(f"{item}/publish", headers=who("bob"), json={"default_install": False})
    assert published.status_code == 201, published.text
    assert (await client.put(f"{item}/category", headers=who("dave"), json={"category": "办公"})).status_code == 403
    sorted_ = await client.put(f"{item}/category", headers=who("bob"), json={"category": "办公"})
    assert (sorted_.json()["category"], sorted_.json()["defaultInstall"]) == ("办公", False)

    market = f"{BASE}/me/skills/market"
    [shown] = (await client.get(market, headers=who("dave"))).json()["skills"]
    assert (shown["name"], shown["category"], shown["installed"]) == ("summary", "办公", False)
    body = {"key": shown["key"], "installed": True}
    assert (await client.put(market, headers=who("dave"), json=body)).status_code == 204
    [shown] = (await client.get(market, headers=who("dave"))).json()["skills"]
    assert shown["installed"] is True
    text = await client.get(f"{market}/content", headers=who("dave"), params={"key": shown["key"]})
    assert text.status_code == 200 and text.json()["content"], text.text
    assert (await client.get(f"{market}/content", headers=who("dave"), params={"key": "workspace:nope"})).status_code == 404
    assert (await client.put(market, headers=who("dave"), json={**body, "key": "workspace:nope"})).status_code == 404
    again = await client.post(f"{item}/enable", headers=who("bob"), json={"default_install": True})
    assert again.json()["defaultInstall"] is True


async def test_members_read_the_text_of_market_skills_before_installing(env):
    market = SkillAvailability(env.sessionmaker, env.access, env.skills.delivery.catalog,
                               BundledSkills(Host(Bundled("office-docx", "Word", content="# 处理 Word"))))
    view, key = await listed(env)
    published = await env.skills.service.content(actor("bob"), view.id)
    assert published and await market.content("ws1", "dave", key) == published, "没装也看得到"
    # 改了草稿还没发布：成员看的仍是发布的那一版
    await env.skills.service.replace_draft(actor("bob"), view.id, skill_zip("summary", version="2.0.0", body="还没发布的内容"))
    assert await market.content("ws1", "dave", key) == published
    assert await market.content("ws1", "dave", "bundled:office-docx") == "# 处理 Word"

    # 没给他用、下架了、不是成员、别人的个人技能、没有的键：都当不存在
    await env.access.set_users("alice", "ws1", f"skill:{view.id}", ["user:carol"])
    await env.skills.layers.set_off(actor("bob"), "bundled:office-docx", True)
    own = await env.skills.service.install(actor("carol"), "personal", skill_zip("mine", version="1.0.0"))
    for user, hidden in (("dave", key), ("dave", "bundled:office-docx"), ("mallory", key), ("dave", "bundled:nope"),
                         ("dave", f"workspace:{own.id}"), ("carol", f"workspace:{own.id}")):
        with pytest.raises(SkillNotFound):
            await market.content("ws1", user, hidden)
    assert await market.content("ws1", "carol", key) == published
