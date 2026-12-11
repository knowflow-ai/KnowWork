"""内部模型客户端：业务服务与 worker 自己发起的模型调用（嵌入、重排、看图、普通对话），不经宿主。

- 按别名从模型目录取路由（厂商地址与密钥），核对模型标了对应能力；不回退到别的模型；
- 都是 OpenAI 兼容接口：/embeddings、/rerank（Jina、SiliconFlow、vLLM、TEI 的写法都认）、/chat/completions；
- 后台（worker 的批量入库、富化）与交互（检索时的重排）各一份并发额度，批量入库不会把交互调用挤满；
- 不重试：后台任务由任务框架按失败类别重试，检索时重排失败由调用方退回检索结果。失败分可重试（超时、限流、5xx）
  与不可重试（鉴权、模型不存在、返回格式不对、输入超限）；message 给用户看，不带上游原文与密钥；
- 对话（chat）是后台自己的判断、抽取、归类这类小任务（2026-12-10 起）：管理员给模型设过思考开关的，一律关掉思考；输出上限用
  模型配置的最大输出，不在各处写死，并按上下文长度给提示词留位置（_output_limit）。原来各处写死 1500、1024 这类小数，只算了
  答案没算思考：默认模型开了思考后，思考把额度吃光、正文为空，「答上没有」的判断从此每一批都失败。对话里的智能体走模型网关，
  照管理员的思考设置，不受这里影响。
"""

import asyncio
import base64
import json
import logging
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

import httpx

from .errors import ModelsError
from .schemas import Capability, ModelView, Route
from .service import ModelCatalog
from .thinking import with_thinking

log = logging.getLogger(__name__)

EMBED_BATCH = 32
EMBED_TIMEOUT = 60.0
RERANK_TIMEOUT = 30.0
VISION_TIMEOUT = 60.0
CHAT_TIMEOUT = 120.0
# 估提示词时额外留的余量（角色、模板这些消息以外的 token）
PROMPT_MARGIN = 256


class ModelCallError(Exception):
    def __init__(self, code: str, message: str, *, retryable: bool) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.retryable = retryable


@dataclass(frozen=True)
class Slots:
    """两份并发额度（每个进程各自一份）。"""

    background: int = 4
    interactive: int = 16


DEFAULT_SLOTS = Slots()


def _status_error(status: int) -> ModelCallError:
    if status in (401, 403):
        return ModelCallError("model_auth", "模型厂商鉴权失败，请检查 API 密钥", retryable=False)
    if status == 404:
        return ModelCallError("model_not_found", "模型厂商那边找不到这个模型或接口", retryable=False)
    if status == 413:
        return ModelCallError("model_input_too_large", "输入超过模型的长度上限", retryable=False)
    if status == 429:
        return ModelCallError("model_rate_limited", "模型厂商限流或额度不足", retryable=True)
    if status >= 500:
        return ModelCallError("model_unavailable", "模型服务暂时不可用", retryable=True)
    return ModelCallError("model_rejected", f"模型厂商拒绝了请求（HTTP {status}）", retryable=False)


def _malformed() -> ModelCallError:
    return ModelCallError("model_bad_response", "模型返回的结果无法识别", retryable=False)


def _exhausted() -> ModelCallError:
    return ModelCallError("model_output_exhausted", "模型的输出额度在思考阶段就用完了，没写出答案：在「管理 → 模型」里调大"
                          "这个模型的最大输出，或者关掉它的思考", retryable=False)


def _prompt_estimate(messages: Sequence[dict[str, Any]]) -> int:
    """提示词大概多少 token：按 UTF-8 字节数的一半算，宁多勿少（一个汉字三个字节，常见分词器一个汉字不到一个 token；
    英文、符号一个 token 也有两三个字节）。只用来给提示词留位置，不用来计费。"""
    return len(json.dumps(list(messages), ensure_ascii=False).encode("utf-8")) // 2


def _output_limit(route: Route, requested: int | None, messages: Sequence[dict[str, Any]]) -> int | None:
    """这次最多输出多少：调用方要了上限（转发外部请求时）就照它，收紧到模型配置的最大输出；没要就用最大输出；模型也没填就不带，
    由服务按自己的上限。知道上下文长度时再给提示词留位置，免得「提示词 + 输出」超过上下文被服务拒绝；留不出位置时不改，
    由服务报输入超限。"""
    limit = route.max_output_tokens if requested is None else min(requested, route.max_output_tokens or requested)
    if route.context_length:
        room = route.context_length - _prompt_estimate(messages) - PROMPT_MARGIN
        if room > 0:
            limit = room if limit is None else min(limit, room)
    return limit


