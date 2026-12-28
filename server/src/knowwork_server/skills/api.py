"""技能的公开 HTTP 接口。调用者身份由主线注入（current_principal）。

两组路由，范围由路径决定，服务层再按范围过滤（空间路由碰不到个人技能，反之亦然）：
- 空间技能 `/api/workspaces/{workspace_id}/skills`：单个技能上的操作用 access.deps.require_permission 判定
  `skill:{skill_id}` 的 use / edit / owner；安装与列表要求空间成员，安装另要求对全部技能有 owner；
- 个人技能 `/api/workspaces/{workspace_id}/me/skills`：要求空间成员，服务层只认本人的技能。上传即发布，没有发布接口；
  列表里每个技能带最近一次提交（submission）与没生效的原因（inactive）；`/me/skills/available` 是我在对话里
  能用的全部技能（企业、空间、个人、内置）；`/me/skills/market` 是上架给我的，装、卸也在这里（installs.py）；提交到空间与审核的路由在 submissions_api。
扩展登记的、带类型名的技能（kinds.py）在列表和详情里另带 kindLabel 与 title，界面据此标出是哪一种、显示它的名字。

安装与更新草稿的请求体是 ZIP 原始字节（Content-Type: application/zip），边读边计数，超过上限立即 413。
更新草稿与发布可以带 `If-Match: <draft_revision>` 做乐观并发。
API Key 需要范围 skills:read（读）或 skills:write（写）。
"""

from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING, Annotated
from urllib.parse import quote

from fastapi import APIRouter, Depends, Header, HTTPException, Path, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field

from ..access.deps import require_permission
from ..access.service import AccessService
from ..audit.context import annotate
from ..auth.principal import Principal
from .errors import SkillError
from .service import SkillService
from .views import Actor, SkillView

if TYPE_CHECKING:
    from . import Skills

SCOPE_READ = "skills:read"
SCOPE_WRITE = "skills:write"
ZIP_TYPES = ("application/zip", "application/x-zip-compressed", "application/octet-stream")
IdPath = Annotated[str, Path(pattern=r"^[A-Za-z0-9_.\-]{1,64}$")]


class PublishBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    version: str | None = Field(default=None, max_length=64)
    default_install: bool | None = None  # 给了就是一并上架：替成员装好，或只放进市场


class EnableBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    default_install: bool | None = None  # 上架后替成员装好；不给就保持原来的


class CategoryBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    category: str = Field(max_length=80)  # 空串是不分类；字数由服务层判


class InstallBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    key: str = Field(min_length=1, max_length=80)
    installed: bool


class EnvBody(BaseModel):
    """要改的环境变量：名字 → 新值，空串或 null 是清掉；没列出的不变。"""

    model_config = ConfigDict(extra="forbid")

    values: dict[Annotated[str, Field(pattern=r"^[A-Z][A-Z0-9_]{0,63}$")], str | None] = Field(max_length=32)
    # 允许发往的域名（出网代理只往这些域名代填）：名字 → 域名列表，空列表或 null 是清掉（回到技能作者写的）
    hosts: dict[Annotated[str, Field(pattern=r"^[A-Z][A-Z0-9_]{0,63}$")],
                Annotated[list[Annotated[str, Field(max_length=253)]], Field(max_length=16)] | None] = Field(
        default_factory=dict, max_length=32)


def _http(error: SkillError) -> HTTPException:
    return HTTPException(status_code=error.status, detail=error.detail())


def actor_of(principal: Principal, workspace_id: str, *, write: bool) -> Actor:
    if not principal.allows(SCOPE_WRITE if write else SCOPE_READ):
        raise HTTPException(status_code=403, detail={"code": "forbidden_scope", "message": "API Key 缺少所需范围"})
    return Actor(user_id=principal.user_id, workspace_id=workspace_id)


