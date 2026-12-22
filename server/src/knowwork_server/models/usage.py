"""用量来自宿主事件流（网关看不到会话，见 e1-report）。这里全是纯函数与不可变值。

DSH 的 `assistant/message` 事件：data = {turn, step, message, stream, usage?, interrupted?}，
usage 为 dsh-llm 的 TokenUsage：{inputTokens, outputTokens, totalTokens?, cacheReadTokens?,
cacheWriteTokens?, reasoningTokens?}。事件里没有模型名，模型别名取会话的 `request/header`
（data.config.model）或会话自己记录的模型，由调用方传入。

出错的那一步官方不写 `assistant/message`，写 `assistant/attempt`：data = {turn, step, stream}，用量是 stream 里的一个
usage 块（`{type: "chunk", chunk: {type: "usage", usage}}`），结束原因是最后的 finish 块。模型已经算过钱的出错步骤
（内容检查拦下的、模型中途出错且不再重试的）都在这里，要记上。

只取数字，不取 message 与 stream 里的文本：默认不存提示词与回答原文。
"""

import math
from dataclasses import dataclass, replace
from datetime import datetime
from typing import Any

ASSISTANT_MESSAGE = "assistant/message"
ASSISTANT_ATTEMPT = "assistant/attempt"
# 官方重试会重来的失败码（dsh-llm 0.2.2-rc.5 retry-policy.ts 的 DEFAULT_RETRYABLE_CODES，宿主用 normal 模式、默认码表）。
# 这几种出错以后同一步会再调一次模型，用量表按（轮、步）只记一条，先记了出错的这次，重来成功的那次就记不上了；
# 所以这几种不记（重来前那次的用量照旧漏掉，和以前一样），别的码（例如内容检查拦下的 CONTENT_BLOCKED）不会重来，记上
RETRIED_CODES = frozenset({"EMPTY_RESPONSE", "RATE_LIMIT", "SERVER", "TIMEOUT", "TRANSPORT"})
REQUEST_HEADER = "request/header"
STEP_START = "step/start"


@dataclass(frozen=True)
class UsageContext:
    workspace_id: str
    user_id: str
    conversation_id: str
    model_alias: str


@dataclass(frozen=True)
class UsageEntry:
    workspace_id: str
    user_id: str
    conversation_id: str
    model_alias: str
    turn: int
    step: int
    input_tokens: int
    output_tokens: int
    total_tokens: int
    cache_read_tokens: int
    reasoning_tokens: int
    duration_ms: int | None
    status: str  # ok | interrupted | blocked（内容检查拦下）| failed（模型出错、不再重来）
    occurred_at: datetime
    space_only: bool = False  # 系统替本人发起的那一轮用的：只算空间，不算本人额度


def _count(usage: dict, key: str) -> int | None:
    value = usage.get(key, 0)
    if isinstance(value, bool) or not isinstance(value, int | float) or not math.isfinite(value) or value < 0:
        return None
    return int(value)


def _non_negative_int(value: Any) -> int | None:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        return None
    return value


def stream_duration_ms(stream: Any) -> int | None:
    """首个流式块到最后一个块的毫秒数（DSH 的流记录带时间戳；不含首块之前的等待）。"""
    if not isinstance(stream, list):
        return None
    starts: list[float] = []
    ends: list[float] = []
    for record in stream:
        if not isinstance(record, dict):
            continue
        if isinstance(record.get("time"), int | float):
            starts.append(record["time"])
            ends.append(record["time"])
        elif isinstance(record.get("time0"), int | float):
            gaps = record.get("dt") or []
            total = sum(g for g in gaps if isinstance(g, int | float)) if isinstance(gaps, list) else 0
            starts.append(record["time0"])
            ends.append(record["time0"] + total)
    if not starts:
        return None
    return max(int(max(ends) - min(starts)), 0)


def _stream_chunks(stream: Any) -> list[dict]:
    if not isinstance(stream, list):
        return []
    return [record["chunk"] for record in stream
            if isinstance(record, dict) and record.get("type") == "chunk" and isinstance(record.get("chunk"), dict)]


