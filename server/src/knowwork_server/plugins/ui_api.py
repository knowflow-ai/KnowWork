"""插件界面的接口（页面用）：这段对话里有哪些插件界面、取某个界面的源码、界面调插件的操作。

页面把界面放进沙箱代理里的 iframe（由插件界面运行时编译、挂上）（不透明来源，拿不到登录态，方案 §5.2），界面的 tools/call 由页面交到这里：核对对话归他、
插件对他生效、工具在插件清单里，再交共享宿主带这段对话的智能体执行（空间插件按会话装在那里；不进对话记录）。
在用户设备上执行的对话（本机对话），界面的操作由页面经桌面端交本机宿主，不来这里。
网页嵌入的会话（带渠道的调用者）不给插件界面：插件是这个人自己的，嵌入页面上的访客不是他。
"""

from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from ..conversations.api import Actor, ActorDependency
from ..conversations.constants import DEVICE_SOURCE
from ..conversations.models import Conversation
from ..conversations.service import ConversationNotFound, ConversationService
from ..kernel.contract import KernelError, PluginsUnavailable
from .models import TARGET_CLOUD, TARGET_DEVICE
from .ui_service import PluginUis, ToolRefused, UiNotFound


class ToolCall(BaseModel):
    plugin_id: str = Field(alias="pluginId", min_length=1, max_length=64)
    tool: str = Field(min_length=1, max_length=64)
    arguments: dict[str, Any] = Field(default_factory=dict)


def build_plugin_ui_router(uis: PluginUis, conversations: ConversationService,
                           current_actor: ActorDependency) -> APIRouter:
    router = APIRouter(prefix="/api/workspaces/{workspace_id}")
    Who = Annotated[Actor, Depends(current_actor)]

    def personal(who: Actor) -> None:
        if who.channel_id is not None or who.visitor is not None:
            raise HTTPException(status_code=403, detail="网页嵌入的会话里没有插件界面")

    async def conversation_of(conversation_id: str, who: Actor) -> Conversation:
        try:
            return await conversations.get(conversation_id=conversation_id, workspace_id=who.workspace_id,
                                           user_id=who.user_id)
        except ConversationNotFound as error:
            raise HTTPException(status_code=404, detail="对话不存在") from error

    @router.get("/conversations/{conversation_id}/plugin-uis")
    async def list_plugin_uis(conversation_id: str, who: Who) -> dict[str, Any]:
        """这段对话里能用的插件

        云端对话列试装通过、进共享宿主的空间插件；在你电脑上执行的列本机对话用的插件（操作由桌面端交本机宿主）。
        有界面的带上界面，没界面的 ui 是空的（输入框 @ 插件时列出来，这一问优先用它的工具）。"""
        personal(who)
        conversation = await conversation_of(conversation_id, who)
        on_device = conversation.source == DEVICE_SOURCE
        plugins = await uis.listing(who.workspace_id, who.user_id, TARGET_DEVICE if on_device else TARGET_CLOUD)
        return {"onDevice": on_device,
                "plugins": [{"id": item.id, "name": item.name, "title": item.title, "version": item.version,
                             "digest": item.digest, "tools": list(item.tools), "ui": list(item.ui)} for item in plugins]}

    @router.get("/plugin-uis/{plugin_id}/{ui_id}")
    async def plugin_ui_app(plugin_id: str, ui_id: str, who: Who) -> dict[str, Any]:
        """取插件界面的源码

        app 是 ui/ 下那个 .jsx 文件的内容，path 是它在包里的路径；files 是 ui/ 下其他界面用得上的文件（库、样式、数据，
        路径 → 内容），入口按相对路径 import。页面放进沙箱 iframe，由插件界面运行时编译、挂上。"""
        personal(who)
        try:
            bundle = await uis.app(who.workspace_id, who.user_id, plugin_id, ui_id)
        except UiNotFound as error:
            raise HTTPException(status_code=404, detail="没有这个插件界面，或插件没有对你启用") from error
        return {"app": bundle.app, "path": bundle.path, "files": bundle.files}

    @router.post("/conversations/{conversation_id}/plugin-tools")
    async def call_plugin_tool(conversation_id: str, body: ToolCall, who: Who) -> dict[str, Any]:
        """插件界面调插件的操作

        返回 MCP 的 CallToolResult：content（文字块）、isError，成功时可能带 structuredContent。"""
        personal(who)
        conversation = await conversation_of(conversation_id, who)
        if conversation.source == DEVICE_SOURCE:
            raise HTTPException(status_code=409, detail="这段对话在你的电脑上执行，插件的操作由桌面端处理")
        try:
            plugin = await uis.tool_owner(who.workspace_id, who.user_id, body.plugin_id, body.tool, TARGET_CLOUD)
            result = await conversations.call_plugin_tool(conversation, plugin, body.tool, body.arguments)
        except ToolRefused as error:
            raise HTTPException(status_code=403, detail=str(error)) from error
        except PluginsUnavailable as error:
            raise HTTPException(status_code=409, detail=str(error)) from error
        except KernelError as error:
            raise HTTPException(status_code=502, detail="插件现在不可用，稍后再试") from error
        return {"content": list(result.content), "isError": result.is_error,
                **({"structuredContent": result.structured_content} if result.structured_content is not None else {})}

    return router
