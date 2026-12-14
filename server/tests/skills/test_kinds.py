"""技能类型：扩展登记一种技能包（根目录下多一份结构化定义），装包、换草稿时解析校验，结果冻结进清单；
扩展经 ExtensionSkills 按人取会话里能用的技能与它的定义、读草稿。没登记任何类型时行为与原来一样。"""

import io
import json
import zipfile

import pytest

from knowwork_server.skills import build_skills
from knowwork_server.skills.errors import PackageInvalid, SkillForbidden, SkillNotFound
from knowwork_server.skills.kinds import SkillKind, SkillKinds
from knowwork_server.skills.package import validate_skill_zip

from .conftest import MASTER, actor, skill_zip

pytestmark = pytest.mark.anyio

SKILL_MD = "---\nname: contract-review\ndescription: 合同初审\n---\n\n照任务板做。\n"


def _parse_flow(text: str, manifest) -> dict:
    data = json.loads(text)
    if not isinstance(data, dict) or not data.get("steps"):
        raise PackageInvalid("invalid_flow", "至少要有一步", file="flow.json")
    return {"steps": data["steps"], "skill": manifest.name}


FLOW = SkillKind(id="flow", file="flow.json", max_bytes=1024, parse=_parse_flow)
OTHER = SkillKind(id="board", file="board.json", max_bytes=1024, parse=lambda text, manifest: {"ok": True})


def make_zip(files: dict[str, str | bytes]) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for path, data in files.items():
            archive.writestr(zipfile.ZipInfo(path, date_time=(2026, 1, 1, 0, 0, 0)), data)
    return buffer.getvalue()


def kinds(*items: SkillKind) -> SkillKinds:
    registry = SkillKinds()
    for item in items:
        registry.add(item)
    return registry


# ---- 登记 ----

def test_registry_rejects_bad_or_duplicate_kinds():
    registry = kinds(FLOW)
    for bad in (SkillKind(id="Flow", file="x.json", max_bytes=1, parse=_parse_flow),
                SkillKind(id="flow2", file="SKILL.md", max_bytes=1, parse=_parse_flow),
                SkillKind(id="flow3", file="a/b.json", max_bytes=1, parse=_parse_flow),
                SkillKind(id="flow4", file="x.json", max_bytes=0, parse=_parse_flow)):
        with pytest.raises(ValueError):
            registry.add(bad)
    with pytest.raises(ValueError):
        registry.add(SkillKind(id="flow", file="other.json", max_bytes=1, parse=_parse_flow))
    with pytest.raises(ValueError):
        registry.add(SkillKind(id="flow-b", file="flow.json", max_bytes=1, parse=_parse_flow))
    assert [kind.id for kind in registry] == ["flow"]
    assert not SkillKinds()


# ---- 包校验 ----

def test_package_with_kind_file_is_parsed_and_frozen():
    data = make_zip({"SKILL.md": SKILL_MD, "flow.json": json.dumps({"steps": ["read", "review"]})})
    package = validate_skill_zip(data, kinds=kinds(FLOW))
    assert package.kind is not None
    assert package.kind.id == "flow"
    assert package.kind.definition == {"steps": ["read", "review"], "skill": "contract-review"}
    assert len(package.kind.digest) == 64
    # 同样的定义摘要相同
    assert validate_skill_zip(data, kinds=kinds(FLOW)).kind.digest == package.kind.digest


def test_kind_file_in_single_top_level_folder_counts():
    data = make_zip({"cr/SKILL.md": SKILL_MD, "cr/flow.json": json.dumps({"steps": ["a"]})})
    assert validate_skill_zip(data, kinds=kinds(FLOW)).kind.id == "flow"


def test_no_kind_when_nothing_registered_or_file_absent_or_nested():
    with_file = make_zip({"SKILL.md": SKILL_MD, "flow.json": "{}"})
    assert validate_skill_zip(with_file).kind is None  # 没登记：只是一份普通文件
    assert validate_skill_zip(make_zip({"SKILL.md": SKILL_MD}), kinds=kinds(FLOW)).kind is None
    nested = make_zip({"SKILL.md": SKILL_MD, "refs/flow.json": "{}"})
    assert validate_skill_zip(nested, kinds=kinds(FLOW)).kind is None


@pytest.mark.parametrize(("files", "code"), [
    ({"flow.json": json.dumps({"steps": []})}, "invalid_flow"),
    ({"flow.json": "x" * 2048}, "invalid_kind"),
    ({"flow.json": b"\xff\xfe"}, "invalid_kind"),
    ({"flow.json": json.dumps({"steps": ["a"]}), "board.json": "{}"}, "multiple_kinds"),
])
def test_bad_kind_packages_are_rejected(files, code):
    data = make_zip({"SKILL.md": SKILL_MD, **files})
    with pytest.raises(PackageInvalid) as error:
        validate_skill_zip(data, kinds=kinds(FLOW, OTHER))
    assert error.value.code == code


def test_parser_crash_becomes_package_invalid():
    def boom(text, manifest):
        raise KeyError("steps")
    data = make_zip({"SKILL.md": SKILL_MD, "flow.json": "{}"})
    with pytest.raises(PackageInvalid) as error:
        validate_skill_zip(data, kinds=kinds(SkillKind(id="flow", file="flow.json", max_bytes=64, parse=boom)))
    assert error.value.code == "invalid_kind"


