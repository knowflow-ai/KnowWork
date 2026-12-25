"""读厂商有哪些模型：GET {API 地址}/models（OpenAI 兼容接口的通行写法），给「添加模型」挑选用。

解析规则照 DSH 官方的「获取可用模型」（@deepseek-ai/dsh-llm-pi-ai 0.2.3-alpha.4 的 src/discovery.ts）：认标准的 data 数组，也认
有的网关给的 models 对象（键是请求时用的名字）；缺编号的条目跳过，不让一行坏数据毁掉整份；回来的内容按实际读到的字节数
封顶。上下文长度、最大输出各家字段不同，挨个认。比官方多认一个 max_model_len：自建的 vLLM 用它报上下文长度。

读不到不算出错：有的服务没有这个接口，页面退回手填。结论里不带上游原文（可能夹带密钥或内部地址），同 probe.py。
"""

import asyncio
import json
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import Any

import httpx

MAX_RESPONSE_BYTES = 4 * 1024 * 1024
MAX_NAME_LENGTH = 200       # 同 schemas.ModelCreate.name：更长的存不进来，不列
MAX_CAPACITY = 10_000_000   # 同 schemas 里两个长度的上限
DEFAULT_LISTING_TIMEOUT = 10.0

_CONTEXT_FIELDS = ("contextWindow", "context_window", "context_length", "max_input_tokens", "max_model_len")
_OUTPUT_FIELDS = ("maxOutputTokens", "max_output_tokens", "maxTokens", "max_tokens")


@dataclass(frozen=True)
class ListedModel:
    name: str
    context_length: int | None = None
    max_output_tokens: int | None = None


@dataclass(frozen=True)
class ModelListing:
    ok: bool
    message: str
    models: tuple[ListedModel, ...] = ()


def _failed(message: str) -> ModelListing:
    return ModelListing(ok=False, message=message)


def _nested(entry: Mapping[str, Any], outer: str, inner: str) -> Any:
    value = entry.get(outer)
    return value.get(inner) if isinstance(value, dict) else None


def _capacity(candidates: Iterable[Any]) -> int | None:
    for value in candidates:
        if isinstance(value, int) and not isinstance(value, bool) and 0 < value <= MAX_CAPACITY:
            return value
    return None


def _entry(key: str | None, entry: Mapping[str, Any]) -> ListedModel | None:
    name = key or entry.get("id")
    if not isinstance(name, str) or not name.strip() or len(name) > MAX_NAME_LENGTH:
        return None
    return ListedModel(
        name=name.strip(),
        context_length=_capacity((*(entry.get(field) for field in _CONTEXT_FIELDS), _nested(entry, "limit", "context"))),
        max_output_tokens=_capacity((*(entry.get(field) for field in _OUTPUT_FIELDS), _nested(entry, "limit", "output"),
                                     _nested(entry, "top_provider", "max_completion_tokens"))))


def parse_listing(body: Any) -> tuple[ListedModel, ...] | None:
    """认不出是模型列表时返回 None。重名的只留第一个，按名字排好。"""
    data = body.get("data") if isinstance(body, dict) else None
    if isinstance(data, list):
        rows = [(None, row) for row in data]
    else:
        models = body.get("models") if isinstance(body, dict) else None
        if not isinstance(models, dict):
            return None
        rows = list(models.items())
    found: dict[str, ListedModel] = {}
    for key, row in rows:
        listed = _entry(key, row) if isinstance(row, dict) else None
        if listed is not None:
            found.setdefault(listed.name, listed)
    return tuple(sorted(found.values(), key=lambda model: model.name.lower()))


def _refused(status: int) -> str:
    if status in (401, 403):
        return "鉴权失败，请检查厂商的 API Key"
    if status in (404, 405):
        return "这个服务没有提供模型列表"
    return f"上游返回错误（HTTP {status}）"


async def _read(response: httpx.Response) -> bytes | None:
    """读到上限就停：地址是管理员填的，对方说自己多大不算数。超了返回 None。"""
    chunks: list[bytes] = []
    total = 0
    async for chunk in response.aiter_bytes():
        total += len(chunk)
        if total > MAX_RESPONSE_BYTES:
            return None
        chunks.append(chunk)
    return b"".join(chunks)


async def list_upstream_models(http: httpx.AsyncClient, base_url: str, api_key: str, *,
                               timeout: float = DEFAULT_LISTING_TIMEOUT) -> ModelListing:
    headers = {"accept": "application/json", **({"authorization": f"Bearer {api_key}"} if api_key else {})}
    try:
        # http 的超时只管每一次读，对方一点点地回能一直拖着：整个过程再限一次
        async with asyncio.timeout(timeout), http.stream("GET", f"{base_url}/models", headers=headers, timeout=timeout) as response:
            if response.status_code != 200:
                return _failed(_refused(response.status_code))
            content = await _read(response)
    except (httpx.TimeoutException, TimeoutError):
        return _failed("连接超时")
    except httpx.HTTPError:
        return _failed("无法连接到 API 地址")
    if content is None:
        return _failed("返回的模型列表过大")
    try:
        models = parse_listing(json.loads(content))
    except (ValueError, RecursionError):
        models = None
    if models is None:
        return _failed("返回的不是模型列表")
    if not models:
        return _failed("这个服务没有列出任何模型")
    return ModelListing(ok=True, message="", models=models)
