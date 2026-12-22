"""DeepSeek 的 Search、Fetch API（现在唯一内置的服务商）。

请求与返回的转换照官方 @deepseek-ai/dsh-web-deepseek-api 0.2.3-alpha.4 的 src/search.ts、src/fetch.ts（登记在
runtime-host/official-copies.json，升级 DSH 时对照）：
- 搜索 POST {base}/search，{query, count, need_content: false, ori_question?}；count 1～50，取「设置的条数」和「这次要的上限」
  里小的；ori_question 是触发搜索的用户原话，空白合并成一个空格后取前 128 个字；
- 返回 results[]：url、title、snippet 必有，summary 可有，date 可为 null；照官方按位置映射成来源（snippet 给界面，summary
  给模型），格式不对整次报错，不猜；
- 读取 POST {base}/fetch，{url} → {content}（Markdown）；接口不报目标的状态码和最终网址，读不出可用内容时报错，所以成功就当
  状态码 200、网址是请求的网址；
- 鉴权 Authorization: Bearer <API Key>；账号级限速每秒 5 次，照官方在本进程里按 Key 排队（多个进程之间不协调，撞上 429 照常报错）。
官方提供方跑在宿主里、密钥整个宿主一份；我们按空间的 Key 只能在业务服务里用，所以照它的规矩在这里调，不在宿主里挂官方那一行。
"""

import asyncio
import hashlib
import re
import time
from collections import deque
from typing import Any

import httpx

from .providers import FetchOutcome, ProviderConfig, SearchOutcome, WebProviderError, WebSource

DEFAULT_BASE_URL = "https://api.deepseek.com/v1/tools"
MAX_COUNT = 50
ORIGINAL_QUESTION_MAX_CHARS = 128
REQUESTS_PER_SECOND = 5
SEARCH_TIMEOUT = 20.0
FETCH_TIMEOUT = 30.0
MAX_FETCH_CHARS = 200_000  # 同官方 dsh-tool-web 的 fetchMaxOutputChars 默认值，再多宿主那边也会截


def bounded_question(question: str) -> str:
    """照官方 boundedQuestion：空白合并成一个空格、去掉首尾，取前 128 个字（按码点，同 Array.from）。"""
    return re.sub(r"\s+", " ", question).strip()[:ORIGINAL_QUESTION_MAX_CHARS]


def map_search_response(payload: Any) -> SearchOutcome:
    """照官方 mapSearchResponse：results 是数组，每项 url 非空、title 与 snippet 是字符串、summary 可选、date 为 null 或字符串。"""
    if not isinstance(payload, dict) or not isinstance(payload.get("results"), list):
        raise _invalid_response()
    sources = []
    for item in payload["results"]:
        if (not isinstance(item, dict) or not isinstance(item.get("url"), str) or not item["url"]
                or not isinstance(item.get("title"), str) or not isinstance(item.get("snippet"), str)
                or ("summary" in item and item["summary"] is not None and not isinstance(item["summary"], str))
                or (item.get("date") is not None and not isinstance(item.get("date"), str))):
            raise _invalid_response()
        sources.append(WebSource(url=item["url"], title=item["title"], snippet=item["snippet"],
                                 summary=item.get("summary") or "", published_at=item.get("date") or ""))
    return SearchOutcome(sources=tuple(sources))


def _invalid_response() -> WebProviderError:
    return WebProviderError("unavailable", "DeepSeek 返回的结果格式不对，请稍后再试")


def _detail(response: httpx.Response) -> str:
    try:
        payload = response.json()
    except ValueError:
        return ""
    if not isinstance(payload, dict):
        return ""
    error = payload.get("error")
    detail = error if isinstance(error, str) else error.get("message") if isinstance(error, dict) else payload.get("message")
    return detail[:300] if isinstance(detail, str) else ""


