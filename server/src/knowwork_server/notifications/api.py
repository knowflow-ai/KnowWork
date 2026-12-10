"""站内通知的接口（本人）：列出最近的、有没有未读、点一条标已读、全部标已读（或只标看过的那几条）。"""

from collections.abc import Awaitable, Callable
from dataclasses import asdict
from typing import Annotated

from fastapi import APIRouter, Depends, Path, Response
from pydantic import BaseModel, ConfigDict, Field

from ..auth.principal import Principal
from .service import NotificationService

IdPath = Annotated[str, Path(pattern=r"^[A-Za-z0-9_.\-]{1,64}$")]


class ReadBody(BaseModel):
    """只标这几条（面板里看过的）；不给是全部"""

    model_config = ConfigDict(extra="forbid")
    ids: list[Annotated[str, Field(pattern=r"^[A-Za-z0-9_.\-]{1,64}$")]] | None = Field(default=None, max_length=100)


def build_notifications_router(service: NotificationService,
                               current_principal: Callable[..., Awaitable[Principal]]) -> APIRouter:
    router = APIRouter(prefix="/api/workspaces/{workspace_id}/me/notifications", tags=["notifications"])
    Who = Annotated[Principal, Depends(current_principal)]

    @router.get("")
    async def my_notifications(workspace_id: IdPath, who: Who) -> dict:
        """我的通知
        最近 30 天的，新的在前（最多 50 条）；unread 是有没有没读的（侧栏通知图标上的小圆点）。每条带站内链接，点了跳过去。"""
        items, unread = await service.mine(who.user_id, workspace_id)
        return {"items": [asdict(item) for item in items], "unread": unread}

    @router.post("/{notification_id}/read", status_code=204)
    async def read_one(workspace_id: IdPath, notification_id: IdPath, who: Who) -> Response:
        """标一条通知已读"""
        await service.read(who.user_id, workspace_id, notification_id)
        return Response(status_code=204)

    @router.post("/read", status_code=204)
    async def read_all(workspace_id: IdPath, who: Who, body: ReadBody | None = None) -> Response:
        """全部标为已读
        给了 ids 只标这几条：通知面板关上时把刚才看过的标成已读，看的这会儿新到的不跟着标。"""
        await service.read(who.user_id, workspace_id, ids=body.ids if body is not None else None)
        return Response(status_code=204)

    return router
