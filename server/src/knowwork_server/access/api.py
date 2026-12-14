"""工作空间成员、部门树、用户组与资源授权的 HTTP 接口。

调用者身份由主线注入（current_principal），这里不做登录。写接口的权限判定在 AccessService 里。
"""

import logging
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import asdict
from typing import Annotated, Protocol

from fastapi import APIRouter, Depends, HTTPException, Path, Query, Response
from pydantic import BaseModel, Field

from ..audit.context import annotate
from ..auth.principal import Principal
from .errors import AccessDenied, AccessError, Conflict, NotFound
from .service import AccessService
from .vocab import InvalidInput

log = logging.getLogger(__name__)


class Profile(Protocol):
    """成员资料：姓名、邮箱与账号类型（person 真人、channel 渠道账号）。由账号模块提供，本模块不读账号表。"""

    name: str
    email: str | None  # 目录来的人可能没有邮箱
    kind: str


# 按用户 id 批量取资料；查不到的 id 不出现在结果里
ProfileLookup = Callable[[Sequence[str]], Awaitable[Mapping[str, Profile]]]

_STATUS = {AccessDenied: 403, NotFound: 404, Conflict: 409, InvalidInput: 422}
IdPath = Annotated[str, Path(pattern=r"^[A-Za-z0-9_.\-]{1,64}$")]


class MemberBody(BaseModel):
    user_id: str = Field(min_length=1, max_length=64)
    role: str


class RoleBody(BaseModel):
    role: str


