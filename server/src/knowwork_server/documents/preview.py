"""产物预览：把 Word、PPT 转成 PDF 给前端的 PDF 阅读器，结果缓存在会话存储里。

- 转换在会话沙箱里做（断网、无凭证），业务服务只调度与缓存；会话容器被回收了就按需拉起；
- 同一产物并发预览只转一次（按会话与产物加锁），转换前后都先看缓存；
- 缓存对象丢了就重新转换，不报错。
"""

import asyncio
import weakref
from dataclasses import dataclass

from ..artifacts.collector import ArtifactView
from ..artifacts.service import ArtifactService, ArtifactUnavailable
from ..byte_ranges import ByteRange, FilePart
from ..conversations.models import Conversation
from ..sandbox.container_sandbox import CONVERTIBLE
from ..sandbox.contract import SessionSandbox
from ..sessionfiles.names import extension

MIB = 1024 * 1024


class PreviewUnsupported(Exception):
    """这种文件不提供 PDF 预览（前端用原文件自己渲染，或只能下载）。"""


@dataclass(frozen=True)
class PreviewLimits:
    max_pdf_bytes: int = 200 * MIB
    timeout_seconds: float = 180.0
    large_timeout_seconds: float = 600.0

    def timeout_for(self, size: int) -> float:
        return self.large_timeout_seconds if size > 20 * MIB else self.timeout_seconds


DEFAULT_LIMITS = PreviewLimits()


class PreviewService:
    def __init__(self, artifacts: ArtifactService, sandbox: SessionSandbox, limits: PreviewLimits = DEFAULT_LIMITS):
        self._artifacts = artifacts
        self._sandbox = sandbox
        self._limits = limits
        self._locks: weakref.WeakValueDictionary[tuple[str, str], asyncio.Lock] = weakref.WeakValueDictionary()

    def _lock(self, key: tuple[str, str]) -> asyncio.Lock:
        lock = self._locks.get(key)
        if lock is None:
            lock = asyncio.Lock()
            self._locks[key] = lock
        return lock

    async def pdf(self, conversation: Conversation, artifact_id: str, *,
                  span: ByteRange | None = None) -> tuple[ArtifactView, bytes | FilePart]:
        """按产物 ID 查已授权会话内的原件或转换缓存，只有首次转换需要读取整个 Office 文件。"""
        artifact, digest = await self._artifacts.preview_info(conversation, artifact_id)
        ext = extension(artifact.filename)
        if ext == "pdf":
            data = await self._artifacts.read_preview(conversation, artifact.digest, max_bytes=artifact.size, span=span)
            if data is None:
                raise ArtifactUnavailable(artifact_id)
            return artifact, data
        if ext not in CONVERTIBLE:
            raise PreviewUnsupported(ext)
        if digest:
            cached = await self._artifacts.read_preview(conversation, digest, max_bytes=self._limits.max_pdf_bytes,
                                                        span=span)
            if cached is not None:
                return artifact, cached
        async with self._lock((conversation.id, artifact_id)):
            _, current = await self._artifacts.preview_info(conversation, artifact_id)
            if current:
                cached = await self._artifacts.read_preview(conversation, current, max_bytes=self._limits.max_pdf_bytes,
                                                            span=span)
                if cached is not None:
                    return artifact, cached
            content = await self._artifacts.open(conversation, artifact_id)
            pdf = await self._sandbox.convert_to_pdf(conversation.workspace_id, conversation.id, ext, content.data,
                                                     max_bytes=self._limits.max_pdf_bytes,
                                                     timeout_seconds=self._limits.timeout_for(len(content.data)))
            version = await self._artifacts.save_preview(conversation, artifact_id, pdf)
            return artifact, span.slice(pdf, version) if span else pdf