def revision_of(if_match: str | None) -> int | None:
    if if_match is None:
        return None
    try:
        return int(if_match.strip().strip('"'))
    except ValueError as error:
        raise HTTPException(status_code=400, detail={"code": "invalid_request", "message": "If-Match 必须是草稿修订号"}) \
            from error


async def read_archive(request: Request, limit: int) -> bytes:
    content_type = (request.headers.get("content-type") or "").split(";")[0].strip().lower()
    if content_type not in ZIP_TYPES:
        raise HTTPException(status_code=415, detail={"code": "unsupported_media_type", "message": "请求体必须是 ZIP"})
    declared = request.headers.get("content-length")
    if declared is not None and declared.isdigit() and int(declared) > limit:
        raise HTTPException(status_code=413, detail={"code": "archive_too_large", "message": "ZIP 超过大小上限"})
    chunks: list[bytes] = []
    size = 0
    async for chunk in request.stream():
        size += len(chunk)
        if size > limit:
            raise HTTPException(status_code=413, detail={"code": "archive_too_large", "message": "ZIP 超过大小上限"})
        chunks.append(chunk)
    return b"".join(chunks)


async def call_service(awaitable):
    try:
        return await awaitable
    except SkillError as error:
        raise _http(error) from error


def build_router(skills: "Skills", access: AccessService,
                 current_principal: Callable[..., Awaitable[Principal]]) -> APIRouter:
    router = APIRouter(prefix="/api/workspaces/{workspace_id}", tags=["skills"])

    def skill_permission(action: str):
        return require_permission(access, current_principal, lambda p: f"skill:{p['skill_id']}", action)

    service = skills.service
    member = require_permission(access, current_principal, lambda p: "workspace", "use")
    _workspace_collection(router, skills, member)
    _personal_collection(router, skills, member)
    _items(router, service, "/skills", "workspace", skill_permission)
    _items(router, service, "/me/skills", "personal", lambda _action: member)
    return router


def _install_route(router: APIRouter, service: SkillService, base: str, scope: str, Who) -> None:
    @router.post(base, status_code=201)
    async def install(workspace_id: IdPath, request: Request, who: Who):
        """新建技能"""
        actor = actor_of(who, workspace_id, write=True)
        archive = await read_archive(request, service.limits.max_archive_bytes)
        return (await call_service(service.install(actor, scope, archive))).to_json()


def _shown(skills: "Skills", view: SkillView) -> dict:
    """技能的 JSON，带类型的另加类型名与显示名（按草稿，没有草稿清单时按发布版本）。"""
    display = skills.kinds.display(view.draft or view.published)
    return {**view.to_json(), **(display.to_json() if display else {})}


def zip_response(name: str, body: bytes) -> Response:
    """技能包下载"""
    return Response(content=body, media_type="application/zip",
                    headers={"content-disposition": f"attachment; filename*=UTF-8''{quote(name)}"})


def _workspace_collection(router: APIRouter, skills: "Skills", member) -> None:
    Who = Annotated[Principal, Depends(member)]
    _install_route(router, skills.service, "/skills", "workspace", Who)

    @router.get("/skills")
    async def list_skills(workspace_id: IdPath, who: Who):
        """列出技能
        每个技能带在对话里没生效的原因（inactive：被同名的企业技能顶掉、认领的工具已被企业技能占用）。"""
        views = await call_service(skills.service.list(actor_of(who, workspace_id, write=False), "workspace"))
        inactive = await skills.delivery.catalog.inactive_workspace(workspace_id)
        return {"skills": [{**_shown(skills, view), "inactive": inactive.get(view.id)} for view in views]}


