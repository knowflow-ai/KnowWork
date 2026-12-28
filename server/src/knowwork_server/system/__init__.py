"""系统设置：品牌（系统级插件「品牌定制」的内容）与系统信息。只有系统管理员能改，生效的品牌对所有人（含未登录）可见。"""

from .api import build_router
from .brand import (
    DEFAULT_NAME,
    DEFAULT_THEME,
    THEMES,
    Brand,
    BrandConfig,
    BrandContent,
    BrandService,
    Forbidden,
    InvalidBrand,
    default_persona,
    read_name,
    read_persona,
)
from .brand_package import seed_from
from .info import SystemInfo, SystemInfoService
from .models import SYSTEM_TABLES, SystemBrand

__all__ = [
    "DEFAULT_NAME",
    "DEFAULT_THEME",
    "SYSTEM_TABLES",
    "THEMES",
    "Brand",
    "BrandConfig",
    "BrandContent",
    "BrandService",
    "Forbidden",
    "InvalidBrand",
    "SystemBrand",
    "SystemInfo",
    "SystemInfoService",
    "build_router",
    "default_persona",
    "read_name",
    "read_persona",
    "seed_from",
]
