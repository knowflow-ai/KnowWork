"""审计查询接口：`GET /api/workspaces/{workspace_id}/audit-logs`。

调用者由装配方给的依赖算出（主线用 principals.scoped_principal(identity, AUDIT_SCOPE)：API Key 必须带
audit:read，且没有绑定到别的空间）；这里再判定是该空间的 owner 或 admin（workspace:edit）。
权限服务不健康时 503，不放行（fail-closed）。
"""

from collections.abc import Awaitable, Callable, Mapping
from datetime import datetime
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Path, Query, Request

from ..access.service import AccessService
from ..access.vocab import WORKSPACE_RESOURCE, Action
from ..auth.principal import Principal
from .categories import CATEGORIES, category_of
from .models import AuditLog
from .query import MAX_LIMIT, AuditFilter, AuditQuery, InvalidCursor

AUDIT_SCOPE = "audit:read"
FORBIDDEN = "只有工作空间的所有者或管理员可以查看审计日志"
UNAVAILABLE = "权限服务暂时不可用，请稍后重试"
IdPath = Annotated[str, Path(pattern=r"^[A-Za-z0-9_.\-]{1,64}$")]
ActionQuery = Annotated[str | None, Query(max_length=64, pattern=r"^[a-z0-9_]+(\.[a-z0-9_]+)*(\.\*)?$")]
ActorQuery = Annotated[str | None, Query(alias="actorId", max_length=64)]
ActorTypeQuery = Annotated[Literal["human", "agent", "system"] | None, Query(alias="actorType")]
ResultQuery = Annotated[Literal["success", "denied", "failed"] | None, Query()]
CategoryQuery = Annotated[Literal[CATEGORIES] | None, Query()]  # type: ignore[valid-type]
HideInternalQuery = Annotated[bool, Query(alias="hideInternal")]


def audit_view(row: AuditLog, *, resource_name: str | None = None, session_title: str | None = None,
               operation: str | None = None) -> dict:
    return {"id": row.id, "occurredAt": row.occurred_at.isoformat(), "actorType": row.actor_type,
            "actorId": row.actor_id, "credentialType": row.credential_type, "credentialId": row.credential_id,
            "action": row.action, "resourceType": row.resource_type, "resourceId": row.resource_id,
            "result": row.result, "statusCode": row.status_code, "ip": row.ip, "requestId": row.request_id,
            "sessionId": row.session_id, "detail": row.detail or {}, "category": category_of(row.action),
            "resourceName": resource_name, "sessionTitle": session_title, "operation": operation}


def operation_titles(schema: Mapping[str, Any]) -> dict[tuple[str, str], str]:
    """接口文档里每个接口的中文标题，按（方法, 路由模板）查（2026-12-17 起）。

    没在 actions.py 登记、也没在路由上声明动作名的写接口，动作名是按路由推出的（「cancel.create」），前端配不了句子，
    原来审计页只能写「调用了接口 cancel.create」，同一个推出名还可能是好几个接口。每个路由处理函数都必须写中文的文档
    标题（tests/test_api_docs.py 拦着），审计记录的 detail 里记着方法和路由模板（老记录也有），所以按它取文档标题
    给页面兜底，新接口不登记也看得懂。"""
    titles: dict[tuple[str, str], str] = {}
    for path, operations in schema.get("paths", {}).items():
        for method, operation in operations.items():
            if isinstance(operation, Mapping) and operation.get("summary"):
                titles[(method.upper(), path)] = operation["summary"]
    return titles


def _operation(titles: Mapping[tuple[str, str], str], row: AuditLog) -> str | None:
    detail = row.detail or {}
    method, route = detail.get("method"), detail.get("route")
    return titles.get((method, route)) if isinstance(method, str) and isinstance(route, str) else None


def _aware(value: datetime | None, label: str) -> datetime | None:
    if value is not None and value.tzinfo is None:
        raise HTTPException(status_code=422, detail=f"{label} 必须带时区")
    return value


def build_router(query: AuditQuery, access: AccessService,
                 current_principal: Callable[..., Awaitable[Principal]]) -> APIRouter:
    router = APIRouter(prefix="/api/workspaces/{workspace_id}", tags=["audit"])
    Who = Annotated[Principal, Depends(current_principal)]

    @router.get("/audit-logs")
    async def list_logs(request: Request, workspace_id: IdPath, who: Who, since: datetime | None = None,
                        until: datetime | None = None,
                        actor_id: ActorQuery = None, actor_type: ActorTypeQuery = None, action: ActionQuery = None,
                        result: ResultQuery = None, category: CategoryQuery = None,
                        hide_internal: HideInternalQuery = False,
                        limit: Annotated[int, Query(ge=1, le=MAX_LIMIT)] = 50,
                        cursor: Annotated[str | None, Query(max_length=400)] = None):
        """查审计日志
        category 按类别筛（login、permission、config、data、tool、internal），hideInternal 不列内部调用；每条带上
        类别、对象名字（resourceName）、所在对话的标题（sessionTitle）和接口的中文标题（operation，没有动作句子时
        页面用它），取不到的为空。"""
        if not access.engine.healthy:
            raise HTTPException(status_code=503, detail=UNAVAILABLE)
        if not access.check(who.user_id, workspace_id, WORKSPACE_RESOURCE, Action.EDIT):
            raise HTTPException(status_code=403, detail=FORBIDDEN)
        flt = AuditFilter(since=_aware(since, "since"), until=_aware(until, "until"), actor_id=actor_id,
                          actor_type=actor_type, action=action, result=result, category=category,
                          hide_internal=hide_internal)
        try:
            page = await query.page(workspace_id, flt, limit=limit, cursor=cursor)
        except InvalidCursor as error:
            raise HTTPException(status_code=422, detail="游标无效") from error
        titles = operation_titles(request.app.openapi())
        return {"items": [audit_view(row, resource_name=page.resource_names.get((row.resource_type, row.resource_id)),
                                     session_title=page.session_titles.get(row.session_id or ""),
                                     operation=_operation(titles, row))
                          for row in page.items], "next": page.next}

    return router
