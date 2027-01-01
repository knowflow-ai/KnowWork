"""上传的插件的接口。

空间所有者和管理员（空间插件与管控）：
- GET    /api/workspaces/{ws}/plugins/uploads          空间插件、成员自己装的个人插件、管控开关
- POST   /api/workspaces/{ws}/plugins/uploads          上传一个空间插件（请求体是 .tgz 或 .zip）
- POST   /api/workspaces/{ws}/plugins/uploads/npm      从 npm 添加一个空间插件（填包名和版本）
- PUT    /api/workspaces/{ws}/plugins/uploads/{id}     改档、适用于、给谁用
- POST   /api/workspaces/{ws}/plugins/uploads/{id}/trial  重新试装空间插件
- DELETE /api/workspaces/{ws}/plugins/uploads/{id}     删除
- POST   /api/workspaces/{ws}/plugins/uploads/{id}/adopt  把成员的个人插件转成空间插件
- POST   /api/workspaces/{ws}/plugins/uploads/{id}/reject 退回成员提交的个人插件（要写原因）
- GET    /api/workspaces/{ws}/plugins/uploads/{id}/detail 说明文档（插件详情里看）
- PUT    /api/workspaces/{ws}/plugins/settings         管控开关：允许成员安装个人插件、禁用清单

成员本人（个人插件，和给了我的空间插件的开关）：
- GET    /api/workspaces/{ws}/me/plugins/uploads               给了我的空间插件和我自己装的
- POST   /api/workspaces/{ws}/me/plugins/uploads               上传一个个人插件
- PUT    /api/workspaces/{ws}/me/plugins/uploads/{id}          开或关
- POST   /api/workspaces/{ws}/me/plugins/uploads/{id}/submit   把我装的提交给管理员
- POST   /api/workspaces/{ws}/me/plugins/uploads/{id}/withdraw 撤回还没处理的提交
- GET    /api/workspaces/{ws}/me/plugins/uploads/{id}/detail   说明文档（插件详情里看）
- DELETE /api/workspaces/{ws}/me/plugins/uploads/{id}          删除我自己装的
- GET    /api/workspaces/{ws}/me/plugins/uploads/{id}/archive  下载压缩包（桌面端同步用）
- GET    /api/workspaces/{ws}/me/plugins/device                我的本机对话要装哪些（桌面端同步用）

这两组路由要排在预置插件的路由前面（那边有 /{key}，会吃掉 settings、uploads 这些固定路径）。
"""

from collections.abc import Awaitable, Callable
from dataclasses import asdict
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Path, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field

from ..auth.principal import Principal
from .api import PinBody
from .archive import MAX_ARCHIVE_BYTES
from .service import Forbidden, Invalid
from .uploads import MAX_REJECT_REASON, SCOPE_PERSONAL, SCOPE_WORKSPACE, NotFound, PluginSettings, UploadService

IdPath = Annotated[str, Path(pattern=r"^[A-Za-z0-9_.\-]{1,64}$")]
PluginId = Annotated[str, Path(pattern=r"^pi_[0-9a-f]{32}$")]
Targets = Annotated[str | None, Query(pattern=r"^(cloud|device)(,(cloud|device))?$",
                                      description="适用于：cloud 云端对话、device 本机对话，逗号分隔；不给是两个都选")]
ARCHIVE_TYPES = frozenset({"application/gzip", "application/x-gzip", "application/x-tgz", "application/x-tar",
                           "application/zip", "application/x-zip-compressed", "application/octet-stream"})
Target = Literal["cloud", "device"]


class GrantItem(BaseModel):
    model_config = ConfigDict(extra="forbid")

    subject: str = Field(max_length=128)
    action: Literal["use", "edit", "owner"] = "use"  # 使用 / 编辑（改共享数据）/ 管理（审批）


class UpdateBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    mode: Literal["off", "on", "optional"] | None = None
    pinned: bool | None = None  # 给所有人固定到侧栏；固定了就是默认安装
    targets: list[Target] | None = Field(default=None, max_length=2)
    category: str | None = Field(default=None, max_length=80)  # 市场里的分类，空串是不分类；字数由服务层判
    # 给谁用（带档位）：role:editor 是全体成员；否则是部门、用户组、个人这些授权对象。整体替换
    grants: list[GrantItem] | None = Field(default=None, max_length=200)


class NpmBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str = Field(max_length=128)
    version: str = Field(max_length=64)  # 确切的版本号；latest、范围不收
    targets: list[Target] | None = Field(default=None, max_length=2)


class MyNpmBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str = Field(max_length=128)
    version: str = Field(max_length=64)


class SettingsBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    allow_personal: bool
    blocked: list[Annotated[str, Field(max_length=128)]] = Field(default_factory=list, max_length=200)


class SwitchBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    enabled: bool


class AdoptBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    default_install: bool | None = None  # 替成员装好；不给时新转的不默认安装，已有同名的保持原来的


class RejectBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    # 去掉首尾空白后的长度由服务层判（同技能提交的不通过原因），这里只挡明显超长的请求体
    reason: str = Field(max_length=MAX_REJECT_REASON * 2)


async def _read_archive(request: Request) -> bytes:
    content_type = (request.headers.get("content-type") or "").split(";")[0].strip().lower()
    if content_type not in ARCHIVE_TYPES:
        raise HTTPException(status_code=415, detail="请上传 .tgz 或 .zip 压缩包")
    declared = request.headers.get("content-length")
    if declared is not None and declared.isdigit() and int(declared) > MAX_ARCHIVE_BYTES:
        raise HTTPException(status_code=413, detail="压缩包超过大小上限")
    chunks: list[bytes] = []
    size = 0
    async for chunk in request.stream():
        size += len(chunk)
        if size > MAX_ARCHIVE_BYTES:
            raise HTTPException(status_code=413, detail="压缩包超过大小上限")
        chunks.append(chunk)
    return b"".join(chunks)


async def _call(awaitable, denied: str):
    try:
        return await awaitable
    except Forbidden as error:
        raise HTTPException(status_code=403, detail=denied) from error
    except NotFound as error:
        raise HTTPException(status_code=404, detail="没有这个插件") from error
    except Invalid as error:
        raise HTTPException(status_code=422, detail=str(error)) from error


def _split(targets: str | None) -> list[str] | None:
    return targets.split(",") if targets else None


