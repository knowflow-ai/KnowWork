"""联网搜索的服务商登记（方案 tech-design-web-search 4.5，形态照文档解析的部署方式登记 docparse/kinds.py）。

每家服务商把自己的搜索、读取结果转成宿主官方网页服务（@deepseek-ai/dsh-web）的来源格式与读取格式，错误统一成几类
（WebProviderError.kind）。宿主、会话合同、对话页都只认这两种格式和这几类错误，不知道背后是哪一家：加一家服务商只在这里
登记一个对象（内置的在 __init__.py，扩展也能登记）。

每家都是「API Key + 可选的服务地址」，空间管理员在插件详情里填；Key 只在业务服务里用，宿主两端都只拿会话令牌。
"""

import re
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, Literal, Protocol

import httpx

PROVIDER_ID = re.compile(r"^[a-z][a-z0-9_]{1,15}$")  # 存进 web_search_setting.provider（String(16)）

# 统一的几类错误：各家把自己的状态码对到这几类上，message 是给模型和管理员看的中文
ErrorKind = Literal["unauthorized", "quota", "rate_limited", "not_found", "invalid", "unavailable"]


class WebProviderError(Exception):
    def __init__(self, kind: ErrorKind, message: str) -> None:
        super().__init__(message)
        self.kind = kind
        self.message = message


@dataclass(frozen=True)
class ProviderConfig:
    """一次调用用的配置：Key 已经解密；base_url 空着就用这家的默认地址。"""

    api_key: str
    base_url: str = ""


@dataclass(frozen=True)
class WebSource:
    """官方 WebSearchSource：一定有网址，其余各家给什么填什么（不编）。"""

    url: str
    title: str = ""
    snippet: str = ""
    summary: str = ""
    published_at: str = ""

    def to_json(self) -> dict[str, str]:
        out = {"url": self.url}
        for key, value in (("title", self.title), ("snippet", self.snippet), ("summary", self.summary),
                           ("publishedAt", self.published_at)):
            if value:
                out[key] = value
        return out


@dataclass(frozen=True)
class SearchOutcome:
    sources: tuple[WebSource, ...]
    content: str = ""  # 服务商生成的答案或摘要（有的家给），没有就空

    def to_json(self) -> dict[str, Any]:
        out: dict[str, Any] = {"sources": [source.to_json() for source in self.sources]}
        if self.content:
            out["content"] = self.content
        return out


@dataclass(frozen=True)
class FetchOutcome:
    """官方 WebFetchResult：最终网址、状态码、解码后的正文、有没有截断。"""

    url: str
    status_code: int
    content: str
    truncated: bool = False
    kind: Literal["html", "text"] = "text"

    def to_json(self) -> dict[str, Any]:
        return {"url": self.url, "statusCode": self.status_code, "body": {"kind": self.kind, "content": self.content},
                "truncated": self.truncated}


class WebProvider(Protocol):
    id: str
    label: str              # 界面上的名字
    description: str        # 一句话：适合什么、怎么收费、数据在不在境内（境外的写明出境）
    key_help: str           # API Key 那一栏的说明：去哪里申请
    default_base_url: str
    max_results: int        # 一次搜索最多返回几条
    can_fetch: bool         # 能不能用它读取网页

    async def search(self, config: ProviderConfig, query: str, *, count: int, question: str,
                     http: httpx.AsyncClient) -> SearchOutcome: ...

    async def fetch(self, config: ProviderConfig, url: str, *, http: httpx.AsyncClient) -> FetchOutcome: ...

    async def test(self, config: ProviderConfig, *, http: httpx.AsyncClient) -> None:
        """测试连接：用最省的方式调一次；不通抛 WebProviderError。"""


class WebProviders:
    """登记的服务商（按登记顺序）。同一个实例交给设置接口和执行搜索的一方。"""

    def __init__(self, providers: tuple[WebProvider, ...] = ()) -> None:
        self._providers: Mapping[str, WebProvider] = {}
        for provider in providers:
            self.add(provider)

    def add(self, provider: WebProvider) -> None:
        if not PROVIDER_ID.match(provider.id):
            raise ValueError(f"服务商的名字不合规：{provider.id}")
        if provider.id in self._providers:
            raise ValueError(f"服务商重复登记：{provider.id}")
        self._providers = {**self._providers, provider.id: provider}

    def get(self, provider_id: str | None) -> WebProvider | None:
        return self._providers.get(provider_id) if provider_id else None

    def all(self) -> tuple[WebProvider, ...]:
        return tuple(self._providers.values())
