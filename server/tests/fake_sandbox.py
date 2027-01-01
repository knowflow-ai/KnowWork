"""沙箱合同的内存假实现：附件与产物的测试用，不起容器。"""

import hashlib
from dataclasses import dataclass, field

from knowwork_server.sandbox.contract import (
    ExecResult,
    SandboxFile,
    SandboxFileError,
    SandboxNotStarted,
    SandboxTooLarge,
)


@dataclass
class FakeSandbox:
    inputs: dict[tuple[str, str], dict[str, bytes]] = field(default_factory=dict)
    outputs: dict[tuple[str, str], dict[str, bytes]] = field(default_factory=dict)
    input_limit: int = 50 * 1024 * 1024
    fail_put: dict[str, Exception] = field(default_factory=dict)  # 文件名 → 放入时抛的异常
    fail_list: Exception | None = None
    fail_read: dict[str, Exception] = field(default_factory=dict)
    destroyed: list[tuple[str, str]] = field(default_factory=list)
    reads: list[str] = field(default_factory=list)
    conversions: list[tuple[str, str]] = field(default_factory=list)  # (会话, 扩展名)
    fail_convert: Exception | None = None
    extractions: list[tuple[str, str]] = field(default_factory=list)  # (会话, 扩展名)
    extracted: bytes | None = None
    fail_extract: Exception | None = None
    recycled: set[tuple[str, str]] = field(default_factory=set)  # 空闲回收了的会话：工作区是空的，读不为它新建容器

    async def put_input(self, workspace_id, session_id, name, data):
        if name in self.fail_put:
            raise self.fail_put[name]
        if len(data) > self.input_limit:
            raise SandboxTooLarge("文件超过沙箱上限")
        self.inputs.setdefault((workspace_id, session_id), {})[name] = bytes(data)
        return SandboxFile(name=name, size=len(data))

    async def read_delivered(self, workspace_id, session_id, path, *, max_bytes):
        """outputs 按工作区路径存；path 是工作区路径（workpath.WorkPath）。"""
        if self.fail_list is not None:
            raise self.fail_list
        name = path.relative
        self.reads.append(name)
        if (workspace_id, session_id) in self.recycled:
            raise SandboxNotStarted("这个会话还没有沙箱")
        if name in self.fail_read:
            raise self.fail_read[name]
        try:
            data = self.outputs[(workspace_id, session_id)][name]
        except KeyError as error:
            raise SandboxFileError("文件不存在", "not_found") from error
        if len(data) > max_bytes:
            raise SandboxTooLarge("文件超过上限")
        return data

    async def read_pdf_range(self, workspace_id, session_id, path, span, *, max_bytes, max_pdf_bytes, timeout_seconds):
        data = await self.read_delivered(workspace_id, session_id, path, max_bytes=max_bytes)
        if not path.name.endswith(".pdf"):
            data = await self.convert_to_pdf(workspace_id, session_id, path.name.split(".")[-1], data,
                                             max_bytes=max_pdf_bytes, timeout_seconds=timeout_seconds)
        return span.slice(data, hashlib.sha256(data).hexdigest())

    async def write_file(self, workspace_id, session_id, path, data):
        """同 write_back，但沙箱回收了也写（照真的：没起就起一个）。"""
        self.recycled.discard((workspace_id, session_id))
        self.outputs.setdefault((workspace_id, session_id), {})[path.relative] = bytes(data)
        return len(data)

    async def write_back(self, workspace_id, session_id, path, data):
        """同 read_delivered：outputs 按工作区路径存；回收了的会话不写。"""
        if (workspace_id, session_id) in self.recycled:
            return False
        self.outputs.setdefault((workspace_id, session_id), {})[path.relative] = bytes(data)
        return True

    async def exec(self, workspace_id, session_id, command, *, timeout_seconds, max_output_bytes):
        return ExecResult(exit_code=0, stdout="", stderr="")

    async def convert_to_pdf(self, workspace_id, session_id, extension, data, *, max_bytes, timeout_seconds,
                             batches=None, include_hidden_slides=False):
        self.conversions.append((session_id, extension))
        if self.fail_convert is not None:
            raise self.fail_convert
        return b"%PDF-1.7 converted from " + data[:16]

    async def convert_legacy_office(self, workspace_id, session_id, extension, data, *, max_bytes, timeout_seconds):
        self.conversions.append((session_id, extension))
        if self.fail_convert is not None:
            raise self.fail_convert
        return b"PK converted from " + data[:16]

    async def convert_doc_to_docx(self, workspace_id, session_id, data, *, max_bytes, timeout_seconds):
        self.conversions.append((session_id, "doc"))
        if self.fail_convert is not None:
            raise self.fail_convert
        return b"PK converted from " + data[:16]

    async def recalc_xlsx(self, workspace_id, session_id, data, *, max_bytes, timeout_seconds):
        self.conversions.append((session_id, "recalc"))
        if self.fail_convert is not None:
            raise self.fail_convert
        return data

    async def extract_text(self, workspace_id, session_id, extension, data, *, max_bytes, timeout_seconds):
        """默认提取出一段像样的正文；extracted 给了就用它（例如几乎没有字的扫描件），fail_extract 给了就抛。"""
        self.extractions.append((session_id, extension))
        if self.fail_extract is not None:
            raise self.fail_extract
        if self.extracted is not None:
            return self.extracted
        return f"# 从 {extension} 直接提取\n".encode() + "正文内容。".encode() * 20

    async def started(self, workspace_id, session_id):
        """放过附件或写过文件、又没被回收的会话算容器在"""
        key = (workspace_id, session_id)
        return key not in self.recycled and (key in self.outputs or key in self.inputs)

    async def destroy(self, workspace_id, session_id):
        self.destroyed.append((workspace_id, session_id))

    def write_output(self, workspace_id, session_id, name, data: bytes) -> None:
        """name 是工作区路径的写法（相对工作区根）。"""
        self.outputs.setdefault((workspace_id, session_id), {})[name] = data

    def recycle(self, workspace_id, session_id) -> None:
        """空闲回收：容器没了，工作区随之清空。"""
        self.recycled.add((workspace_id, session_id))

    def delivered(self, workspace_id, session_id) -> list[str]:
        """这个会话写过的全部文件的宿主路径（扮演模型 present 了它们）。"""
        return [f"/sessions/{session_id}/{name}" for name in sorted(self.outputs.get((workspace_id, session_id), {}))]