def build_uploads_router(service: UploadService, current_principal: Callable[..., Awaitable[Principal]]) -> APIRouter:
    router = APIRouter(prefix="/api/workspaces/{workspace_id}/plugins", tags=["plugins"])
    Who = Annotated[Principal, Depends(current_principal)]
    denied = "只有空间所有者和管理员能管理插件"

    @router.get("/uploads")
    async def workspace_uploads(workspace_id: IdPath, who: Who) -> dict:
        """空间上传的插件
        空间插件（带档、适用于、给谁用）、成员自己装的个人插件，和管控开关。cloud_available：开了试装，空间插件能给云端对话用。"""
        shared, personal = await _call(service.workspace_list(who.user_id, workspace_id), denied)
        return {"plugins": [asdict(item) for item in shared], "member_plugins": [asdict(item) for item in personal],
                "settings": asdict(await service.settings(workspace_id)), "cloud_available": service.cloud,
                "npm_available": service.npm}

    @router.post("/uploads", status_code=201)
    async def upload_workspace_plugin(workspace_id: IdPath, request: Request, who: Who,
                                      targets: Targets = None) -> dict:
        """上传空间插件
        请求体是 .tgz 或 .zip（DSH 的插件包，依赖打在包里；.zip 收下时换成 .tgz）。只做静态检查，不执行包里的代码；同名再传是升级。
        传完默认未上架，定了状态成员才看得到。
        不能放进共享宿主的（起进程、写宿主的文件、带别的模块）只适用于本机对话，原因在 cloud_blockers 里。"""
        data = await _read_archive(request)
        return asdict(await _call(service.install(who.user_id, workspace_id, SCOPE_WORKSPACE, data, _split(targets)),
                                  denied))

    @router.post("/uploads/npm", status_code=202)
    async def add_npm_plugin(workspace_id: IdPath, body: NpmBody, who: Who) -> dict:
        """从 npm 添加空间插件
        填包名和确切的版本。后台在隔离环境里取包、补齐依赖（不跑安装脚本），再走和上传一样的检查、试装；空间里已有的是升级，
        取好、通过之前原来那一版照常。要部署开着会话沙箱、能访问 npm 软件源。"""
        return asdict(await _call(service.add_from_npm(who.user_id, workspace_id, body.name.strip(), body.version.strip(),
                                                       body.targets), denied))

    @router.put("/uploads/{plugin_id}")
    async def update_workspace_plugin(workspace_id: IdPath, plugin_id: PluginId, body: UpdateBody, who: Who) -> dict:
        """改空间插件的状态、适用于、给谁用、分类、给不给所有人固定到侧栏
        没给的项不动。给所有人固定的同时设成默认安装；取消默认安装、下架时不再固定。状态：off 未上架、optional 已上架、on 已上架并默认安装。给谁用带档位（使用、编辑、管理），整体替换；里面有全体成员（role:editor）就是全空间，否则只给选中的对象。"""
        grants = None if body.grants is None else {item.subject: item.action for item in body.grants}
        return asdict(await _call(service.update(who.user_id, workspace_id, plugin_id, mode=body.mode,
                                                 targets=body.targets, grants=grants,
                                                 category=body.category, pinned=body.pinned), denied))

    @router.post("/uploads/{plugin_id}/trial", status_code=202)
    async def retry_workspace_plugin_trial(workspace_id: IdPath, plugin_id: PluginId, who: Who,
                                           enable_cloud: bool = False) -> dict:
        """重新试装空间插件
        仅空间管理员可操作。保留已生效的版本。仅本机插件须显式传 enable_cloud=true，试装通过后才可用于云端。"""
        return asdict(await _call(service.retrial(who.user_id, workspace_id, plugin_id, enable_cloud=enable_cloud),
                                  denied))

    @router.delete("/uploads/{plugin_id}", status_code=204)
    async def delete_workspace_plugin(workspace_id: IdPath, plugin_id: PluginId, who: Who) -> Response:
        """删除空间插件"""
        await _call(service.remove(who.user_id, workspace_id, plugin_id), denied)
        return Response(status_code=204)

    @router.post("/uploads/{plugin_id}/adopt", status_code=201)
    async def adopt_member_plugin(workspace_id: IdPath, plugin_id: PluginId, who: Who,
                                  body: AdoptBody | None = None) -> dict:
        """把成员的个人插件转成空间插件
        用同一份压缩包建一个空间插件，转完直接上架、给全体成员，之后可以再改状态和给谁用。空间里已有同名的是升级。
        带 default_install 就当场定要不要替成员装好，升级时也按它改。"""
        return asdict(await _call(service.adopt(
            who.user_id, workspace_id, plugin_id, default_install=body.default_install if body else None), denied))

    @router.post("/uploads/{plugin_id}/reject")
    async def reject_member_plugin(workspace_id: IdPath, plugin_id: PluginId, body: RejectBody, who: Who) -> dict:
        """退回成员提交的个人插件
        只能退回还在等处理的提交，要写原因，提交人在插件页看得到。插件仍留给他自己用，改好了可以再提交。"""
        return asdict(await _call(service.reject(who.user_id, workspace_id, plugin_id, body.reason), denied))

    @router.get("/uploads/{plugin_id}/detail")
    async def workspace_plugin_detail(workspace_id: IdPath, plugin_id: PluginId, who: Who) -> dict:
        """上传插件的说明文档
        插件包里作者写的说明（语言文件指定的 Markdown，没有就是 README），上传时读出来存下的。"""
        return {"detail": await _call(service.detail(who.user_id, workspace_id, plugin_id, as_admin=True), denied)}

    @router.put("/settings")
    async def set_plugin_settings(workspace_id: IdPath, body: SettingsBody, who: Who) -> dict:
        """改插件的管控开关
        允许成员安装个人插件、禁用清单（按包名，成员装了也不生效）。"""
        settings = PluginSettings(allow_personal=body.allow_personal, blocked=tuple(body.blocked))
        return asdict(await _call(service.set_settings(who.user_id, workspace_id, settings), denied))

    return router