class DepartmentBody(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    parent_id: str | None = None


class DepartmentPatch(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=100)
    parent_id: str | None = None
    move: bool = False  # 为真时按 parent_id 移动（None 表示移到根）


class DepartmentMemberBody(BaseModel):
    user_id: str = Field(min_length=1, max_length=64)
    is_primary: bool = False


class GroupBody(BaseModel):
    name: str = Field(min_length=1, max_length=100)


class UserBody(BaseModel):
    user_id: str = Field(min_length=1, max_length=64)


class GrantBody(BaseModel):
    subject: str = Field(min_length=1, max_length=80)
    resource: str = Field(min_length=1, max_length=120)
    action: str


class GrantsBody(BaseModel):
    subjects: list[Annotated[str, Field(min_length=1, max_length=80)]] = Field(min_length=1, max_length=200)
    resources: list[Annotated[str, Field(min_length=1, max_length=120)]] = Field(min_length=1, max_length=200)
    action: str


class MemberRuleBody(BaseModel):
    department_id: str = Field(min_length=1, max_length=64)
    include_children: bool = True
    role: str = "editor"


class UsersBody(BaseModel):
    resource: str = Field(min_length=1, max_length=120)
    subjects: list[Annotated[str, Field(min_length=1, max_length=80)]] = Field(max_length=200)


def _http(error: Exception) -> HTTPException:
    for kind, status in _STATUS.items():
        if isinstance(error, kind):
            return HTTPException(status_code=status, detail=str(error))
    return HTTPException(status_code=500, detail="服务暂时不可用")


async def _call(awaitable):
    try:
        return await awaitable
    except (AccessError, InvalidInput) as error:
        raise _http(error) from error


def build_router(service: AccessService, current_principal: Callable[..., Awaitable[Principal]], *,
                 profiles: ProfileLookup | None = None) -> APIRouter:
    """profiles 可选：给了就在成员列表里补上姓名与邮箱，取不到时这两项为空，不影响列表本身。"""
    router = APIRouter(prefix="/api/workspaces/{workspace_id}", tags=["access"])
    Who = Annotated[Principal, Depends(current_principal)]
    _members(router, service, Who, profiles)
    _departments(router, service, Who)
    _groups(router, service, Who)
    _grants(router, service, Who)
    _enterprise(router, service, Who, profiles)
    mine = APIRouter(tags=["access"])

    @mine.get("/api/workspaces")
    async def my_workspaces(who: Who):
        """我能进的空间；绑定了空间的 API Key 只看得到那一个。"""
        found = await service.my_workspaces(who.user_id)
        return [asdict(w) for w in found if who.workspace_id is None or w.id == who.workspace_id]

    combined = APIRouter()
    combined.include_router(mine)
    combined.include_router(router)
    return combined


async def _with_profiles(members: Sequence[dict], profiles: ProfileLookup) -> list[dict]:
    try:
        found = await profiles(tuple(m["user_id"] for m in members))
    except Exception:
        log.warning("member profile lookup failed; returning members without names", exc_info=True)
        found = {}
    # kind 让前端把渠道账号（机器人回答用的身份）从成员页和选人框里滤掉，授权页、运行记录里照样显示名字
    return [{**m, "name": getattr(found.get(m["user_id"]), "name", None),
             "email": getattr(found.get(m["user_id"]), "email", None),
             "kind": getattr(found.get(m["user_id"]), "kind", "person")} for m in members]


def _members(router: APIRouter, service: AccessService, Who, profiles: ProfileLookup | None) -> None:
    @router.get("/members")
    async def list_members(workspace_id: IdPath, who: Who):
        """列出成员"""
        members = [asdict(m) for m in await _call(service.list_members(who.user_id, workspace_id))]
        return members if profiles is None else await _with_profiles(members, profiles)

    @router.post("/members", status_code=201)
    async def add_member(workspace_id: IdPath, body: MemberBody, who: Who):
        """添加成员"""
        annotate(resource_id=body.user_id, role=body.role)
        return asdict(await _call(service.add_member(who.user_id, workspace_id, body.user_id, body.role)))

    @router.patch("/members/{user_id}")
    async def set_role(workspace_id: IdPath, user_id: IdPath, body: RoleBody, who: Who):
        """修改成员角色"""
        annotate(role=body.role)
        return asdict(await _call(service.set_member_role(who.user_id, workspace_id, user_id, body.role)))

    @router.delete("/members/{user_id}", status_code=204)
    async def remove_member(workspace_id: IdPath, user_id: IdPath, who: Who):
        """移除成员"""
        await _call(service.remove_member(who.user_id, workspace_id, user_id))
        return Response(status_code=204)


def _departments(router: APIRouter, service: AccessService, Who) -> None:
    @router.get("/departments")
    async def tree(workspace_id: IdPath, who: Who):
        """列出部门"""
        return [asdict(n) for n in await _call(service.department_tree(who.user_id, workspace_id))]

    @router.post("/departments", status_code=201)
    async def create(workspace_id: IdPath, body: DepartmentBody, who: Who):
        """新建部门"""
        dept_id = await _call(service.create_department(who.user_id, workspace_id, body.name, body.parent_id))
        return {"id": dept_id}

    @router.patch("/departments/{dept_id}", status_code=204)
    async def update(workspace_id: IdPath, dept_id: IdPath, body: DepartmentPatch, who: Who):
        """修改部门"""
        moved = {"parent_id": body.parent_id} if body.move else {}
        await _call(service.update_department(who.user_id, workspace_id, dept_id, name=body.name, **moved))
        return Response(status_code=204)

    @router.delete("/departments/{dept_id}", status_code=204)
    async def delete(workspace_id: IdPath, dept_id: IdPath, who: Who):
        """删除部门"""
        await _call(service.delete_department(who.user_id, workspace_id, dept_id))
        return Response(status_code=204)

    @router.post("/departments/{dept_id}/members", status_code=204)
    async def add_member(workspace_id: IdPath, dept_id: IdPath, body: DepartmentMemberBody, who: Who):
        """把成员加进部门"""
        await _call(service.add_department_member(who.user_id, workspace_id, dept_id, body.user_id, body.is_primary))
        return Response(status_code=204)

    @router.delete("/departments/{dept_id}/members/{user_id}", status_code=204)
    async def remove_member(workspace_id: IdPath, dept_id: IdPath, user_id: IdPath, who: Who):
        """把成员移出部门"""
        await _call(service.remove_department_member(who.user_id, workspace_id, dept_id, user_id))
        return Response(status_code=204)


def _enterprise(router: APIRouter, service: AccessService, Who, profiles: ProfileLookup | None) -> None:
    @router.get("/org-departments")
    async def org_departments(workspace_id: IdPath, who: Who):
        """列出组织架构的部门

        目录来源（AD、企业微信等）同步来的部门，全系统一份；给授权、成员规则选部门用。没接目录时为空。
        """
        return [asdict(d) for d in await _call(service.org_departments(who.user_id, workspace_id))]

    @router.get("/org-departments/{department_id}/members")
    async def org_department_members(workspace_id: IdPath, department_id: IdPath, who: Who):
        """列出组织架构里一个部门的人

        只这一级、不含下级部门；标出谁在本空间、什么角色。只给本空间管理员，只给姓名、不给邮箱。
        """
        members = await _call(service.org_department_members(who.user_id, workspace_id, department_id))
        found: dict = {}
        if profiles is not None and members:
            try:
                found = await profiles(tuple(m.user_id for m in members))
            except Exception:
                log.warning("org member profile lookup failed; returning members without names", exc_info=True)
        return [{**asdict(m), "name": getattr(found.get(m.user_id), "name", None)} for m in members]

    @router.get("/member-rules")
    async def member_rules(workspace_id: IdPath, who: Who):
        """列出成员规则"""
        return [asdict(r) for r in await _call(service.member_rules(who.user_id, workspace_id))]

    @router.post("/member-rules", status_code=201)
    async def add_member_rule(workspace_id: IdPath, body: MemberRuleBody, who: Who):
        """新建成员规则

        某个企业部门（可含下级）的人自动成为本空间成员；人离开部门时随之移出，手工加的成员不受影响。
        """
        return asdict(await _call(service.add_member_rule(who.user_id, workspace_id, body.department_id,
                                                          include_children=body.include_children, role=body.role)))

    @router.delete("/member-rules/{rule_id}", status_code=204)
    async def remove_member_rule(workspace_id: IdPath, rule_id: IdPath, who: Who):
        """删除成员规则

        只靠这条规则进来的人随之移出。
        """
        await _call(service.remove_member_rule(who.user_id, workspace_id, rule_id))
        return Response(status_code=204)


def _groups(router: APIRouter, service: AccessService, Who) -> None:
    @router.get("/groups")
    async def list_groups(workspace_id: IdPath, who: Who):
        """列出用户组"""
        return [asdict(g) for g in await _call(service.list_groups(who.user_id, workspace_id))]

    @router.post("/groups", status_code=201)
    async def create(workspace_id: IdPath, body: GroupBody, who: Who):
        """新建用户组"""
        return {"id": await _call(service.create_group(who.user_id, workspace_id, body.name))}

    @router.patch("/groups/{group_id}", status_code=204)
    async def rename(workspace_id: IdPath, group_id: IdPath, body: GroupBody, who: Who):
        """修改用户组"""
        await _call(service.rename_group(who.user_id, workspace_id, group_id, body.name))
        return Response(status_code=204)

    @router.delete("/groups/{group_id}", status_code=204)
    async def delete(workspace_id: IdPath, group_id: IdPath, who: Who):
        """删除用户组"""
        await _call(service.delete_group(who.user_id, workspace_id, group_id))
        return Response(status_code=204)

    @router.post("/groups/{group_id}/members", status_code=204)
    async def add_member(workspace_id: IdPath, group_id: IdPath, body: UserBody, who: Who):
        """把成员加进用户组"""
        await _call(service.add_group_member(who.user_id, workspace_id, group_id, body.user_id))
        return Response(status_code=204)

    @router.delete("/groups/{group_id}/members/{user_id}", status_code=204)
    async def remove_member(workspace_id: IdPath, group_id: IdPath, user_id: IdPath, who: Who):
        """把成员移出用户组"""
        await _call(service.remove_group_member(who.user_id, workspace_id, group_id, user_id))
        return Response(status_code=204)


def _grants(router: APIRouter, service: AccessService, Who) -> None:
    @router.get("/grants")
    async def list_grants(workspace_id: IdPath, who: Who, subject: str | None = None, resource: str | None = None):
        """列出授权"""
        grants = await _call(service.list_grants(who.user_id, workspace_id, subject=subject, resource=resource))
        return [asdict(g) for g in grants]

    @router.get("/grants/explain")
    async def explain(workspace_id: IdPath, who: Who, user: Annotated[str, Query(max_length=64)],
                      resource: Annotated[str, Query(max_length=120)]):
        """查某人对某个资源的权限

        给资源授权页的「查权限」：这个人有的最高一档（use、edit、owner，没有为空）和全部原因：授给了谁（本人、部门、
        用户组、角色）、授在什么上（这个资源、通配、上级目录 via）、是不是空间角色自带的默认权限（default）。
        系统管理员什么都能做（system_admin）。只给空间所有者和管理员；问的人要是本空间成员。"""
        result = await _call(service.explain(who.user_id, workspace_id, user, resource))
        return {"level": result.level, "system_admin": result.system_admin,
                "reasons": [asdict(reason) for reason in result.reasons]}

    @router.get("/grants/holders")
    async def holders(workspace_id: IdPath, who: Who, resource: Annotated[str, Query(max_length=120)]):
        """列出谁能访问某个资源

        给资源授权页的「按资源」：覆盖这个资源的全部授权（含通配、上级目录上的和空间角色的默认权限），原因的写法同查权限。"""
        reasons = await _call(service.holders(who.user_id, workspace_id, resource))
        return {"holders": [asdict(reason) for reason in reasons]}

    @router.get("/grants/access")
    async def access_of(workspace_id: IdPath, who: Who, user: Annotated[str, Query(max_length=64)]):
        """列出某人能访问的资源

        给资源授权页的「按人」：他所属的主体（本人、部门、用户组、角色）上的全部授权，含空间角色的默认权限
        （资源 workspace 是管理这个空间）；授在目录上的不展开成里面的库。"""
        reasons = await _call(service.access_of(who.user_id, workspace_id, user))
        return {"access": [asdict(reason) for reason in reasons]}

    @router.post("/grants", status_code=201)
    async def grant(workspace_id: IdPath, body: GrantBody, who: Who):
        """授权"""
        annotate(subject=body.subject, resource=body.resource, grantedAction=body.action)
        return asdict(await _call(service.grant(who.user_id, workspace_id, body.subject, body.resource, body.action)))

    @router.post("/grants/batch", status_code=201)
    async def grant_many(workspace_id: IdPath, body: GrantsBody, who: Who):
        """一次授权给多个对象、多个资源

        授权页里同一类对象多选、同一类资源多选时用：每个对象对每个资源各授一档，同一个事务，要么都授上、要么都不授；
        同一对象对同一资源只保留一档，再授即改档。一次最多 2000 条（对象数 × 资源数）。
        """
        annotate(subjects=body.subjects, resources=body.resources, grantedAction=body.action)
        views = await _call(service.grant_many(who.user_id, workspace_id, body.subjects, body.resources,
                                               body.action))
        return {"grants": [asdict(view) for view in views]}

    @router.put("/grants/users")
    async def set_users(workspace_id: IdPath, body: UsersBody, who: Who):
        """设置一个资源给谁用
        把这个资源上「可用」一档的授权整体换成给出的对象（全体成员是 role:editor）；可编辑、可管理两档不动。
        技能、MCP 服务在自己的设置里改「给谁用」用这个。"""
        annotate(resource=body.resource, subjects=body.subjects)
        users = await _call(service.set_users(who.user_id, workspace_id, body.resource, body.subjects))
        return {"resource": body.resource, "subjects": list(users)}

    @router.delete("/grants", status_code=204)
    async def revoke(workspace_id: IdPath, who: Who, subject: Annotated[str, Query(max_length=80)],
                     resource: Annotated[str, Query(max_length=120)]):
        """撤销授权"""
        await _call(service.revoke(who.user_id, workspace_id, subject, resource))
        return Response(status_code=204)

    @router.get("/me/visible")
    async def visible(workspace_id: IdPath, who: Who, resource_type: str, action: str = "use"):
        """某类资源里我能用的有哪些"""
        result = service.visible_resources(who.user_id, workspace_id, resource_type, action)
        return {"all": result.all_, "ids": sorted(result.ids)}

    @router.get("/me/check")
    async def check(workspace_id: IdPath, who: Who, resource: str, action: str = "use"):
        """我对某个资源有没有某项权限"""
        return {"allowed": service.check(who.user_id, workspace_id, resource, action)}
