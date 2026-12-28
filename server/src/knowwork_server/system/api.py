"""系统设置接口。

- GET    /api/brand               → 生效的品牌（名称、Logo 地址、主题色），不用登录（登录页也要显示）
- GET    /api/brand/logo          → 自定义 Logo 图片，没有时 404（前端用默认 Logo）
- GET    /api/system/check        → 当前用户是不是系统管理员（决定要不要显示系统级的入口）
- GET    /api/system/info         → 系统信息
- GET    /api/system/brand        → 「品牌定制」插件里填的内容（含写给模型看的智能体介绍，不随公开的品牌接口给出去）
- PUT    /api/system/brand        → 改名称、主题色、智能体介绍（空的恢复默认）
- PUT    /api/system/brand/logo   → 上传 Logo
- DELETE /api/system/brand/logo   → 恢复默认 Logo
- GET    /api/system/brand/package → 导出品牌包
- POST   /api/system/brand/package → 导入品牌包，整份换掉

修改只能在网页上做：API Key 一律拒绝，系统级配置不该交给脚本。插件的启用、停用走插件接口（plugins/api.py）。
"""

from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Response, UploadFile
from pydantic import BaseModel, Field

from ..auth.principal import Principal
from .brand import MAX_LOGO_BYTES, Brand, BrandConfig, BrandService, Forbidden, InvalidBrand
from .brand_package import MAX_PACKAGE_BYTES, pack, unpack
from .info import SystemInfoService

NOT_ADMIN = "只有系统管理员能修改系统设置"
NO_API_KEY = "系统设置只能在网页上修改"
LOGO_PATH = "/api/brand/logo"
# 自定义 Logo 可能是 SVG：沙箱化，直接打开也不会执行脚本、加载外部资源
LOGO_HEADERS = {
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    "X-Content-Type-Options": "nosniff",
    # 地址里带版本号，换了 Logo 就是新地址，可以放心缓存
    "Cache-Control": "public, max-age=86400",
}


class BrandBody(BaseModel):
    name: str | None = Field(default=None, max_length=200)
    theme: str = Field(max_length=16)
    persona: str | None = Field(default=None, max_length=10_000)


def _logo_url(version: str | None) -> str | None:
    return f"{LOGO_PATH}?v={version}" if version else None


def _brand_json(brand: Brand) -> dict:
    return {"name": brand.name, "logo_url": _logo_url(brand.logo_version), "theme": brand.theme}


def _config_json(config: BrandConfig) -> dict:
    return {"enabled": config.enabled, "name": config.name, "logo_url": _logo_url(config.logo_version),
            "theme": config.theme, "persona": config.persona, "default_persona": config.default_persona}


def build_router(brand: BrandService, info: SystemInfoService, principal) -> APIRouter:
    router = APIRouter(tags=["system"])
    Who = Annotated[Principal, Depends(principal)]

    async def admin(who: Who) -> str:
        if who.is_api_key:
            raise HTTPException(status_code=403, detail=NO_API_KEY)
        if not await brand.is_admin(who.user_id):
            raise HTTPException(status_code=403, detail=NOT_ADMIN)
        return who.user_id

    Admin = Annotated[str, Depends(admin)]

    async def run(call) -> dict:
        try:
            return _config_json(await call)
        except Forbidden as error:
            raise HTTPException(status_code=403, detail=NOT_ADMIN) from error
        except InvalidBrand as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    @router.get("/api/brand")
    async def get_brand() -> dict:
        """品牌名称与 Logo（不用登录）"""
        return _brand_json(await brand.brand())

    @router.get(LOGO_PATH)
    async def get_logo() -> Response:
        """下载 Logo 图片"""
        found = await brand.logo()
        if found is None:
            raise HTTPException(status_code=404, detail="没有自定义 Logo")
        data, media_type = found
        return Response(content=data, media_type=media_type, headers=LOGO_HEADERS)

    @router.get("/api/system/check")
    async def check(who: Who) -> dict:
        """当前用户是不是系统管理员"""
        return {"allowed": not who.is_api_key and await brand.is_admin(who.user_id)}

    @router.get("/api/system/info")
    async def get_info(_: Admin) -> dict:
        """系统信息（版本等）"""
        found = await info.info()
        return {"knowwork": found.knowwork, "dsh": found.dsh, "database": found.database, "license": found.license,
                "extensions": [{"name": e.name, "enabled": e.enabled, "reason": e.reason} for e in found.extensions]}

    @router.get("/api/system/brand")
    async def get_config(_: Admin) -> dict:
        """品牌定制的内容"""
        return _config_json(await brand.config())

    @router.put("/api/system/brand")
    async def update(body: BrandBody, actor: Admin) -> dict:
        """修改品牌名称、主题色与智能体介绍"""
        return await run(brand.update(actor, name=body.name, theme=body.theme, persona=body.persona))

    @router.put("/api/system/brand/logo")
    async def upload_logo(file: UploadFile, actor: Admin) -> dict:
        """上传 Logo"""
        # 多读 1 字节就能判断是否超限，不把大文件整个读进内存
        data = await file.read(MAX_LOGO_BYTES + 1)
        return await run(brand.set_logo(actor, data))

    @router.delete("/api/system/brand/logo")
    async def reset_logo(actor: Admin) -> dict:
        """恢复默认 Logo"""
        return await run(brand.clear_logo(actor))

    @router.get("/api/system/brand/package")
    async def export_package(_: Admin) -> Response:
        """导出品牌包"""
        return Response(content=pack(await brand.content()), media_type="application/zip",
                        headers={"Content-Disposition": 'attachment; filename="brand.zip"'})

    @router.post("/api/system/brand/package")
    async def import_package(file: UploadFile, actor: Admin) -> dict:
        """导入品牌包
        整份换成包里的内容并启用；包里没有的项恢复默认。"""
        try:
            content = unpack(await file.read(MAX_PACKAGE_BYTES + 1))
        except InvalidBrand as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        return await run(brand.replace(actor, content))

    return router