def test_display_follows_the_registered_kind():
    labeled = SkillKind(id="flow", file="flow.json", max_bytes=64, parse=_parse_flow, label="流程",
                        title=lambda definition: definition.get("title", ""))
    registry = kinds(labeled, OTHER)
    manifest = {"name": "contract-review", "kind": "flow", "kindDefinition": {"title": "合同初审"}}
    assert registry.display(manifest).to_json() == {"kindLabel": "流程", "title": "合同初审"}
    # 定义里没有显示名、取名字时出错，都退回技能名；普通技能、没给类型名的类型照普通技能显示
    assert registry.display({**manifest, "kindDefinition": {}}).title == "contract-review"
    broken = kinds(SkillKind(id="flow", file="flow.json", max_bytes=64, parse=_parse_flow, label="流程",
                             title=lambda definition: definition["missing"]))
    assert broken.display(manifest).title == "contract-review"
    assert registry.display({"name": "plain"}) is None
    assert registry.display({"name": "b", "kind": "board"}) is None
    assert registry.describe("flow", {"title": "合同初审"}, "contract-review").title == "合同初审"
    assert kinds().display(manifest) is None  # 扩展没装：照普通技能显示


# ---- 装包、换草稿、发布：类型随清单冻结 ----

def flow_zip(name: str = "contract-review", steps=("read", "review")) -> bytes:
    body = f"---\nname: {name}\ndescription: 合同初审\n---\n\n照任务板做。\n"
    return make_zip({"SKILL.md": body, "flow.json": json.dumps({"steps": list(steps)})})


@pytest.fixture
async def kinded(env):
    """同一个数据库，另装一份登记了类型的技能模块（扩展在 setup 时往同一个登记表里加）。"""
    skills = build_skills(MASTER, env.sessionmaker, env.access, env.blobs)
    skills.kinds.add(FLOW)
    return skills


async def test_install_and_publish_freeze_kind_into_manifest(env, kinded):
    view = await kinded.service.install(actor("alice"), "workspace", flow_zip())
    assert view.draft["kind"] == "flow"
    assert view.draft["kindDefinition"]["steps"] == ["read", "review"]
    release = await kinded.service.publish(actor("alice"), view.id)
    detail, _ = await kinded.service.get(actor("alice"), view.id)
    assert detail.published["kind"] == "flow"
    assert release.version


async def test_replace_draft_with_bad_definition_is_rejected(env, kinded):
    view = await kinded.service.install(actor("alice"), "workspace", flow_zip())
    with pytest.raises(PackageInvalid):
        await kinded.service.replace_draft(actor("alice"), view.id, flow_zip(steps=()))


async def test_plain_skills_have_no_kind(env, kinded):
    view = await kinded.service.install(actor("alice"), "workspace", skill_zip())
    assert "kind" not in view.draft


# ---- 扩展门面 ----

async def test_session_skill_returns_kind_for_people_who_can_use_it(env, kinded):
    view = await kinded.service.install(actor("alice"), "workspace", flow_zip())
    await kinded.service.publish(actor("alice"), view.id)
    found = await kinded.for_extensions.session_skill("ws1", "carol", "contract-review")
    assert found is not None
    assert found.skill_id == view.id
    assert found.kind == "flow"
    assert found.definition["steps"] == ["read", "review"]
    assert found.release_id and found.version
    assert await kinded.for_extensions.session_skill("ws1", "carol", "no-such-skill") is None
    assert await kinded.for_extensions.session_skill("ws1", "mallory", "contract-review") is None  # 不是成员
    await kinded.service.install(actor("alice"), "workspace", skill_zip("plain-skill"))
    flows = await kinded.for_extensions.session_skills("ws1", "carol", kind="flow")
    assert [s.name for s in flows] == ["contract-review"]


async def test_session_skill_ignores_unpublished_and_personal_skills_of_others(env, kinded):
    await kinded.service.install(actor("alice"), "workspace", flow_zip())  # 只有草稿
    assert await kinded.for_extensions.session_skill("ws1", "carol", "contract-review") is None
    await kinded.service.install(actor("dave"), "personal", flow_zip("dave-flow"))  # 个人技能上传即发布
    assert (await kinded.for_extensions.session_skill("ws1", "dave", "dave-flow")).kind == "flow"
    assert await kinded.for_extensions.session_skill("ws1", "carol", "dave-flow") is None


async def test_draft_needs_edit(env, kinded):
    view = await kinded.service.install(actor("alice"), "workspace", flow_zip())
    draft = await kinded.for_extensions.draft(actor("bob"), view.id)  # 管理员
    assert draft.draft["kind"] == "flow"
    with pytest.raises(SkillForbidden):
        await kinded.for_extensions.draft(actor("carol"), view.id)  # 成员只有使用权
    with pytest.raises(SkillForbidden):
        await kinded.for_extensions.draft(actor("mallory"), view.id)  # 不是成员（同技能服务的规则）
    with pytest.raises(SkillNotFound):
        await kinded.for_extensions.draft(actor("bob"), "no-such-id")


async def test_runs_store_is_exposed(env, kinded):
    assert kinded.for_extensions.runs is kinded.runs
    assert kinded.for_extensions.kinds is kinded.kinds
    assert kinded.for_extensions.service is kinded.service
