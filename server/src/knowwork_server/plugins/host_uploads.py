"""宿主替用户装个人插件：宿主里的插件（例如扩展的创造模式）在这段对话里替用户做出或改好一个插件包，
带着这段对话的工具令牌交过来，按令牌里的人和空间当作他自己上传的个人插件装上（同名的就是升级）。

服务端宿主走内部端口；登记了原生应用时另挂一份公开入口给本机宿主（桌面端本机对话的工具令牌由扩展经令牌交换签），同一套接口。
能不能装按目标分：个人插件只给本机对话用（只有一个共享宿主，网页端没有个人插件），装给本机要空间允许给本机对话装；
问云端的一律答不能装。

和用户在插件页上传是同一条管道（plugins/uploads.py）：包的形态与路径安全、官方包声明、静态能力扫描、界面清单、
空间是否允许成员装个人插件、禁用清单、试装，一样不少；宿主只是替他把包递过来，不多给任何权限。试装在后台跑，宿主拿编号来问
结果。改已有插件时宿主先列出他的个人插件、取回其中一个的压缩包。只认令牌里的这个人：别人的插件、空间插件一律当作没有。
"""

from collections.abc import Callable
from dataclasses import asdict
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Header, HTTPException, Path, Query, Request, Response

from ..audit.context import annotate
from ..tools.tokens import ToolTokenClaims
from .models import TARGET_CLOUD, TARGET_DEVICE
from .uploads import SCOPE_PERSONAL, NotFound, PluginSettings, UploadService
from .uploads_api import Target, _call, _read_archive, _split

PREFIX = "/internal/extensions/plugin-uploads"
PUBLIC_PREFIX = "/api/extensions/plugin-uploads"
PluginId = Annotated[str, Path(pattern=r"^pi_[0-9a-f]{32}$")]
# 列给智能体看的字段（找要改的插件用）：说明文档、组件清单这类大字段不给
LISTED = ("id", "name", "title", "version", "description", "status", "reason", "enabled", "ui", "update", "targets")


def install_blocker(settings: PluginSettings, target: str) -> str:
    """这个人现在不能给 target 装个人插件的原因；能装为空。创造模式开工前先看，免得做完才发现装不上。"""
    if not settings.allow_personal:
        return "这个空间没有开放成员安装个人插件，请联系空间管理员"
    if target != TARGET_DEVICE:
        return "个人插件只给桌面端的本机对话用，网页端做不了插件；请在桌面端的本机对话里做"
    return "" if settings.allow_personal_device else "这个空间没有开放给本机对话安装个人插件，请联系空间管理员"


def build_host_uploads_router(service: UploadService, verify: Callable[[str], ToolTokenClaims], *,
                              path_prefix: str = PREFIX) -> APIRouter:
    router = APIRouter(prefix=path_prefix, tags=["插件"])

    def owner(authorization: Annotated[str, Header()] = "") -> ToolTokenClaims:
        scheme, _, token = authorization.partition(" ")
        if scheme.lower() != "bearer" or not token:
            raise HTTPException(status_code=401, detail="令牌无效")
        try:
            claims = verify(token)
        except Exception as error:
            raise HTTPException(status_code=401, detail="令牌无效") from error
        # 公开入口的审计（内部端口没有审计，这里什么都不做）：路径上没有空间，操作者和空间取令牌里的
        annotate(actor_id=claims.user_id, workspace_id=claims.workspace_id)
        return claims

    Who = Annotated[ToolTokenClaims, Depends(owner)]

    async def mine(who: ToolTokenClaims, plugin_id: str) -> dict[str, Any]:
        found = next((item for item in await service.mine(who.user_id, who.workspace_id) if item.id == plugin_id), None)
        if found is None or found.scope != SCOPE_PERSONAL:
            raise HTTPException(status_code=404, detail="没有这个插件")
        return asdict(found)

    @router.get("")
    async def listing(who: Who, target: Target = TARGET_CLOUD) -> dict:
        """这个人自己装的个人插件，和他现在能不能给 target（云端对话、本机对话）装个人插件"""
        items = [item for item in await service.mine(who.user_id, who.workspace_id) if item.scope == SCOPE_PERSONAL]
        reason = install_blocker(await service.settings(who.workspace_id), target)
        return {"items": [{key: asdict(item)[key] for key in LISTED} for item in items],
                "can_install": not reason, "reason": reason}

    @router.post("/install", status_code=201)
    async def install(request: Request, who: Who, targets: Annotated[str | None, Query(max_length=40)] = None) -> dict:
        """替这段对话的用户装一个个人插件（同他自己上传）
        个人插件只给本机对话用；同名再装是升级。"""
        data = await _read_archive(request)
        installed = await _call(service.install(who.user_id, who.workspace_id, SCOPE_PERSONAL, data, _split(targets),
                                                keep_targets=True),
                                "这个空间没有开放成员安装个人插件")
        annotate(resource_id=installed.id, conversation=who.session_id)
        return asdict(installed)

    @router.get("/{plugin_id}")
    async def status(plugin_id: PluginId, who: Who) -> dict:
        """这个人的一个个人插件现在怎样（试装中、可用、没通过；开着没有）"""
        return await mine(who, plugin_id)

    @router.get("/{plugin_id}/archive")
    async def archive(plugin_id: PluginId, who: Who) -> Response:
        """取回这个人自己的一个个人插件的压缩包（创造模式改已有插件）"""
        try:
            _plugin, data = await service.own_archive(who.user_id, who.workspace_id, plugin_id)
        except NotFound as error:
            raise HTTPException(status_code=404, detail="没有这个插件") from error
        return Response(content=data, media_type="application/gzip")

    return router
