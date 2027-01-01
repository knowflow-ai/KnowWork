"""左栏菜单的接口：成员读自己空间的，空间所有者和管理员保存、恢复默认。"""

from collections.abc import Awaitable, Callable
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Path, Response
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator

from ..auth.principal import Principal
from .service import Forbidden, SidebarMenuService

IdPath = Annotated[str, Path(pattern=r"^[A-Za-z0-9_.\-]{1,64}$")]
DENIED = "只有空间所有者和管理员能调整左栏菜单"
MAX_ITEMS = 200
FIXED = {"@new-chat", "@more"}


class MenuItem(BaseModel):
    model_config = ConfigDict(extra="forbid")

    # 站内地址：一个斜杠开头，不收 //host 这种会跳到外面的
    key: Annotated[str, Field(max_length=200, pattern=r"^/[A-Za-z0-9_\-][A-Za-z0-9_\-./%~@]*$")] | Literal["@new-chat", "@more"]
    place: Literal["main", "more", "hidden"]
    label: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=24,
                                           pattern=r"^[^\p{Cc}\p{Zl}\p{Zp}]+$")] | None = None


class MenuBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    items: Annotated[list[MenuItem], Field(max_length=MAX_ITEMS + len(FIXED))]

    @field_validator("items")
    @classmethod
    def _unique(cls, items: list[MenuItem]) -> list[MenuItem]:
        if len({item.key for item in items}) != len(items):
            raise ValueError("同一个菜单只能出现一次")
        fixed = [item for item in items if item.key in FIXED]
        if any(item.place != "main" or not item.label for item in fixed):
            raise ValueError("固定入口只能改名")
        if len(items) - len(fixed) > MAX_ITEMS:
            raise ValueError("菜单数量过多")
        return items


def build_router(service: SidebarMenuService, member: Callable[..., Awaitable[Principal]],
                 manager: Callable[..., Awaitable[Principal]]) -> APIRouter:
    """member：空间成员（读）；manager：带空间管理范围的身份（改，是不是管理员由服务判断）。"""
    router = APIRouter(prefix="/api/workspaces/{workspace_id}/menu", tags=["menu"])

    @router.get("")
    async def view(workspace_id: IdPath, who: Annotated[Principal, Depends(member)]) -> dict:
        """左栏菜单设置
        按顺序列出每个菜单放在哪：main 左栏、more 收进「更多」、hidden 不显示。没设过时 items 为 null，按产品自带的样子。"""
        return {"items": await service.view(workspace_id)}

    @router.put("")
    async def save(workspace_id: IdPath, body: MenuBody, who: Annotated[Principal, Depends(manager)]) -> dict:
        """保存左栏菜单设置
        整份覆盖，对当前空间生效。label 可选，省略时用原名。固定入口 @new-chat 和 @more 仅可改名。
        不显示只是不列出来，不改变谁能用。"""
        items = [item.model_dump(exclude_none=True) for item in body.items]
        try:
            await service.save(who.user_id, workspace_id, items)
        except Forbidden as error:
            raise HTTPException(status_code=403, detail=DENIED) from error
        return {"items": items}

    @router.delete("", status_code=204)
    async def reset(workspace_id: IdPath, who: Annotated[Principal, Depends(manager)]) -> Response:
        """左栏菜单恢复默认"""
        try:
            await service.reset(who.user_id, workspace_id)
        except Forbidden as error:
            raise HTTPException(status_code=403, detail=DENIED) from error
        return Response(status_code=204)

    return router
