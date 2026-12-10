"""IM 消息带的图片和文件：按这次提问的附件处理，和网页上传附件同一条路（attachments/service.py）。

- 下载交给消息所在的平台连接（Connection.download，带上上限：能边下边数的超了就停）；平台事先告诉了大小、超过附件上限的
  不下载；下载下来超限的马上丢掉，不留在内存里等这一批收完；
- 收下：挂在回答这条消息的人名下（认出的人，或渠道账号），同网页上传先暂存（stage）；发这一轮时认领进对话、放进沙箱，
  格式、大小、解析都照附件的规矩（只收附件认的格式，图片在配了文档解析服务时识别文字）；
- 只发了图片或文件、没写字：先记着（hold），问他想问什么，这个对话位置的下一条提问带上（take）。记着的只在本进程内存里
  （同 service.py 的去重与限流，业务服务单进程），超过 HOLD_SECONDS 不再带（暂存的附件到期由附件服务自己清）。
图片多半没有文件名，按内容认出格式起名（附件按扩展名和内容判断类型）。
"""

import asyncio
import logging
import time
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass, field
from typing import Protocol

from ..attachments.service import IncomingFile, UploadResult
from .types import Connection, InboundMedia, IncomingMessage

log = logging.getLogger(__name__)

HOLD_SECONDS = 30 * 60
DOWNLOAD_TIMEOUT = 60
MIB = 1024 * 1024
IMAGE_TYPES = ((b"\x89PNG\r\n\x1a\n", "png"), (b"\xff\xd8\xff", "jpg"), (b"GIF8", "gif"), (b"BM", "bmp"))

# (空间, 用户, 文件) → 暂存结果：附件服务的 stage
Stage = Callable[[str, str, Sequence[IncomingFile]], Awaitable[UploadResult]]


class Attachments(Protocol):
    """附件服务（attachments/service.py）里收件用到的部分。"""

    max_bytes: int
    max_files: int

    async def stage(self, workspace_id: str, user_id: str, files: Sequence[IncomingFile]) -> UploadResult: ...


@dataclass(frozen=True)
class Received:
    """收下的一个附件：发这一轮时按 id 认领。"""

    id: str
    filename: str


@dataclass
class _Held:
    user_id: str
    items: list[Received]
    at: float


@dataclass
class Inbox:
    """stage 是附件服务的暂存；没有附件服务（测试里、没装配）时不收图片和文件。"""

    stage: Stage | None
    max_bytes: int = 20 * MIB
    max_files: int = 10
    clock: Callable[[], float] = time.monotonic
    _held: dict[tuple[str, str], _Held] = field(default_factory=dict)

    @property
    def enabled(self) -> bool:
        return self.stage is not None

    async def receive(self, message: IncomingMessage, connection: Connection,
                      user_id: str) -> tuple[list[Received], list[str]]:
        """下载并收下这条消息带的，挂在 user_id 名下。返回收下的，和没收下的原因（给人看的，一条一句）。"""
        files: list[IncomingFile] = []
        problems: list[str] = []
        for index, media in enumerate(message.media[:self.max_files]):
            label = media.name or ("图片" if media.kind == "image" else "文件")
            if media.size is not None and media.size > self.max_bytes:
                problems.append(f"「{label}」超过 {self.max_bytes // MIB} MiB 上限")
                continue
            try:
                async with asyncio.timeout(DOWNLOAD_TIMEOUT):
                    data, name = await connection.download(message, media, limit=self.max_bytes)
            except Exception:
                log.warning("channel %s could not download %s", message.channel_id, media.kind, exc_info=True)
                problems.append(f"「{label}」没有下载下来，请再发一次")
                continue
            if len(data) > self.max_bytes:  # 超限的马上丢掉，不留在内存里等这一批收完
                problems.append(f"「{name or label}」超过 {self.max_bytes // MIB} MiB 上限")
                continue
            files.append(IncomingFile(filename=name or media.name or default_name(media, data, index), data=data))
        if len(message.media) > self.max_files:
            problems.append(f"一次最多收 {self.max_files} 个，多出来的没有收")
        if not files:
            return [], problems
        result = await self.stage(message.workspace_id, user_id, files)
        problems.extend(f"「{failure.filename}」{failure.message}" for failure in result.failures)
        return [Received(item.id, item.filename) for item in result.items], problems

    def hold(self, message: IncomingMessage, user_id: str, items: Sequence[Received]) -> None:
        """只发了图片、文件：记着，等这个对话位置的下一条提问。同一个人接着发的累加，换了人（认人前后）重来。"""
        self._expire()
        key = (message.channel_id, message.session_key)
        held = self._held.get(key)
        before = held.items if held is not None and held.user_id == user_id else []
        self._held[key] = _Held(user_id, [*before, *items][-self.max_files:], self.clock())

    def take(self, message: IncomingMessage, user_id: str) -> list[Received]:
        """取走记着的（这一轮带上）；不是同一个人的、过期的不带。"""
        self._expire()
        held = self._held.pop((message.channel_id, message.session_key), None)
        return held.items if held is not None and held.user_id == user_id else []

    def drop(self, message: IncomingMessage) -> None:
        """新会话命令：之前记着的不再带。"""
        self._held.pop((message.channel_id, message.session_key), None)

    def _expire(self) -> None:
        now = self.clock()
        self._held = {key: held for key, held in self._held.items() if now - held.at < HOLD_SECONDS}


def default_name(media: InboundMedia, data: bytes, index: int) -> str:
    """平台没给文件名时起一个：图片按内容认出格式；认不出的文件不带扩展名，附件服务会说不支持。"""
    suffix = f"-{index + 1}" if index else ""
    if media.kind == "image":
        extension = next((ext for magic, ext in IMAGE_TYPES if data.startswith(magic)), "jpg")
        return f"图片{suffix}.{extension}"
    return f"文件{suffix}"


def received_reply(items: Sequence[Received], problems: Sequence[str]) -> str:
    """只发了图片、文件时回的那句：收下了哪些、想问什么；没收下的说原因。"""
    lines = []
    if items:
        names = "、".join(f"「{item.filename}」" for item in items)
        lines.append(f"收到了{names}，想问什么？直接说就行。")
    lines.extend(problems)
    return "\n".join(lines) or "没有收到能用的图片或文件。"
