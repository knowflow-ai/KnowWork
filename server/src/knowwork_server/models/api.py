"""模型接入的 HTTP 接口。

厂商、模型与连通测试是全平台共用的配置（/api/system/...），只给系统管理员：路由上用
access.deps.require_system_admin 判，服务里再判一次。
空间用量（/api/workspaces/{ws}/usage）要求空间 admin（workspace:edit）；个人用量给空间成员。
调用者身份由主线注入（current_principal）。
"""

from collections.abc import Awaitable, Callable
from dataclasses import asdict
from datetime import date
from typing import Annotated, Protocol

import httpx
from fastapi import APIRouter, Depends, HTTPException, Path, Query, Response

from ..access.deps import require_permission, require_system_admin
from ..access.vocab import WORKSPACE_RESOURCE
from ..auth.principal import Principal
from .core import ADMIN_ACTION, Authorizer
from .errors import Conflict, Denied, Invalid, ModelsError, NotFound, Unavailable
from .listing import list_upstream_models
from .probe import DEFAULT_PROBE_TIMEOUT, pick_capability, probe
from .recorder import GroupBy, UsageRecorder
from .schemas import Capability, ModelCreate, ModelDefaultsUpdate, ModelUpdate, ProviderCreate, ProviderUpdate
from .service import ModelCatalog

_STATUS = {Denied: 403, NotFound: 404, Conflict: 409, Invalid: 422, Unavailable: 503}
IdPath = Annotated[str, Path(pattern=r"^[A-Za-z0-9_.\-]{1,64}$")]


def _http(error: ModelsError) -> HTTPException:
    for kind, status in _STATUS.items():
        if isinstance(error, kind):
            return HTTPException(status_code=status, detail=str(error))
    return HTTPException(status_code=500, detail="服务暂时不可用")


async def _call(awaitable):
    try:
        return await awaitable
    except ModelsError as error:
        raise _http(error) from error


def build_router(catalog: ModelCatalog, recorder: UsageRecorder, authorizer: Authorizer,
                 current_principal: Callable[..., Awaitable[Principal]], probe_http: httpx.AsyncClient, *,
                 probe_timeout: float = DEFAULT_PROBE_TIMEOUT) -> APIRouter:
    """probe_http 由调用方持有并负责关闭（不要带 base_url 与默认鉴权头）。"""
    router = APIRouter(tags=["models"])
    system = APIRouter(prefix="/api/system")
    System = Annotated[Principal, Depends(require_system_admin(authorizer, current_principal))]
    _providers(system, catalog, System, probe_http)
    _models(system, catalog, System, probe_http, probe_timeout)
    workspace = APIRouter(prefix="/api/workspaces/{workspace_id}")
    admin = require_permission(authorizer, current_principal, lambda _: WORKSPACE_RESOURCE, ADMIN_ACTION)
    Admin = Annotated[Principal, Depends(admin)]
    Who = Annotated[Principal, Depends(current_principal)]
    _member_routes(workspace, catalog, recorder, Who, Admin)
    router.include_router(system)
    router.include_router(workspace)
    return router


def _providers(router: APIRouter, catalog: ModelCatalog, Admin, http: httpx.AsyncClient) -> None:
    @router.get("/model-providers")
    async def list_providers(who: Admin):
        """列出模型厂商"""
        return [asdict(v) for v in await _call(catalog.list_providers(who.user_id))]

    @router.get("/model-providers/{provider_id}/models")
    async def list_provider_models(provider_id: IdPath, who: Admin):
        """读取厂商提供的模型
        用这个厂商的地址和密钥现查一次，添加模型时挑选用。读不到（没有这个接口、连不上、密钥不对）时 ok 为 false，
        message 是原因，模型名照样可以手填。"""
        base_url, api_key = await _call(catalog.provider_endpoint(who.user_id, provider_id))
        return asdict(await list_upstream_models(http, base_url, api_key))

    @router.post("/model-providers", status_code=201)
    async def create_provider(body: ProviderCreate, who: Admin):
        """添加模型厂商"""
        return asdict(await _call(catalog.create_provider(who.user_id, body)))

    @router.patch("/model-providers/{provider_id}")
    async def update_provider(provider_id: IdPath, body: ProviderUpdate, who: Admin):
        """修改模型厂商"""
        return asdict(await _call(catalog.update_provider(who.user_id, provider_id, body)))

    @router.delete("/model-providers/{provider_id}", status_code=204)
    async def delete_provider(provider_id: IdPath, who: Admin):
        """删除模型厂商"""
        await _call(catalog.delete_provider(who.user_id, provider_id))
        return Response(status_code=204)


