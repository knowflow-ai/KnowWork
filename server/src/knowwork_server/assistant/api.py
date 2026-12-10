"""个人助理的接口（service.py）：员工在个人设置里接到飞书、看状态、检查配置、停用、移除；管理员在渠道页开关这项功能、
看全空间谁接了、停掉或移除某一个。扫码要等人，开始扫码后页面轮询进度（二维码链接、验证码、结果）。
填已有应用的凭据接的，建好后给一个绑定码，员工在飞书里私聊机器人发这个码认领，页面轮询列表等它变成已绑定。"""

from collections.abc import Awaitable, Callable
from dataclasses import asdict
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Path, Response
from pydantic import BaseModel, ConfigDict, Field

from ..auth.principal import Principal
from .service import AssistantService, Conflict, Disabled, Forbidden, NotFound, Unavailable

IdPath = Annotated[str, Path(pattern=r"^[A-Za-z0-9_.\-]{1,64}$")]
BotId = Annotated[str, Path(pattern=r"^[A-Za-z0-9_\-]{1,128}$")]
ProvisionId = Annotated[str, Path(pattern=r"^[A-Za-z0-9\-]{1,64}$")]


class StartBody(BaseModel):
    label: str = Field(min_length=1, max_length=64)


class ConnectBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    label: str = Field(min_length=1, max_length=64)
    app_id: str = Field(min_length=1, max_length=128)
    app_secret: str = Field(min_length=1, max_length=512)


class EnabledBody(BaseModel):
    enabled: bool


CONFLICTS = {
    "bot_conflict": "这个飞书应用已经接成个人助理了，换一个应用，或先移除原来那个",
    "bot_bound": "这个个人助理已经绑定好主人了",
}


async def _call(awaitable, denied: str):
    try:
        return await awaitable
    except Forbidden as error:
        raise HTTPException(status_code=403, detail=denied) from error
    except NotFound as error:
        raise HTTPException(status_code=404, detail="没有这个个人助理，或这次扫码已经过期") from error
    except Disabled as error:
        raise HTTPException(status_code=409, detail="这个空间还没开放个人助理，请联系空间管理员") from error
    except Conflict as error:
        raise HTTPException(status_code=409, detail=CONFLICTS.get(error.code, "和已有的个人助理冲突了")) from error
    except Unavailable as error:
        raise HTTPException(status_code=503, detail="个人助理暂时用不了，请稍后再试") from error
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error