def _personal_collection(router: APIRouter, skills: "Skills", member) -> None:
    Who = Annotated[Principal, Depends(member)]
    _install_route(router, skills.service, "/me/skills", "personal", Who)

    @router.get("/me/skills")
    async def list_mine(workspace_id: IdPath, who: Who):
        """列出我的技能
        每个技能带最近一次提交到空间的记录，以及在对话里没生效的原因（被同名的空间技能顶掉、认领的工具已被占用）。"""
        actor = actor_of(who, workspace_id, write=False)
        views = await call_service(skills.service.list(actor, "personal"))
        latest = await call_service(skills.submissions.latest(actor))
        inactive = await skills.delivery.catalog.inactive_personal(workspace_id, actor.user_id)
        return {"skills": [{**_shown(skills, view),
                            "submission": latest[view.id].to_json() if view.id in latest else None,
                            "inactive": inactive.get(view.id)} for view in views]}

    @router.get("/me/skills/available")
    async def available(workspace_id: IdPath, who: Who):
        """我能用的技能
        对话里能 @ 或会被自动用上的全部技能：授权给我的空间技能、我的个人技能、内置技能。"""
        actor = actor_of(who, workspace_id, write=False)
        found = await skills.available.for_user(workspace_id, actor.user_id)
        def shown(skill) -> dict:
            display = skills.kinds.describe(skill.kind, skill.kind_definition, skill.name)
            return {**skill.to_json(), **(display.to_json() if display else {})}

        return {"skills": [shown(skill) for skill in found]}

    @router.get("/me/skills/market")
    async def market(workspace_id: IdPath, who: Who):
        """技能市场
        管理员上架给我的全部技能（企业、空间、内置），各带我装没装（installed）、装了却没生效的原因（inactive）。"""
        actor = actor_of(who, workspace_id, write=False)
        found = await skills.available.market(workspace_id, actor.user_id)

        def shown(skill) -> dict:
            display = skills.kinds.describe(skill.kind, skill.kind_definition, skill.name)
            return {**skill.to_json(), **(display.to_json() if display else {})}

        return {"skills": [shown(skill) for skill in found]}

    @router.get("/me/skills/market/content")
    async def market_content(workspace_id: IdPath, who: Who, key: Annotated[str, Query(min_length=1, max_length=200)]):
        """市场里一个技能的正文
        上架给我的技能（装没装都行）现在这一版的 SKILL.md 正文；不在我市场里的是 404。"""
        actor = actor_of(who, workspace_id, write=False)
        return {"content": await call_service(skills.available.content(workspace_id, actor.user_id, key))}

    @router.put("/me/skills/market", status_code=204)
    async def set_installed(workspace_id: IdPath, body: InstallBody, who: Who):
        """安装或卸载市场里的技能
        只影响我自己，新开的对话生效。"""
        actor = actor_of(who, workspace_id, write=True)
        annotate(resource_id=body.key.split(":", 1)[-1])
        await call_service(skills.available.set_installed(workspace_id, actor.user_id, body.key, body.installed))
        return Response(status_code=204)