def _attempt_usage(data: dict) -> tuple[dict | None, str]:
    """出错那一步的用量与状态；官方会重来的、没有用量的返回 (None, "")。"""
    chunks = _stream_chunks(data.get("stream"))
    usage = next((chunk.get("usage") for chunk in reversed(chunks) if chunk.get("type") == "usage"), None)
    finish = next((chunk for chunk in reversed(chunks) if chunk.get("type") == "finish"), None)
    reason = finish.get("reason") if isinstance(finish, dict) and isinstance(finish.get("reason"), dict) else {}
    failure = reason.get("failure") if isinstance(reason.get("failure"), dict) else {}
    if not isinstance(usage, dict) or failure.get("code") in RETRIED_CODES:
        return None, ""
    return usage, "blocked" if failure.get("code") == "CONTENT_BLOCKED" else "failed"


def usage_from_event(kind: str, data: Any, context: UsageContext, occurred_at: datetime) -> UsageEntry | None:
    """把一条宿主事件转成用量记录；不是 assistant/message、assistant/attempt，没带用量或格式不对时返回 None。"""
    if not isinstance(data, dict):
        return None
    if kind == ASSISTANT_MESSAGE and isinstance(data.get("usage"), dict):
        usage = data["usage"]
        status = "interrupted" if data.get("interrupted") is True else "ok"
    elif kind == ASSISTANT_ATTEMPT:
        found, status = _attempt_usage(data)
        if found is None:
            return None
        usage = found
    else:
        return None
    turn, step = _non_negative_int(data.get("turn")), _non_negative_int(data.get("step"))
    counts = {key: _count(usage, key) for key in ("inputTokens", "outputTokens", "cacheReadTokens",
                                                  "reasoningTokens")}
    if turn is None or step is None or any(value is None for value in counts.values()):
        return None
    total = _count(usage, "totalTokens") if "totalTokens" in usage else None
    computed = counts["inputTokens"] + counts["outputTokens"]
    return UsageEntry(
        workspace_id=context.workspace_id, user_id=context.user_id, conversation_id=context.conversation_id,
        model_alias=context.model_alias, turn=turn, step=step,
        input_tokens=counts["inputTokens"], output_tokens=counts["outputTokens"],
        total_tokens=total if total is not None else computed,
        cache_read_tokens=counts["cacheReadTokens"], reasoning_tokens=counts["reasoningTokens"],
        duration_ms=stream_duration_ms(data.get("stream")),
        status=status, occurred_at=occurred_at)


def model_from_header(kind: str, data: Any) -> str | None:
    """从 request/header 事件取会话当前使用的模型名（即发给网关的别名）。

    DSH 0.2.2 起的形状是 {"header": {"config": {"provider", "model"}, "tools"}, "reason": "initial" | "change"}，
    只在会话第一次请求与换模型时记一条（2026-11-10 端到端测出来的：以前按 data.config 读，一直取不到，用量全记成 default）。
    旧形状 {"config": {...}} 也认。"""
    if kind != REQUEST_HEADER or not isinstance(data, dict):
        return None
    header = data.get("header") if isinstance(data.get("header"), dict) else data
    config = header.get("config")
    model = config.get("model") if isinstance(config, dict) else None
    return model if isinstance(model, str) and model else None


@dataclass(frozen=True)
class TurnCallBudget:
    """每轮模型调用次数上限。按 step/start 计数（一步 = 一次模型调用加它请求的工具）。

    网关看不到回合，所以上限在事件流这一侧判定：exceeded 为真时由会话服务中止本轮。
    limit <= 0 表示不限。
    """

    limit: int
    turn: int | None = None
    calls: int = 0

    def after(self, kind: str, data: Any) -> "TurnCallBudget":
        if kind != STEP_START or not isinstance(data, dict):
            return self
        turn = _non_negative_int(data.get("turn"))
        if turn is None:
            return self
        if turn != self.turn:
            return replace(self, turn=turn, calls=1)
        return replace(self, calls=self.calls + 1)

    @property
    def exceeded(self) -> bool:
        return self.limit > 0 and self.calls > self.limit