def build_my_assistant_router(service: AssistantService,
                              current_principal: Callable[..., Awaitable[Principal]]) -> APIRouter:
    router = APIRouter(prefix="/api/workspaces/{workspace_id}/me/assistant", tags=["assistant"])
    Who = Annotated[Principal, Depends(current_principal)]
    denied = "你不是这个空间的成员"

    @router.get("")
    async def my_assistant(workspace_id: IdPath, who: Who) -> dict:
        """我的个人助理
        enabled：这个空间开没开放个人助理（关着时不能新接，已经接了的照旧）；bots：我接的机器人和它们的运行状态。"""
        enabled, bots = await _call(service.mine(who.user_id, workspace_id), denied)
        return {"enabled": enabled, "bots": [asdict(bot) for bot in bots]}

    @router.post("/provisions", status_code=201)
    async def start_provision(workspace_id: IdPath, body: StartBody, who: Who) -> dict:
        """接到飞书：开始扫码
        建出一个飞书应用当我的个人助理，只有扫码的人能和它对话。返回这次扫码的进度，页面接着轮询。"""
        return asdict(await _call(service.start(who.user_id, workspace_id, body.label), denied))

    @router.get("/provisions/{provision_id}")
    async def provision(workspace_id: IdPath, provision_id: ProvisionId, who: Who) -> dict:
        """扫码进度
        waiting 等扫码（带飞书创建页的链接和验证码），done 建好了（带机器人编号），failed、cancelled 带原因。"""
        return asdict(await _call(service.provision(who.user_id, workspace_id, provision_id), denied))

    @router.delete("/provisions/{provision_id}", status_code=204)
    async def cancel_provision(workspace_id: IdPath, provision_id: ProvisionId, who: Who) -> Response:
        """放弃这次扫码"""
        await _call(service.cancel(who.user_id, workspace_id, provision_id), denied)
        return Response(status_code=204)

    @router.post("/bots", status_code=201)
    async def connect_existing_app(workspace_id: IdPath, body: ConnectBody, who: Who) -> dict:
        """接到飞书：填已有应用的凭据
        用一个已经建好的飞书应用（App ID、App Secret）当我的个人助理。建好后先待绑定、谁的消息都不理，
        返回的 binding 是绑定码：在飞书里私聊这个机器人发这 6 位数字，它就只听我的。"""
        bot, binding = await _call(service.connect(who.user_id, workspace_id, body.label, body.app_id, body.app_secret),
                                   denied)
        return {"bot": asdict(bot), "binding": asdict(binding)}

    @router.post("/bots/{bot_id}/binding", status_code=201)
    async def issue_binding(workspace_id: IdPath, bot_id: BotId, who: Who) -> dict:
        """重新生成绑定码
        待绑定的个人助理换一个新绑定码（旧的作废）。码 10 分钟有效、错 5 次作废，宿主重启后也要重新生成。"""
        return asdict(await _call(service.issue_binding(who.user_id, workspace_id, bot_id), denied))

    @router.get("/bots/{bot_id}/check")
    async def check_my_bot(workspace_id: IdPath, bot_id: BotId, who: Who) -> dict:
        """检查我的个人助理的配置
        照官方飞书连接器查：凭据、有没有发布版本、是不是在等审核、权限、事件，每一条带去处理的链接。"""
        return asdict(await _call(service.check(who.user_id, workspace_id, bot_id), denied))

    @router.patch("/bots/{bot_id}")
    async def set_my_bot(workspace_id: IdPath, bot_id: BotId, body: EnabledBody, who: Who) -> dict:
        """启用或停用我的个人助理"""
        return asdict(await _call(service.set_bot_enabled(who.user_id, workspace_id, bot_id, body.enabled), denied))

    @router.delete("/bots/{bot_id}", status_code=204)
    async def remove_my_bot(workspace_id: IdPath, bot_id: BotId, who: Who) -> Response:
        """移除我的个人助理
        只删这边的记录和密钥，飞书上的应用保留（同官方）；网页上那段「个人助理（飞书）」对话留着。"""
        await _call(service.remove(who.user_id, workspace_id, bot_id), denied)
        return Response(status_code=204)

    return router


def build_assistant_admin_router(service: AssistantService,
                                 current_principal: Callable[..., Awaitable[Principal]]) -> APIRouter:
    router = APIRouter(prefix="/api/workspaces/{workspace_id}/assistant", tags=["assistant"])
    Who = Annotated[Principal, Depends(current_principal)]
    denied = "只有空间所有者和管理员能管理个人助理"

    @router.get("")
    async def workspace_assistants(workspace_id: IdPath, who: Who) -> dict:
        """空间里的个人助理
        enabled：允不允许员工把个人助理接进 IM；bots：全空间谁接了（user_id）、接的是哪个飞书应用、运行状态。"""
        enabled, bots = await _call(service.workspace(who.user_id, workspace_id), denied)
        return {"enabled": enabled, "bots": [asdict(bot) for bot in bots]}

    @router.put("/settings")
    async def set_assistant_settings(workspace_id: IdPath, body: EnabledBody, who: Who) -> dict:
        """开关个人助理
        关掉以后员工不能新接，已经接了的照旧跑，要停的在列表里逐个停。"""
        return {"enabled": await _call(service.set_enabled(who.user_id, workspace_id, body.enabled), denied)}

    @router.get("/bots/{bot_id}/check")
    async def check_bot(workspace_id: IdPath, bot_id: BotId, who: Who) -> dict:
        """检查某个个人助理的配置"""
        return asdict(await _call(service.check(who.user_id, workspace_id, bot_id, as_admin=True), denied))

    @router.patch("/bots/{bot_id}")
    async def set_bot(workspace_id: IdPath, bot_id: BotId, body: EnabledBody, who: Who) -> dict:
        """启用或停用某个个人助理"""
        return asdict(await _call(service.set_bot_enabled(who.user_id, workspace_id, bot_id, body.enabled,
                                                          as_admin=True), denied))

    @router.delete("/bots/{bot_id}", status_code=204)
    async def remove_bot(workspace_id: IdPath, bot_id: BotId, who: Who) -> Response:
        """移除某个个人助理"""
        await _call(service.remove(who.user_id, workspace_id, bot_id, as_admin=True), denied)
        return Response(status_code=204)

    return router
