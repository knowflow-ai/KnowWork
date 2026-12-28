"""品牌：名称、Logo、主题色、智能体介绍。整套部署一份，只有系统管理员（初始化时建的那个账号）能改。

界面上是一个系统级的预置插件「品牌定制」（plugins/catalog.py 的 SYSTEM_CATALOG）：停用后一律按默认品牌来，填过的留着。

Logo 只收常见图片：PNG、JPEG、WebP、SVG，按文件头核对类型，不信上传时声明的类型。
SVG 能带脚本，除了这里拒掉脚本、事件属性、外部实体，下载接口还加了 CSP sandbox，直接打开也执行不了。
"""

import re
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, datetime

from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import async_sessionmaker

from .models import SINGLETON_ID, SystemBrand

DEFAULT_NAME = "KnowWork"
MAX_NAME_LENGTH = 40
MAX_LOGO_BYTES = 512 * 1024
MAX_PERSONA_LENGTH = 2000
# 主题色：默认黑白之外的几种，界面上侧栏、气泡、主按钮等几处跟着换（前端 styles/theme.css）。
# 只给预设，不开放自定义色值：预设的几种都核对过白字的对比度
DEFAULT_THEME = "default"
THEMES = ("blue", "green", "orange")

# SVG 里不许出现的东西：脚本、事件属性、外链脚本、内嵌 HTML、DOCTYPE 与实体（防实体膨胀）
_SVG_FORBIDDEN = re.compile(
    rb"<\s*script|<\s*foreignobject|<!doctype|<!entity|\son[a-z]+\s*=|javascript:|data:text/html",
    re.IGNORECASE,
)
_SVG_ROOT = re.compile(rb"^\s*(<\?xml[^>]*\?>\s*)?(<!--.*?-->\s*)*<svg[\s>]", re.IGNORECASE | re.DOTALL)


class Forbidden(Exception):
    """不是系统管理员。"""


class InvalidBrand(ValueError):
    """名称或 Logo 不合要求，消息直接给用户看。"""


def default_persona(name: str) -> str:
    """管理员没写智能体介绍时用的：跟着平台名称走，改了名称智能体也跟着改口。"""
    return f"你是「{name}」，企业智能助手，帮助员工查资料、处理文档与表格、完成工作任务。"


@dataclass(frozen=True)
class Brand:
    """此刻生效的品牌，谁都能看（登录页也要显示）。"""

    name: str
    # Logo 的版本号（修改时间戳），为空表示用默认 Logo；前端拼进地址，换了 Logo 浏览器就不用旧缓存
    logo_version: str | None
    theme: str = DEFAULT_THEME


@dataclass(frozen=True)
class BrandContent:
    """管理员填的内容，空的都是没填；品牌包里装的也是它。"""

    name: str = ""
    theme: str = DEFAULT_THEME
    persona: str = ""
    logo: bytes | None = None


@dataclass(frozen=True)
class BrandConfig:
    """配置页要的：填了什么、开没开。停用时填过的照样在。"""

    enabled: bool
    name: str
    theme: str
    persona: str
    logo_version: str | None

    @property
    def default_persona(self) -> str:
        return default_persona(self.name or DEFAULT_NAME)


IsSystemAdmin = Callable[[str], Awaitable[bool]]


def _utcnow() -> datetime:
    return datetime.now(UTC)


def logo_type_of(data: bytes) -> str:
    """按文件头认出图片类型；不是支持的类型就报错。"""
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    head = data[:4096]
    if _SVG_ROOT.match(head):
        if _SVG_FORBIDDEN.search(data):
            raise InvalidBrand("SVG 里不能带脚本、事件或外部内容，请导出成普通 SVG 或 PNG")
        return "image/svg+xml"
    raise InvalidBrand("Logo 只支持 PNG、JPEG、WebP 或 SVG")


def clean_logo(data: bytes) -> tuple[bytes, str]:
    if not data:
        raise InvalidBrand("没有收到图片")
    if len(data) > MAX_LOGO_BYTES:
        raise InvalidBrand("Logo 不能超过 512 KB")
    return data, logo_type_of(data)


def clean_name(name: str | None) -> str | None:
    """名称去掉首尾空白；空表示恢复默认。"""
    value = (name or "").strip()
    if not value:
        return None
    if len(value) > MAX_NAME_LENGTH:
        raise InvalidBrand(f"名称不能超过 {MAX_NAME_LENGTH} 个字")
    if any(ch in "<>" or not ch.isprintable() for ch in value):
        raise InvalidBrand("名称里不能有尖括号、换行这类特殊字符")
    return value


def clean_theme(theme: str | None) -> str | None:
    """主题色：default 或空表示恢复默认黑白（存成空），其余只认预设的几种。"""
    value = (theme or "").strip()
    if value in ("", DEFAULT_THEME):
        return None
    if value not in THEMES:
        raise InvalidBrand("不认识这种主题色")
    return value


def clean_persona(text: str | None) -> str | None:
    """智能体介绍：可以写多行；空表示恢复默认。"""
    value = (text or "").strip()
    if len(value) > MAX_PERSONA_LENGTH:
        raise InvalidBrand(f"智能体介绍不能超过 {MAX_PERSONA_LENGTH} 个字")
    if "\0" in value:  # 数据库存不了空字符
        raise InvalidBrand("智能体介绍里有不能识别的字符")
    return value or None


def _text_values(name: str | None, theme: str | None, persona: str | None) -> dict[str, object]:
    return {"name": clean_name(name), "theme": clean_theme(theme), "agent_persona": clean_persona(persona)}