def _error_of(response: httpx.Response, *, reading: bool) -> WebProviderError:
    status = response.status_code
    if status in (401, 403):
        return WebProviderError("unauthorized", "这个空间的 DeepSeek API Key 不对或已失效，请空间管理员在联网搜索设置里检查")
    if status == 402:
        return WebProviderError("quota", "DeepSeek 账户余额不足，请空间管理员充值后再用")
    if status == 429:
        return WebProviderError("rate_limited", "联网搜索太频繁了，请稍后再试")
    if status == 404 and reading:
        return WebProviderError("not_found", "DeepSeek 读不到这个网页（可能需要登录、是 PDF，或者网站拒绝了访问）")
    if status in (400, 404, 422):
        detail = _detail(response)
        return WebProviderError("invalid", f"DeepSeek 不接受这次请求{f'：{detail}' if detail else ''}")
    return WebProviderError("unavailable", f"DeepSeek 联网服务暂时不可用（HTTP {status}），请稍后再试")


class _RateLimit:
    """每个 Key 在任意一秒窗口里最多发 REQUESTS_PER_SECOND 个请求，多的排队（照官方 waitForRequestSlot）。"""

    def __init__(self, per_second: int = REQUESTS_PER_SECOND, clock=time.monotonic) -> None:
        self._per_second = per_second
        self._clock = clock
        self._starts: dict[str, deque[float]] = {}
        self._locks: dict[str, asyncio.Lock] = {}

    async def wait(self, api_key: str) -> None:
        key = hashlib.sha256(api_key.encode()).hexdigest()[:16]
        lock = self._locks.setdefault(key, asyncio.Lock())
        async with lock:
            starts = self._starts.setdefault(key, deque())
            while True:
                now = self._clock()
                while starts and starts[0] <= now - 1.0:
                    starts.popleft()
                if len(starts) < self._per_second:
                    starts.append(now)
                    return
                await asyncio.sleep(starts[0] + 1.0 - now)


class DeepSeekProvider:
    id = "deepseek"
    label = "DeepSeek"
    description = "DeepSeek 开放平台的 Search、Fetch API：境内服务，按成功调用次数计费；能搜索，也能读取网页（读不了内网）"
    key_help = "在 DeepSeek 开放平台（platform.deepseek.com）的「API keys」页面创建"
    default_base_url = DEFAULT_BASE_URL
    max_results = MAX_COUNT
    can_fetch = True

    def __init__(self, rate_limit: _RateLimit | None = None) -> None:
        self._rate_limit = rate_limit or _RateLimit()

    async def _post(self, config: ProviderConfig, path: str, body: dict[str, Any], *, timeout: float,
                    http: httpx.AsyncClient, reading: bool = False) -> Any:
        base = (config.base_url or DEFAULT_BASE_URL).rstrip("/")
        await self._rate_limit.wait(config.api_key)
        try:
            response = await http.post(f"{base}{path}", json=body, timeout=timeout, follow_redirects=False,
                                       headers={"authorization": f"Bearer {config.api_key}",
                                                "accept": "application/json"})
        except httpx.TimeoutException as error:
            raise WebProviderError("unavailable", "DeepSeek 联网服务响应超时，请稍后再试") from error
        except httpx.HTTPError as error:
            raise WebProviderError("unavailable", "连不上 DeepSeek 联网服务，请检查服务器能不能访问外网") from error
        if response.status_code != 200:
            raise _error_of(response, reading=reading)
        try:
            return response.json()
        except ValueError as error:
            raise _invalid_response() from error

    async def search(self, config: ProviderConfig, query: str, *, count: int, question: str,
                     http: httpx.AsyncClient) -> SearchOutcome:
        body: dict[str, Any] = {"query": query, "count": max(1, min(count, MAX_COUNT)), "need_content": False}
        bounded = bounded_question(question)
        if bounded:
            body["ori_question"] = bounded
        return map_search_response(await self._post(config, "/search", body, timeout=SEARCH_TIMEOUT, http=http))

    async def fetch(self, config: ProviderConfig, url: str, *, http: httpx.AsyncClient) -> FetchOutcome:
        payload = await self._post(config, "/fetch", {"url": url}, timeout=FETCH_TIMEOUT, http=http, reading=True)
        if not isinstance(payload, dict) or not isinstance(payload.get("content"), str):
            raise _invalid_response()
        content = payload["content"]
        return FetchOutcome(url=url, status_code=200, content=content[:MAX_FETCH_CHARS],
                            truncated=len(content) > MAX_FETCH_CHARS)

    async def test(self, config: ProviderConfig, *, http: httpx.AsyncClient) -> None:
        await self.search(config, "DeepSeek", count=1, question="", http=http)
