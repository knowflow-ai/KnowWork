"""联网搜索（预置插件「联网搜索」，方案 tech-design-web-search）：按空间选搜索服务商、填 Key，宿主插件 web-access
经会话工具令牌回调这里搜索（和交给服务商的网页读取）。自己抓的网页读取在对话的执行环境里，不经这里。

现在只内置 DeepSeek；别的服务商按 providers.WebProvider 写一个、登记进 WebProviders。
"""

from .api import PREFIX, PUBLIC_PREFIX, build_internal_router, build_router
from .deepseek import DeepSeekProvider
from .models import WEB_SEARCH_RLS_TABLES, WEB_SEARCH_TABLES
from .providers import WebProviders
from .service import PLUGIN_KEY, PluginsOf, WebSearchService, WebSetup


def builtin_providers() -> WebProviders:
    return WebProviders((DeepSeekProvider(),))


def build_web_search(sessionmaker, master_key: str, access, *, plugins_of: PluginsOf, sandbox: bool,
                     providers: WebProviders | None = None) -> WebSearchService:
    return WebSearchService(sessionmaker, master_key, access, providers or builtin_providers(),
                            plugins_of=plugins_of, sandbox=sandbox)


__all__ = [
    "PLUGIN_KEY",
    "PREFIX",
    "PUBLIC_PREFIX",
    "WEB_SEARCH_RLS_TABLES",
    "WEB_SEARCH_TABLES",
    "WebProviders",
    "WebSearchService",
    "WebSetup",
    "build_internal_router",
    "build_router",
    "build_web_search",
    "builtin_providers",
]