def _logo_values(logo: bytes | None) -> dict[str, object]:
    data, kind = clean_logo(logo) if logo is not None else (None, None)
    return {"logo": data, "logo_type": kind}


class BrandService:
    """也是「品牌定制」插件的开关（plugins/service.py 的 SystemSwitch：is_admin、enabled、set_enabled）。"""

    def __init__(self, sessionmaker: async_sessionmaker, is_system_admin: IsSystemAdmin,
                 clock: Callable[[], datetime] = _utcnow) -> None:
        self._sessionmaker = sessionmaker
        self._is_system_admin = is_system_admin
        self._clock = clock

    async def is_admin(self, actor: str) -> bool:
        return await self._is_system_admin(actor)

    # ---- 生效的品牌 ----

    async def brand(self) -> Brand:
        return _brand_of(await _row(self._sessionmaker))

    async def logo(self) -> tuple[bytes, str] | None:
        """上传过的 Logo；停用时也给（配置页要显示，公开的品牌接口不会指过来）。"""
        row = await _row(self._sessionmaker)
        if row is None or row.logo is None or row.logo_type is None:
            return None
        return row.logo, row.logo_type

    async def enabled(self) -> bool:
        row = await _row(self._sessionmaker)
        return row is None or row.enabled

    # ---- 配置，只有系统管理员 ----

    async def config(self) -> BrandConfig:
        return _config_of(await _row(self._sessionmaker))

    async def content(self) -> BrandContent:
        """导出品牌包要的全部内容。"""
        row = await _row(self._sessionmaker)
        config = _config_of(row)
        return BrandContent(name=config.name, theme=config.theme, persona=config.persona,
                            logo=row.logo if row is not None else None)

    async def set_enabled(self, actor: str, enabled: bool) -> None:
        await self._save(actor, {"enabled": enabled})

    async def update(self, actor: str, *, name: str | None, theme: str | None, persona: str | None) -> BrandConfig:
        """名称、主题色、智能体介绍一起换；空的恢复默认。"""
        return await self._save(actor, _text_values(name, theme, persona))

    async def set_logo(self, actor: str, data: bytes) -> BrandConfig:
        return await self._save(actor, _logo_values(data))

    async def clear_logo(self, actor: str) -> BrandConfig:
        return await self._save(actor, _logo_values(None))

    async def replace(self, actor: str, content: BrandContent) -> BrandConfig:
        """整份换成品牌包里的，并启用；包里没有的恢复默认。"""
        return await self._save(actor, _content_values(content))

    async def _save(self, actor: str, values: dict[str, object]) -> BrandConfig:
        if not await self._is_system_admin(actor):
            raise Forbidden()
        stamped = {**values, "updated_at": self._clock(), "updated_by": actor}
        statement = insert(SystemBrand).values(id=SINGLETON_ID, **stamped)
        statement = statement.on_conflict_do_update(index_elements=[SystemBrand.id], set_=stamped)
        async with self._sessionmaker() as session, session.begin():
            await session.execute(statement)
        return await self.config()


async def seed_brand(sessionmaker: async_sessionmaker, content: BrandContent) -> bool:
    """部署时带来的品牌：从来没设过才用，设过的（哪怕又清空了）以页面上的为准。返回用没用上。"""
    statement = (insert(SystemBrand).values(id=SINGLETON_ID, updated_at=_utcnow(), **_content_values(content))
                 .on_conflict_do_nothing(index_elements=[SystemBrand.id]).returning(SystemBrand.id))
    async with sessionmaker() as session, session.begin():
        return (await session.execute(statement)).scalar_one_or_none() is not None


async def read_name(sessionmaker: async_sessionmaker) -> str:
    """平台名称：给外部系统看的名字（对外的 MCP 标题、授权页上的应用名等）用它。"""
    return _brand_of(await _row(sessionmaker)).name


async def read_persona(sessionmaker: async_sessionmaker) -> str:
    """智能体实际用的身份：每一轮随消息下发，云端和用户电脑上的对话用同一份（conversations/turn_context.py）。"""
    row = await _row(sessionmaker)
    if row is not None and row.enabled and row.agent_persona:
        return row.agent_persona
    return default_persona(_brand_of(row).name)


async def _row(sessionmaker: async_sessionmaker) -> SystemBrand | None:
    async with sessionmaker() as session:
        return await session.get(SystemBrand, SINGLETON_ID)


def _content_values(content: BrandContent) -> dict[str, object]:
    return {"enabled": True, **_text_values(content.name, content.theme, content.persona), **_logo_values(content.logo)}


def _logo_version(row: SystemBrand | None) -> str | None:
    if row is None or row.logo is None or row.updated_at is None:
        return None
    return str(int(row.updated_at.timestamp() * 1000))


def _brand_of(row: SystemBrand | None) -> Brand:
    if row is None or not row.enabled:
        return Brand(name=DEFAULT_NAME, logo_version=None)
    return Brand(name=row.name or DEFAULT_NAME, logo_version=_logo_version(row), theme=row.theme or DEFAULT_THEME)


def _config_of(row: SystemBrand | None) -> BrandConfig:
    if row is None:
        return BrandConfig(enabled=True, name="", theme=DEFAULT_THEME, persona="", logo_version=None)
    return BrandConfig(enabled=row.enabled, name=row.name or "", theme=row.theme or DEFAULT_THEME,
                       persona=row.agent_persona or "", logo_version=_logo_version(row))
