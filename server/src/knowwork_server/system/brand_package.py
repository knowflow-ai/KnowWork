"""品牌包：把一个客户的品牌存成一个 zip，下次部署直接用。里面只有 brand.json 和 Logo 图片，没有代码。

在「品牌定制」插件里导出、导入；也可以放进部署目录的 brand/，首次启动时自动套用（seed_from）。
导入的内容和页面上填的走同一套校验（brand.py），所以别人给的包最多是名字不合适，带不进脚本。
"""

import io
import json
import logging
import zipfile
import zlib
from pathlib import Path

from sqlalchemy.ext.asyncio import async_sessionmaker

from .brand import DEFAULT_THEME, MAX_LOGO_BYTES, BrandContent, InvalidBrand, logo_type_of, seed_brand

log = logging.getLogger(__name__)

FORMAT = 1
MANIFEST = "brand.json"
MAX_MANIFEST_BYTES = 64 * 1024
MAX_PACKAGE_BYTES = MAX_LOGO_BYTES + 128 * 1024
_SUFFIX = {"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/svg+xml": "svg"}
NOT_A_PACKAGE = "这不是品牌包，请选从「品牌定制」导出的 zip 文件"


def pack(content: BrandContent) -> bytes:
    logo = f"logo.{_SUFFIX[logo_type_of(content.logo)]}" if content.logo is not None else None
    manifest = {"format": FORMAT, "name": content.name, "theme": content.theme, "persona": content.persona, "logo": logo}
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr(MANIFEST, json.dumps(manifest, ensure_ascii=False, indent=2))
        if logo is not None and content.logo is not None:
            archive.writestr(logo, content.logo)
    return buffer.getvalue()


def unpack(data: bytes) -> BrandContent:
    """读出品牌包的内容；内容合不合规则由保存时统一校验。"""
    if len(data) > MAX_PACKAGE_BYTES:
        raise InvalidBrand("品牌包太大，Logo 不能超过 512 KB")
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            manifest = json.loads(_read(archive, MANIFEST, MAX_MANIFEST_BYTES))
            if not isinstance(manifest, dict):
                raise InvalidBrand(NOT_A_PACKAGE)
            if manifest.get("format") != FORMAT:
                raise InvalidBrand("这个品牌包是别的版本导出的，请先升级再导入")
            logo = _text(manifest, "logo")
            return BrandContent(name=_text(manifest, "name"), theme=_text(manifest, "theme") or DEFAULT_THEME,
                                persona=_text(manifest, "persona"),
                                logo=_read(archive, logo, MAX_LOGO_BYTES) if logo else None)
    except (zipfile.BadZipFile, zlib.error, EOFError, OSError, KeyError, ValueError, RuntimeError) as error:
        if isinstance(error, InvalidBrand):
            raise
        raise InvalidBrand(NOT_A_PACKAGE) from error


def _read(archive: zipfile.ZipFile, name: str, limit: int) -> bytes:
    """最多读 limit 字节：不信压缩包里写的大小，解压时多读一个字节就知道超没超。"""
    with archive.open(name) as member:
        data = member.read(limit + 1)
    if len(data) > limit:
        raise InvalidBrand("品牌包里的文件太大，Logo 不能超过 512 KB")
    return data


def _text(manifest: dict, key: str) -> str:
    value = manifest.get(key)
    if value is not None and not isinstance(value, str):
        raise InvalidBrand(NOT_A_PACKAGE)
    return value or ""


async def seed_from(folder: Path | None, sessionmaker: async_sessionmaker) -> None:
    """部署目录里放了品牌包就套用。放错了只记日志、不挡启动：品牌不对还能进页面改，起不来就什么都做不了。"""
    if folder is None:
        return
    try:
        packages = sorted(folder.glob("*.zip"))
        if not packages:
            return
        if len(packages) > 1:
            log.warning("more than one brand package in %s, using %s", folder, packages[0].name)
        with packages[0].open("rb") as file:
            content = unpack(file.read(MAX_PACKAGE_BYTES + 1))
        if await seed_brand(sessionmaker, content):
            log.info("applied the brand package %s", packages[0].name)
    except (OSError, InvalidBrand) as error:
        log.warning("could not apply the brand package in %s: %s", folder, error)