def _items(router: APIRouter, service: SkillService, base: str, scope: str, permission) -> None:
    item = f"{base}/{{skill_id}}"
    Reader = Annotated[Principal, Depends(permission("use"))]
    Editor = Annotated[Principal, Depends(permission("edit"))]
    Owner = Annotated[Principal, Depends(permission("owner"))]

    @router.get(item)
    async def detail(workspace_id: IdPath, skill_id: IdPath, who: Reader):
        """一个技能的详情"""
        view, releases = await call_service(service.get(actor_of(who, workspace_id, write=False), skill_id, scope=scope))
        display = service.kinds.display(view.draft or view.published)  # 带类型的标出类型名与显示名
        return {**view.to_json(), **(display.to_json() if display else {}),
                "releases": [release.to_json() for release in releases]}

    @router.get(f"{item}/content")
    async def content(workspace_id: IdPath, skill_id: IdPath, who: Editor):
        """技能的正文
        现在这一版的 SKILL.md 正文，只给能改这个技能的人。"""
        return {"content": await call_service(service.content(actor_of(who, workspace_id, write=False), skill_id,
                                                              scope=scope))}

    @router.get(f"{item}/archive")
    async def archive(workspace_id: IdPath, skill_id: IdPath, who: Editor):
        """下载技能包
        现在这一版，只给能改这个技能的人。"""
        return zip_response(*await call_service(service.archive(actor_of(who, workspace_id, write=False), skill_id,
                                                                scope=scope)))

    @router.put(f"{item}/draft")
    async def replace_draft(workspace_id: IdPath, skill_id: IdPath, request: Request, who: Editor,
                            if_match: str | None = Header(default=None)):
        """保存技能草稿"""
        actor = actor_of(who, workspace_id, write=True)
        archive = await read_archive(request, service.limits.max_archive_bytes)
        return (await call_service(service.replace_draft(actor, skill_id, archive, scope=scope,
                                                  expected_revision=revision_of(if_match)))).to_json()

    _toggle_routes(router, service, item, scope, Editor)

    if scope == "workspace":  # 个人技能上传即发布
        _publish_route(router, service, item, Owner)

        @router.put(f"{item}/category")
        async def set_category(workspace_id: IdPath, skill_id: IdPath, body: CategoryBody, who: Editor):
            """改技能在市场里的分类"""
            view = await call_service(service.set_category(actor_of(who, workspace_id, write=True), skill_id,
                                                           body.category, scope=scope))
            return view.to_json()

    @router.put(f"{item}/env")
    async def set_env(workspace_id: IdPath, skill_id: IdPath, body: EnvBody, who: Owner):
        """填写技能的环境变量
        值只写不读，接口只回已经填了哪些名字（envFilled）；空串或 null 是清掉。填了允许发往的域名（或技能作者写了）的凭据
        不进沙箱，由出网代理往这些域名代填；其余的在技能加载以后把真值注入它跑的命令（输出不打码）。"""
        annotate(resource_id=skill_id, envNames=sorted(body.values))  # 只记名字，不记值
        view = await call_service(service.set_env(actor_of(who, workspace_id, write=True), skill_id, body.values,
                                                  hosts=body.hosts, scope=scope))
        return view.to_json()

    @router.delete(item, status_code=204)
    async def remove(workspace_id: IdPath, skill_id: IdPath, who: Owner):
        """删除技能"""
        await call_service(service.delete(actor_of(who, workspace_id, write=True), skill_id, scope=scope))
        return Response(status_code=204)


def _publish_route(router: APIRouter, service: SkillService, item: str, Owner) -> None:
    @router.post(f"{item}/publish", status_code=201)
    async def publish(workspace_id: IdPath, skill_id: IdPath, who: Owner, body: PublishBody | None = None,
                      if_match: str | None = Header(default=None)):
        """发布技能
        带 default_install 就是一并上架：true 替成员装好，false 只放进市场由成员自己装。"""
        actor = actor_of(who, workspace_id, write=True)
        release = await call_service(service.publish(actor, skill_id, scope="workspace",
                                              version=body.version if body else None,
                                              expected_revision=revision_of(if_match),
                                              default_install=body.default_install if body else None))
        return release.to_json()


def _toggle_routes(router: APIRouter, service: SkillService, item: str, scope: str, Editor) -> None:
    @router.post(f"{item}/enable")
    async def enable(workspace_id: IdPath, skill_id: IdPath, who: Editor, body: EnableBody | None = None):
        """启用技能
        空间技能就是上架；也用来改要不要默认安装（default_install）。"""
        actor = actor_of(who, workspace_id, write=True)
        return (await call_service(service.set_enabled(
            actor, skill_id, True, scope=scope, default_install=body.default_install if body else None))).to_json()

    @router.post(f"{item}/disable")
    async def disable(workspace_id: IdPath, skill_id: IdPath, who: Editor):
        """停用技能
        空间技能就是下架。"""
        actor = actor_of(who, workspace_id, write=True)
        return (await call_service(service.set_enabled(actor, skill_id, False, scope=scope))).to_json()
