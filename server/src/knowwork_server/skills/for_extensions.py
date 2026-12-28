"""给扩展用的技能入口（ApiContext.skills）：登记技能类型、按人取会话里能用的技能、读草稿、写运行事实，
列这个人能用的全部技能（含宿主自带的）。

扩展做的是「某种技能」的编辑页与运行（例如带一份结构化定义的技能），技能本身的三层、授权、草稿、发布、
审核都沿用这里，不另起一套：改草稿、发布直接调 service（SkillService，权限照旧在里面判）；提交到空间、审核就是
技能页上那一套，扩展不另做。
会话里能不能用、用的是哪个发布版本，和宿主拿到的会话清单同一个口径（SkillCatalog.for_session）。
"""

from dataclasses import dataclass
from typing import Any

from .available import SkillAvailability
from .catalog import SkillCatalog
from .kinds import SkillKinds
from .runs import SkillRunStore
from .service import SkillService
from .views import Actor, AvailableSkill, SkillView


@dataclass(frozen=True)
class SessionSkill:
    """某人此刻在对话里能用的一个技能（已发布版本）。"""

    skill_id: str
    release_id: str
    scope: str
    name: str
    version: str
    kind: str | None
    definition: dict[str, Any] | None  # 发布版本冻结的类型定义


class ExtensionSkills:
    def __init__(self, service: SkillService, catalog: SkillCatalog, kinds: SkillKinds, runs: SkillRunStore,
                 available: SkillAvailability | None = None) -> None:
        self.service = service
        self.kinds = kinds
        self.runs = runs
        self._catalog = catalog
        self._available = available

    async def available_skills(self, workspace_id: str, user_id: str) -> tuple[AvailableSkill, ...]:
        """这个人在对话里能用的全部技能，含宿主自带的（同技能页「已安装」、@ 菜单，口径只有这一份），
        source 说是企业、自带、空间还是个人的。没接上时只有会话清单里的。"""
        if self._available is not None:
            return await self._available.for_user(workspace_id, user_id)
        entries = await self._catalog.for_session(workspace_id, user_id)
        return tuple(AvailableSkill(name=e.name, description=e.description, source=e.scope, version=e.version,
                                    user_invocable=e.user_invocable, kind=e.kind) for e in entries)

    async def session_skills(self, workspace_id: str, user_id: str, *, kind: str | None = None,
                             session_id: str | None = None) -> list[SessionSkill]:
        """这个人在这个空间的对话里能用的技能（已发布版本）；给了 kind 就只要这种类型的。给了对话，它的范围点了名的
        （例如专家带的）没装也算。"""
        named = await self._catalog.named_in(workspace_id, session_id) if session_id else ()
        entries = await self._catalog.for_session(workspace_id, user_id, named=named)
        return [SessionSkill(skill_id=e.skill_id, release_id=e.release_id, scope=e.scope, name=e.name,
                             version=e.version, kind=e.kind, definition=e.kind_definition)
                for e in entries if kind is None or e.kind == kind]

    async def session_skill(self, workspace_id: str, user_id: str, name: str, *,
                            session_id: str | None = None) -> SessionSkill | None:
        """这个人在这个空间的对话里叫这个名字的技能；用不了（不是成员、没授权、没发布、没装、被上层同名顶掉）就是 None。"""
        return next((s for s in await self.session_skills(workspace_id, user_id, session_id=session_id) if s.name == name), None)

    async def draft(self, actor: Actor, skill_id: str) -> SkillView:
        """含草稿的那份，要编辑权（编辑页、草稿试运行）。"""
        return await self.service.editable(actor, skill_id)
