"""插件页面的接口（页面用）：有哪些、取代码、调后端；一段对话里能用哪些插件。

页面直接在我们的前端里运行（官方客户端写法），以使用者本人的身份操作，所以只给管理员上架的空间插件，和他自己装在电脑上的；网页嵌入的
会话不给：访客不是这个空间的人。
"""

from dataclasses import asdict
from typing import Annotated, Any, Protocol

from fastapi import APIRouter, Depends, HTTPException, Path, Response
from pydantic import BaseModel, ConfigDict, Field

from ..audit.context import annotate
from ..conversations.api import Actor, ActorDependency
from ..conversations.constants import DEVICE_SOURCE
from ..conversations.models import Conversation
from ..conversations.service import ConversationNotFound
from ..kernel.contract import KernelError, PluginsUnavailable
from .page_service import PageNotFound, PluginPages

GONE = "这个插件没有对你启用"


class Conversations(Protocol):
    async def get(self, *, conversation_id: str, workspace_id: str, user_id: str) -> Conversation: ...


class RemoteCall(BaseModel):
    model_config = ConfigDict(extra="forbid")

    method: str = Field(pattern=r"^[A-Za-z][A-Za-z0-9_]{0,63}$")
    args: list[Any] = Field(default_factory=list, max_length=20)


def build_plugin_pages_router(pages: PluginPages, conversations: Conversations,
                              current_actor: ActorDependency) -> APIRouter:
    router = APIRouter(prefix="/api/workspaces/{workspace_id}")
    Who = Annotated[Actor, Depends(current_actor)]

    def personal(who: Actor) -> None:
        if who.channel_id is not None or who.visitor is not None:
            raise HTTPException(status_code=403, detail="网页嵌入的会话里没有插件页面")

    @router.get("/conversations/{conversation_id}/plugins")
    async def conversation_plugins(conversation_id: str, who: Who) -> dict[str, Any]:
        """这段对话里能用的插件

        上传的插件，有没有页面都列：编号、包名、标题、工具名（输入框 @ 它时，这一问优先用它的工具）。云端对话列共享宿主里装着的，
        在你电脑上执行的列本机装着的。"""
        personal(who)
        try:
            conversation = await conversations.get(conversation_id=conversation_id, workspace_id=who.workspace_id,
                                                   user_id=who.user_id)
        except ConversationNotFound as error:
            raise HTTPException(status_code=404, detail="对话不存在") from error
        plugins = await pages.usable(who.workspace_id, who.user_id, device=conversation.source == DEVICE_SOURCE)
        return {"plugins": [asdict(item) for item in plugins]}

    @router.get("/plugin-pages")
    async def list_plugin_pages(who: Who, device: bool = False, shelf: bool = False) -> dict[str, Any]:
        """我用得上的插件页面

        空间插件里带页面的：包名、摘要（代码按它取）、后端的服务名、要平台另外给的共享模块。桌面端给 device=true，加上只在这台
        电脑上跑的（on_device）：它们的后端在本机，不经下面的调用接口。shelf=true 是空间里上架的全部，自己没装的也在，排左栏菜单时用，
        只有空间管理员列得到。"""
        personal(who)
        found = (await pages.shelf(who.workspace_id, who.user_id) if shelf
                 else await pages.listing(who.workspace_id, who.user_id, device=device))
        return {"plugins": [asdict(item) for item in found]}

    @router.get("/plugin-pages/{digest}/client.js")
    async def plugin_page_code(digest: Annotated[str, Path(pattern=r"^[0-9a-f]{64}$")], who: Who) -> Response:
        """取插件页面的代码"""
        personal(who)
        try:
            code = await pages.code(who.workspace_id, who.user_id, digest)
        except PageNotFound as error:
            raise HTTPException(status_code=404, detail=GONE) from error
        return Response(code, media_type="text/javascript; charset=utf-8",
                        headers={"cache-control": "private, max-age=31536000, immutable", "x-content-type-options": "nosniff"})

    @router.post("/plugin-pages/{plugin_id}/call")
    async def call_plugin_backend(plugin_id: Annotated[str, Path(pattern=r"^pi_[0-9a-f]{32}$")], body: RemoteCall,
                                  who: Who) -> dict[str, Any]:
        """插件页面调自己的后端

        返回 value；方法自己报的错在 error 里（给页面显示）。"""
        personal(who)
        annotate(method=body.method)
        try:
            result = await pages.call(who.workspace_id, who.user_id, plugin_id, body.method, body.args)
        except PageNotFound as error:
            raise HTTPException(status_code=404, detail=GONE) from error
        except PluginsUnavailable as error:
            raise HTTPException(status_code=409, detail=str(error)) from error
        except KernelError as error:
            raise HTTPException(status_code=502, detail="插件现在不可用，稍后再试") from error
        return {"error": result.error} if result.error is not None else {"value": result.value}

    return router
