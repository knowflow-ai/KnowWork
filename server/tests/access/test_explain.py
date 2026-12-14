"""权限从哪来：资源授权页的「查权限」「按资源」「按人」。

结论要和判定器一致（同一套规则、同一个 keyMatch），每条原因写清授给了谁（本人、部门、用户组、角色）、授在什么上
（这个资源、通配、上级目录），空间角色自带的默认权限单独标出来（授权页撤销不了）。
"""

import pytest

from knowwork_server.access.errors import AccessDenied, NotFound
from knowwork_server.access.vocab import InvalidInput

from .test_hierarchy import Tree

pytestmark = pytest.mark.anyio

KB = "knowledge_base:lib.contracts"


def brief(reasons):
    return {(r.subject, r.resource, r.action, r.via, r.default) for r in reasons}


async def test_explain_lists_direct_department_and_folder_grants(service, ws):
    service.use_hierarchy(Tree())
    dept = await service.create_department("alice", ws, "法务部")
    await service.add_department_member("alice", ws, dept, "dave")
    await service.grant("alice", ws, "user:dave", KB, "use")
    await service.grant("alice", ws, f"dept:{dept}", "knowledge_folder:f_legal", "edit")
    await service.grant("alice", ws, "user:carol", KB, "owner")  # 别人的不算
    result = await service.explain("bob", ws, "dave", KB)
    assert result.level == "edit" and not result.system_admin
    assert brief(result.reasons) == {("user:dave", KB, "use", None, False),
                                     (f"dept:{dept}", "knowledge_folder:f_legal", "edit", "knowledge_folder:f_legal",
                                      False)}
    assert service.check("dave", ws, KB, "edit"), "和判定器一致"


async def test_explain_roles_wildcards_and_nothing(service, ws):
    owner = await service.explain("alice", ws, "alice", KB)
    assert owner.level == "owner"
    assert brief(owner.reasons) == {("role:owner", "*", "owner", None, True)}
    admin = await service.explain("alice", ws, "bob", KB)
    assert brief(admin.reasons) == {("role:admin", "knowledge_base:*", "owner", None, True)}
    await service.grant("alice", ws, "user:dave", "knowledge_base:lib.*", "use")
    prefixed = await service.explain("alice", ws, "dave", KB)
    assert prefixed.level == "use" and brief(prefixed.reasons) == {("user:dave", "knowledge_base:lib.*", "use", None,
                                                                    False)}
    nothing = await service.explain("alice", ws, "carol", KB)
    assert nothing.level is None and nothing.reasons == ()


async def test_explain_system_admin(service, ws):
    service.set_system_admin("dave")
    result = await service.explain("alice", ws, "dave", "skill:s1")
    assert result.system_admin and result.level == "owner"


async def test_holders_of_a_resource(service, ws):
    service.use_hierarchy(Tree())
    group = await service.create_group("alice", ws, "合同评审组")
    await service.grant("alice", ws, f"group:{group}", "knowledge_folder:f_root", "use")
    await service.grant("alice", ws, "user:carol", KB, "edit")
    await service.grant("alice", ws, "user:carol", "knowledge_base:lib.handbook", "owner")  # 别的库不算
    holders = await service.holders("alice", ws, KB)
    assert brief(holders) == {("role:owner", "*", "owner", None, True),
                              ("role:admin", "knowledge_base:*", "owner", None, True),
                              ("user:carol", KB, "edit", None, False),
                              (f"group:{group}", "knowledge_folder:f_root", "use", "knowledge_folder:f_root", False)}


async def test_access_of_a_person(service, ws):
    group = await service.create_group("alice", ws, "合同评审组")
    await service.add_group_member("alice", ws, group, "carol")
    await service.grant("alice", ws, f"group:{group}", "skill:s1", "edit")
    await service.grant("alice", ws, "user:carol", KB, "use")
    await service.grant("alice", ws, "user:dave", "skill:s2", "owner")  # 别人的不算
    assert brief(await service.access_of("alice", ws, "carol")) == {
        ("role:editor", "workspace", "use", None, True),
        (f"group:{group}", "skill:s1", "edit", None, False),
        ("user:carol", KB, "use", None, False),
    }


async def test_only_managers_ask_and_only_about_members(service, ws):
    with pytest.raises(AccessDenied):
        await service.explain("carol", ws, "dave", KB)
    with pytest.raises(AccessDenied):
        await service.holders("carol", ws, KB)
    with pytest.raises(AccessDenied):
        await service.access_of("carol", ws, "dave")
    with pytest.raises(NotFound):
        await service.explain("alice", ws, "zed", KB)
    with pytest.raises(NotFound):
        await service.access_of("alice", ws, "zed")
    with pytest.raises(InvalidInput):
        await service.explain("alice", ws, "dave", "knowledge_base:*")