def _models(router: APIRouter, catalog: ModelCatalog, Admin, http: httpx.AsyncClient, timeout: float) -> None:
    @router.get("/model-defaults")
    async def model_defaults(who: Admin):
        """默认模型
        chat 是对话默认模型、background 是后台任务模型的 id，没选为 null；in_use 是此刻实际落到的模型 id。"""
        return await _call(catalog.model_defaults(who.user_id))

    @router.put("/model-defaults")
    async def set_model_defaults(body: ModelDefaultsUpdate, who: Admin):
        """设置默认模型
        只改带了的那一项；给 null 是不选：对话默认退回自动（别名叫 default 的，没有就用最早添加的对话模型），
        后台任务跟对话默认一样。"""
        return await _call(catalog.set_model_defaults(who.user_id, body))

    @router.get("/models")
    async def list_models(who: Admin):
        """列出模型"""
        return [asdict(v) for v in await _call(catalog.list_models(who.user_id))]

    @router.post("/models", status_code=201)
    async def create_model(body: ModelCreate, who: Admin):
        """添加模型"""
        return asdict(await _call(catalog.create_model(who.user_id, body)))

    @router.patch("/models/{model_id}")
    async def update_model(model_id: IdPath, body: ModelUpdate, who: Admin):
        """修改模型"""
        return asdict(await _call(catalog.update_model(who.user_id, model_id, body)))

    @router.delete("/models/{model_id}", status_code=204)
    async def delete_model(model_id: IdPath, who: Admin):
        """删除模型"""
        await _call(catalog.delete_model(who.user_id, model_id))
        return Response(status_code=204)

    @router.post("/models/{model_id}/test")
    async def test_model(model_id: IdPath, who: Admin,
                         capability: Annotated[Capability | None, Query()] = None):
        """测试模型调用"""
        route, view = await _call(catalog.route_by_id(who.user_id, model_id))
        chosen = capability.value if capability else pick_capability(view.capabilities)
        return asdict(await probe(http, route, chosen, timeout=timeout))


def _member_routes(router: APIRouter, catalog: ModelCatalog, recorder: UsageRecorder, Who, Admin) -> None:
    @router.get("/usage")
    async def usage(workspace_id: IdPath, who: Admin, start: Annotated[date, Query()],
                    end: Annotated[date, Query()], group_by: Annotated[GroupBy, Query()] = GroupBy.USER,
                    user_id: Annotated[str | None, Query(max_length=64)] = None):
        """用量统计（管理员）"""
        rows = await _call(recorder.summary(workspace_id, start, end, group_by, user_id=user_id))
        return [asdict(row) for row in rows]

    @router.get("/usage/me")
    async def my_usage(workspace_id: IdPath, who: Who, start: Annotated[date, Query()],
                       end: Annotated[date, Query()], group_by: Annotated[GroupBy, Query()] = GroupBy.MODEL):
        """我的用量"""
        if group_by == GroupBy.USER:
            raise HTTPException(status_code=422, detail="个人用量只能按模型或按天汇总")
        if not catalog.is_member(who.user_id, workspace_id):
            raise HTTPException(status_code=403, detail="无权限执行该操作")
        rows = await _call(recorder.summary(workspace_id, start, end, group_by, user_id=who.user_id))
        return [asdict(row) for row in rows]


class _Caller(Protocol):
    """会话一侧的调用者（conversations.api.Actor 满足它）：只用空间与人。"""

    workspace_id: str
    user_id: str


def build_chat_models_router(catalog: ModelCatalog, recorder: UsageRecorder,
                             current_actor: Callable[..., Awaitable[_Caller]]) -> APIRouter:
    """输入框选模型用的清单：跟会话接口同一套身份（能聊天就能列），不要「管理模型」的权限。"""
    router = APIRouter(prefix="/api/workspaces/{workspace_id}/chat-models")
    Who = Annotated[_Caller, Depends(current_actor)]

    @router.get("")
    async def list_chat_models(who: Who, conversation_id: Annotated[str | None, Query(max_length=128)] = None):
        """输入框能选的对话模型
        selected 是默认选哪个：这段对话上次用的；新对话（或这段还没调过模型）用这个人上次用的；都没有用默认模型。"""
        models = await _call(catalog.chat_models())
        last = None
        if conversation_id is not None:
            last = await _call(recorder.last_model(who.workspace_id, who.user_id, conversation_id))
        if last is None:
            last = await _call(recorder.last_model(who.workspace_id, who.user_id))
        return {"items": [asdict(m) for m in models], "selected": _selected(models, last)}

    return router


def _selected(models, last: str | None) -> str | None:
    """上次用的还能选就选它（以前宿主一律请求 default，记的就是 default，算默认模型）；否则默认模型；都没有为 None。"""
    aliases = {m.alias for m in models}
    if last is not None and last in aliases:
        return last
    default = next((m.alias for m in models if m.default), None)
    return default if default is not None else next(iter(m.alias for m in models), None)