def build_my_uploads_router(service: UploadService,
                            current_principal: Callable[..., Awaitable[Principal]], *,
                            builtin_of: Callable[[str, str], Awaitable[tuple[str, ...]]] | None = None) -> APIRouter:
    """builtin_of：(空间, 人) → 生效的预置插件键（plugins.service.effective），桌面端同步时一并取（方案 tech-design-preset-plugins 4.3）。"""
    router = APIRouter(prefix="/api/workspaces/{workspace_id}/me/plugins", tags=["plugins"])
    Who = Annotated[Principal, Depends(current_principal)]
    denied = "你不是这个空间的成员"

    @router.get("/uploads")
    async def my_uploads(workspace_id: IdPath, who: Who) -> dict:
        """我的上传插件
        管理员给了我的空间插件，和我自己装的个人插件（只给本机对话用）；带这个空间允不允许我自己装。
        cloud_available：部署开了试装，管理员给我的空间插件试装通过就能在云端对话里用。"""
        plugins = await _call(service.mine(who.user_id, workspace_id), denied)
        settings = await service.settings(workspace_id)
        return {"plugins": [asdict(item) for item in plugins], "can_install": settings.allow_personal,
                "cloud_available": service.cloud, "npm_available": service.npm}

    @router.post("/uploads", status_code=201)
    async def upload_my_plugin(workspace_id: IdPath, request: Request, who: Who) -> dict:
        """上传个人插件
        请求体是 .tgz 或 .zip。只有我自己在桌面端的本机对话里用，装完默认开着；同名再传是升级。空间管理员可以关掉这个入口。"""
        data = await _read_archive(request)
        return asdict(await _call(service.install(who.user_id, workspace_id, SCOPE_PERSONAL, data), denied))

    @router.post("/uploads/npm", status_code=202)
    async def add_my_npm_plugin(workspace_id: IdPath, body: MyNpmBody, who: Who) -> dict:
        """从 npm 添加个人插件
        填包名和确切的版本。先核对空间开没开放、禁用清单、和空间插件重不重名，再在后台取包、补齐依赖、检查；取好没有看
        「我的上传插件」里这一行的状态。自己装过的是升级，取好之前原来那一版照常。"""
        return asdict(await _call(service.add_from_npm(who.user_id, workspace_id, body.name.strip(), body.version.strip(),
                                                       scope=SCOPE_PERSONAL), denied))

    @router.put("/uploads/{plugin_id}")
    async def switch_my_upload(workspace_id: IdPath, plugin_id: PluginId, body: SwitchBody, who: Who) -> dict:
        """装或卸一个空间插件，开或关一个自己装的
        管理员设了默认安装的也能卸。下一句话起生效。"""
        return asdict(await _call(service.switch(who.user_id, workspace_id, plugin_id, body.enabled), denied))

    @router.put("/uploads/{plugin_id}/pin")
    async def pin_my_upload(workspace_id: IdPath, plugin_id: PluginId, body: PinBody, who: Who) -> dict:
        """把上传的插件固定到我的侧栏，或取消
        只影响自己；管理员给所有人固定的也能取消。"""
        return asdict(await _call(service.pin(who.user_id, workspace_id, plugin_id, body.pinned), denied))

    @router.get("/uploads/{plugin_id}/detail")
    async def my_plugin_detail(workspace_id: IdPath, plugin_id: PluginId, who: Who) -> dict:
        """我的上传插件的说明文档
        只能看插件页里有的（给了我的空间插件、我自己装的）。"""
        return {"detail": await _call(service.detail(who.user_id, workspace_id, plugin_id, as_admin=False), denied)}

    @router.post("/uploads/{plugin_id}/submit")
    async def submit_my_plugin(workspace_id: IdPath, plugin_id: PluginId, who: Who) -> dict:
        """把我装的插件提交给管理员
        管理员看到后可以把它转成空间插件、授权给别人，或者退回并写明原因。"""
        return asdict(await _call(service.submit(who.user_id, workspace_id, plugin_id), denied))

    @router.post("/uploads/{plugin_id}/withdraw")
    async def withdraw_my_plugin(workspace_id: IdPath, plugin_id: PluginId, who: Who) -> dict:
        """撤回我提交的插件
        只能撤回管理员还没处理的提交。"""
        return asdict(await _call(service.withdraw(who.user_id, workspace_id, plugin_id), denied))

    @router.delete("/uploads/{plugin_id}", status_code=204)
    async def delete_my_plugin(workspace_id: IdPath, plugin_id: PluginId, who: Who) -> Response:
        """删除我装的个人插件"""
        await _call(service.remove_own(who.user_id, workspace_id, plugin_id), denied)
        return Response(status_code=204)

    @router.get("/uploads/{plugin_id}/archive")
    async def download_plugin_archive(workspace_id: IdPath, plugin_id: PluginId, who: Who) -> Response:
        """下载插件压缩包
        只有对我生效的插件能下；桌面端同步本机对话的插件时用，响应头带摘要供核对。"""
        installed, digest, data = await _call(service.archive(who.user_id, workspace_id, plugin_id), denied)
        return Response(content=data, media_type="application/gzip",
                        headers={"x-plugin-digest": digest,
                                 "x-plugin-version": installed.version, "cache-control": "private, no-store"})

    @router.get("/device")
    async def my_device_plugins(workspace_id: IdPath, who: Who) -> dict:
        """我的本机对话要装的插件
        桌面端登录后取这份清单：上传插件按摘要下载缺的、卸掉不在清单里的；off 是我自己关掉的个人插件，
        留着不加载；builtin 是在这个空间对我生效的预置插件键，桌面端合并各空间的键，改写本机预设的定义。"""
        plugins, off = await _call(service.device_for(who.user_id, workspace_id), denied)
        builtin = list(await builtin_of(workspace_id, who.user_id, True)) if builtin_of is not None else []
        return {"plugins": [asdict(item) for item in plugins], "off": [asdict(item) for item in off], "builtin": builtin}

    return router