class ModelClient:
    def __init__(self, catalog: ModelCatalog, http: httpx.AsyncClient, slots: Slots = DEFAULT_SLOTS) -> None:
        self._catalog = catalog
        self._http = http
        self._background = asyncio.Semaphore(slots.background)
        self._interactive = asyncio.Semaphore(slots.interactive)

    async def embed(self, workspace_id: str, alias: str, texts: Sequence[str], *,
                    background: bool = True) -> list[list[float]]:
        """按输入顺序返回向量；超过 32 段分批发。"""
        route = await self._route(workspace_id, alias, Capability.EMBEDDING)
        vectors: list[list[float]] = []
        for start in range(0, len(texts), EMBED_BATCH):
            batch = list(texts[start:start + EMBED_BATCH])
            body = await self._post(route, "/embeddings", {"model": route.upstream_model, "input": batch},
                                    timeout=EMBED_TIMEOUT, background=background)
            vectors.extend(_vectors(body, len(batch)))
        return vectors

    async def capable(self, workspace_id: str, capability: str) -> tuple[ModelView, ...]:
        """能拿来做这件事的模型（启用的、带这种能力的），扩展的设置页选模型用；调用时不看个人授权。"""
        return await self._catalog.capable_models(workspace_id, capability)

    async def input_limit(self, workspace_id: str, alias: str) -> int | None:
        """嵌入模型的最大输入长度（token），管理员没填时为 None。超出的部分上游会悄悄截掉，
        调用方按它定每段输入的长短。"""
        return (await self._route(workspace_id, alias, Capability.EMBEDDING)).context_length

    async def rerank(self, workspace_id: str, alias: str, query: str, documents: Sequence[str], *,
                     background: bool = False) -> list[float]:
        """按文档顺序返回重排分。"""
        if not documents:
            return []
        route = await self._route(workspace_id, alias, Capability.RERANK)
        body = await self._post(route, "/rerank", {"model": route.upstream_model, "query": query,
                                                   "documents": list(documents), "return_documents": False},
                                timeout=RERANK_TIMEOUT, background=background)
        return _scores(body, len(documents))

    async def chat(self, workspace_id: str, alias: str, messages: Sequence[dict[str, Any]], *,
                   max_tokens: int | None = None, temperature: float = 0.2, background: bool = True,
                   capability: str = Capability.CHAT, response_format: dict[str, Any] | None = None) -> str:
        """后台自己的一次对话调用。max_tokens 只有转发外部请求时给（照它、收紧到模型的最大输出），自己的调用不给，
        用模型配置的最大输出（_output_limit）；管理员给模型设过思考开关的一律关掉思考，没设过的不带开关（有的服务不认这个字段）。
        response_format 原样交给厂商（要结构化输出的调用方用）；不传就不带。"""
        route = await self._route(workspace_id, alias, capability)
        limit = _output_limit(route, max_tokens, messages)
        request = with_thinking({"model": route.upstream_model, "messages": list(messages),
                                 **({"max_tokens": limit} if limit is not None else {}),
                                 "temperature": temperature, "stream": False, **(
                                     {"response_format": response_format} if response_format else {})},
                                None if route.thinking is None else "off", route.base_url)
        body = await self._post(route, "/chat/completions", request,
                                timeout=VISION_TIMEOUT if capability == Capability.VISION else CHAT_TIMEOUT,
                                background=background)
        return _content(body)

    async def describe_image(self, workspace_id: str, alias: str, image: bytes, mime: str, prompt: str, *,
                             max_tokens: int | None = None, background: bool = True) -> str:
        url = f"data:{mime};base64,{base64.b64encode(image).decode('ascii')}"
        messages = [{"role": "user", "content": [{"type": "text", "text": prompt},
                                                 {"type": "image_url", "image_url": {"url": url}}]}]
        return await self.chat(workspace_id, alias, messages, max_tokens=max_tokens, background=background,
                               capability=Capability.VISION)

    async def _route(self, workspace_id: str, alias: str, capability: str) -> Route:
        try:
            return await self._catalog.resolve_capable(workspace_id, alias, capability)
        except ModelsError as error:
            raise ModelCallError("model_not_configured", str(error), retryable=False) from error

    async def _post(self, route: Route, path: str, body: dict, *, timeout: float, background: bool) -> Any:
        headers = {"authorization": f"Bearer {route.api_key}"} if route.api_key else {}
        async with self._background if background else self._interactive:
            try:
                response = await self._http.post(route.base_url + path, json=body, headers=headers, timeout=timeout)
            except httpx.TimeoutException as error:
                raise ModelCallError("model_timeout", "模型调用超时", retryable=True) from error
            except httpx.HTTPError as error:
                raise ModelCallError("model_unavailable", "连不上模型服务", retryable=True) from error
        if response.status_code >= 400:
            log.warning("model %s %s returned HTTP %s", route.alias, path, response.status_code)
            raise _status_error(response.status_code)
        try:
            return response.json()
        except ValueError as error:
            raise _malformed() from error


def _vectors(body: Any, count: int) -> list[list[float]]:
    data = body.get("data") if isinstance(body, dict) else None
    if not isinstance(data, list) or len(data) != count:
        raise _malformed()
    try:
        ordered = sorted(data, key=lambda item: item["index"])
        vectors = [[float(x) for x in item["embedding"]] for item in ordered]
    except (KeyError, TypeError, ValueError) as error:
        raise _malformed() from error
    if [item["index"] for item in ordered] != list(range(count)):
        raise _malformed()
    return vectors


def _scores(body: Any, count: int) -> list[float]:
    """{"results": [{"index", "relevance_score"}]}（Jina、SiliconFlow、vLLM）或 [{"index", "score"}]（TEI）。"""
    items = body.get("results") if isinstance(body, dict) else body
    if not isinstance(items, list):
        raise _malformed()
    scores = [0.0] * count
    seen = set()
    try:
        for item in items:
            index = int(item["index"])
            score = item.get("relevance_score", item.get("score"))
            if not 0 <= index < count or score is None:
                raise _malformed()
            scores[index] = float(score)
            seen.add(index)
    except (KeyError, TypeError, ValueError) as error:
        raise _malformed() from error
    if len(seen) != count:  # 有的厂商只回前 top_n 条；我们没传 top_n，少了就是不对
        raise _malformed()
    return scores


def _content(body: Any) -> str:
    try:
        choice = body["choices"][0]
        content = choice["message"]["content"]
    except (KeyError, IndexError, TypeError) as error:
        raise _malformed() from error
    if not isinstance(content, str):
        # 推理模型的思考把输出额度用光、正文还没开始写就被截断：服务给的正文是空的，结束原因是 length
        raise _exhausted() if isinstance(choice, dict) and choice.get("finish_reason") == "length" else _malformed()
    return content
