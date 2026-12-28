"""插件的接口。

空间所有者和管理员：
- GET /api/workspaces/{ws}/plugins            这个空间的插件与各自的档
- PUT /api/workspaces/{ws}/plugins/{key}      定一个插件的档（off 未上架、optional 已上架、on 已上架并默认安装）

成员本人：
- GET /api/workspaces/{ws}/me/plugins         管理员给了我的插件，和我自己的开关
- PUT /api/workspaces/{ws}/me/plugins/{key}   装或卸一个市场里的插件
- PUT /api/workspaces/{ws}/me/plugins/{key}/pin   固定到我的侧栏，或取消

改完以后新开的对话和下一次恢复的对话生效；正在进行的一轮不受影响。
"""

from collections.abc import Awaitable, Callable
from dataclasses import asdict
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Path
from pydantic import BaseModel, ConfigDict, Field

from ..auth.principal import Principal
from .service import Forbidden, Invalid, PluginService

IdPath = Annotated[str, Path(pattern=r"^[A-Za-z0-9_.\-]{1,64}$")]
KeyPath = Annotated[str, Path(pattern=r"^[a-z][a-z0-9-]{0,47}$")]


class GrantItem(BaseModel):
    model_config = ConfigDict(extra="forbid")

    subject: str = Field(max_length=128)
    action: Literal["use", "edit", "owner"] = "use"  # 预置插件只认 use，别的档服务里说明原因拒掉


class ModeBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    mode: Literal["off", "on", "optional"] | None = None
    # 给谁用：role:editor 是全体成员；否则是部门、用户组、个人这些授权对象。整体替换（同空间插件）
    grants: list[GrantItem] | None = Field(default=None, max_length=200)
    pinned: bool | None = None  # 给所有人固定到侧栏；固定了就是默认安装


class SwitchBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    enabled: bool


class PinBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    pinned: bool


def build_router(service: PluginService, current_principal: Callable[..., Awaitable[Principal]]) -> APIRouter:
    router = APIRouter(prefix="/api/workspaces/{workspace_id}/plugins", tags=["plugins"])
    Who = Annotated[Principal, Depends(current_principal)]
    denied = "只有空间所有者和管理员能管理插件"

    @router.get("")
    async def workspace_plugins(workspace_id: IdPath, who: Who) -> dict:
        """空间的插件
        这个空间能用的插件，和管理员给每个定的档：未上架、已上架（成员自己装）、已上架并默认安装（替成员装好，自己能卸）。"""
        try:
            return {"plugins": [asdict(item) for item in await service.workspace_plugins(who.user_id, workspace_id)]}
        except Forbidden as error:
            raise HTTPException(status_code=403, detail=denied) from error

    @router.put("/{key}")
    async def set_mode(workspace_id: IdPath, key: KeyPath, body: ModeBody, who: Who) -> dict:
        """定一个插件的档、给谁用、给不给所有人固定到侧栏
        没给的项不动。给所有人固定的同时设成默认安装；取消默认安装、下架时不再固定，成员可以自己取消。新开的对话和下一次恢复的对话按新的设置生效。给谁用里有全体成员（role:editor）就是全空间，否则只给
        选中的对象（资源授权的 plugin:<键>，只有使用一档）。系统级插件（scope 是 system）只有系统管理员能改，只有 on、off。"""
        grants = None if body.grants is None else {item.subject: item.action for item in body.grants}
        try:
            return asdict(await service.update(who.user_id, workspace_id, key, mode=body.mode, grants=grants,
                                               pinned=body.pinned))
        except Forbidden as error:
            raise HTTPException(status_code=403, detail=str(error) or denied) from error
        except Invalid as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    return router


def build_me_router(service: PluginService, current_principal: Callable[..., Awaitable[Principal]]) -> APIRouter:
    router = APIRouter(prefix="/api/workspaces/{workspace_id}/me/plugins", tags=["plugins"])
    Who = Annotated[Principal, Depends(current_principal)]
    denied = "你不是这个空间的成员"

    @router.get("")
    async def my_plugins(workspace_id: IdPath, who: Who) -> dict:
        """我的插件
        管理员上架给我的插件，带我装了没有（默认安装的、没自己卸过的也算装了）。"""
        try:
            return {"plugins": [asdict(item) for item in await service.my_plugins(who.user_id, workspace_id)]}
        except Forbidden as error:
            raise HTTPException(status_code=403, detail=denied) from error

    @router.put("/{key}")
    async def switch(workspace_id: IdPath, key: KeyPath, body: SwitchBody, who: Who) -> dict:
        """装或卸一个预置插件
        只能装卸管理员上架给我的；新开的对话和下一次恢复的对话生效。"""
        try:
            return asdict(await service.switch(who.user_id, workspace_id, key, body.enabled))
        except Forbidden as error:
            raise HTTPException(status_code=403, detail=denied) from error
        except Invalid as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    @router.put("/{key}/pin")
    async def pin(workspace_id: IdPath, key: KeyPath, body: PinBody, who: Who) -> dict:
        """把预置插件固定到我的侧栏，或取消
        只影响自己；管理员给所有人固定的也能取消。"""
        try:
            return asdict(await service.pin(who.user_id, workspace_id, key, body.pinned))
        except Forbidden as error:
            raise HTTPException(status_code=403, detail=denied) from error
        except Invalid as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    return router
