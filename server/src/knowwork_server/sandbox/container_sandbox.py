"""SessionSandbox 的长驻容器实现（容器跑在 Docker 还是 K8s 上由沙箱后端决定）。

执行身份：容器的 PID 1 以 root 运行，命令与文件操作默认也是 root（exec_user 可改成 uid[:gid]，
单次调用也可指定 user，例如镜像里保留的 uid 1000）。一个沙箱只属于一个会话，容器里没有第二个需要内核替它
隔开的账号；跨会话、跨租户与宿主机的隔离在容器边界，不靠工作目录的文件权限。

- 宿主（模型的 bash 与文件工具、present）读写文件、跑命令不经这里，经守护进程管道（environment_pipe.py）；
- 收产物等经 exec 在容器里跑（带执行账号、超时与活动标记）；这组脚本各后端共用；
- 写入内容（附件、工作流与 Office 写回）经后端的「放 tar」放进去（Docker 用 archive 接口：docker-py 接管的 exec
  连接在 TLS 上没法可靠地半关闭写端，stdin 送不完整；K8s 经 exec 按字节数送 tar）。tar 以 root 身份展开，
  与默认执行账号相同，不改变权限口径；写之前先用 exec 以执行账号确认目标可写；
- 产物是模型用 present 交付的文件，只收普通文件（最后一级不跟随符号链接）。
"""

import asyncio
import logging
import posixpath
import re
import secrets
from contextlib import suppress

from ..byte_ranges import ByteRange, FilePart
from ..workpath import INPUT, ROOT, SANDBOX, WorkPath, check_name, writable
from . import pdf_batches
from .backend import SandboxBackend
from .containers import ContainerManager, SandboxKey
from .contract import (
    ExecResult,
    PdfBatches,
    SandboxConversionFailed,
    SandboxError,
    SandboxFile,
    SandboxFileError,
    SandboxNotStarted,
    SandboxTooLarge,
)
from .execution import ExecRequest, RawExec, run
from .scripts import (
    CONVERT_OFFICE,
    EXTRACT_TEXT,
    FILE_ERRORS,
    PREPARE_WRITE,
    READ_DELIVERED,
    READ_PDF_RANGE,
    RECALC_XLSX,
)
from .tarball import Entry, build

INTERNAL_TIMEOUT_SECONDS = 30.0
LIST_OUTPUT_BYTES = 1024 * 1024
MAX_EXEC_OUTPUT = 16 * 1024 * 1024
NOT_STARTED = "这个会话还没有沙箱"
# 沙箱镜像里原生 LibreOffice 的封装脚本（见 deploy/docker/sandbox.Dockerfile，照搬 KnowFlow）
SOFFICE = "/opt/knowwork/office/soffice.py"
RECALC = "/opt/knowwork/office/recalc.py"
CONVERTIBLE = frozenset({"doc", "docx", "odt", "rtf", "ppt", "pptx", "odp"})
EXTRACTABLE = frozenset({"pdf", "docx", "pptx"})


def _env_argv(env: dict[str, str] | None, command: list[str]) -> list[str]:
    """环境变量经 env(1) 带进去：Docker 的 exec 接口按调用给环境变量，但 docker-py 的低层封装没有暴露。"""
    if not env:
        return command
    for key, value in env.items():
        if not key or "=" in key or "\x00" in key or "\x00" in value:
            raise SandboxError("环境变量不合法")
    return ["env", *(f"{key}={value}" for key, value in env.items()), *command]


# 文件脚本的退出码 → 给远程文件系统用的错误码（宿主据此换成 DSH 的 FsError 码，不去解析提示语）
FILE_ERROR_CODES = {3: "not_found", 4: "is_directory", 5: "not_regular_file", 6: "permission_denied",
                    7: "permission_denied", 9: "too_large"}


def _file_error(result: RawExec) -> SandboxError:
    if result.exit_code == 9:
        return SandboxTooLarge(FILE_ERRORS[9])
    return SandboxFileError(FILE_ERRORS.get(result.exit_code, "文件操作失败"),
                            FILE_ERROR_CODES.get(result.exit_code, "io_error"))


def owner_of(user: str) -> tuple[int, int]:
    """放 tar 写入的文件属主跟执行账号一致：root 为 0:0，数字账号按 uid[:gid]。"""
    if user == "root":
        return 0, 0
    uid, _, gid = user.partition(":")
    return int(uid), int(gid or uid)


def _check_command(command: list[str]) -> None:
    if not command or any(not isinstance(arg, str) or "\x00" in arg for arg in command):
        raise SandboxError("命令不合法")


class ContainerSandbox:
    def __init__(self, backend: SandboxBackend, containers: ContainerManager, *, user: str, max_input_bytes: int,
                 max_write_bytes: int, max_timeout_seconds: float, max_preview_input_bytes: int | None = None) -> None:
        self._backend = backend
        self._containers = containers
        self._user = user
        self._owner = owner_of(user)
        self._max_input = max_input_bytes
        self._max_preview_input = max_preview_input_bytes or max_input_bytes
        self._max_write = max_write_bytes
        self._max_timeout = max_timeout_seconds

    @property
    def max_write_bytes(self) -> int:
        return self._max_write

    async def _run(self, container_id: str, argv: list[str], *, timeout: float = INTERNAL_TIMEOUT_SECONDS,
                   cap: int = LIST_OUTPUT_BYTES, workdir: str = SANDBOX.root, user: str | None = None) -> RawExec:
        request = ExecRequest(argv=tuple(argv), user=user or self._user, workdir=workdir, timeout_seconds=timeout,
                              max_output_bytes=cap)
        return await run(self._backend, container_id, request)

    async def _script(self, workspace_id: str, session_id: str, script: str, args: list[str], *,
                      create: bool = True, cap: int = LIST_OUTPUT_BYTES) -> RawExec | None:
        async with self._containers.using(SandboxKey.of(workspace_id, session_id), create=create) as container_id:
            if container_id is None:
                return None
            return await self._run(container_id, ["sh", "-c", script, "kw", *args], cap=cap)

    # -- 合同 ---------------------------------------------------------------

    async def prepare(self, workspace_id: str, session_id: str) -> None:
        """把会话容器备好（不在就新建、停了就启动，新建时照常重放附件），别的不做。用户在输入框里加了附件就预热：
        容器空闲 30 分钟会被回收，发送时现建、现重放要多等一两秒。"""
        async with self._containers.using(SandboxKey.of(workspace_id, session_id)):
            pass

    async def put_input(self, workspace_id: str, session_id: str, name: str, data: bytes) -> SandboxFile:
        check_name(name)
        if len(data) > self._max_input:
            raise SandboxTooLarge(f"附件 {name} 超出沙箱单文件上限")
        uid, gid = self._owner
        # 0444：附件由系统放入，约定只读（root 不受文件权限约束，这不是隔离手段）
        tar = build([Entry(SANDBOX.at(INPUT.child(name)).lstrip("/"), uid, gid, 0o444, data)])
        async with self._containers.using(SandboxKey.of(workspace_id, session_id)) as container_id:
            await self._backend.put_archive(str(container_id), "/", tar)
        return SandboxFile(name=name, size=len(data))

    async def read_delivered(self, workspace_id: str, session_id: str, path: WorkPath, *, max_bytes: int) -> bytes:
        """读一个交付的文件（模型用 present 声明的）：工作区里的普通文件，最后一级不跟随符号链接。"""
        target = SANDBOX.at(path)
        if max_bytes <= 0:
            raise SandboxTooLarge(FILE_ERRORS[9])
        result = await self._script(workspace_id, session_id, READ_DELIVERED, [target, str(max_bytes)], create=False,
                                    cap=max_bytes)
        if result is None:
            raise SandboxNotStarted(NOT_STARTED)
        if result.exit_code != 0:
            raise _file_error(result)
        if result.truncated:
            raise SandboxTooLarge(FILE_ERRORS[9])
        return result.stdout

    async def read_pdf_range(self, workspace_id: str, session_id: str, path: WorkPath, span: ByteRange, *,
                             max_bytes: int, max_pdf_bytes: int, timeout_seconds: float) -> FilePart:
        ext = path.name.rsplit(".", 1)[-1].lower()
        if ext != "pdf" and ext not in CONVERTIBLE:
            raise SandboxError("这种文件不能转换成 PDF")
        limit = max_bytes if ext == "pdf" else min(max_bytes, self._max_preview_input)
        cap = max_bytes if ext == "pdf" else max_pdf_bytes
        if span.start >= 0 and span.stop is not None:
            cap = min(cap, max(0, span.stop - span.start))
        args = ["python3", "-I", "-c", READ_PDF_RANGE, SANDBOX.at(path), ext, SOFFICE, str(span.start),
                str(span.stop if span.stop is not None else -1), str(limit), str(max_pdf_bytes), str(int(timeout_seconds))]
        async with self._containers.using(SandboxKey.of(workspace_id, session_id), create=False) as container_id:
            if container_id is None:
                raise SandboxNotStarted(NOT_STARTED)
            result = await self._run(container_id, args, cap=cap + 128, timeout=timeout_seconds)
        if result.timed_out:
            raise SandboxError("文档预览超时")
        if result.exit_code == 10:
            raise SandboxConversionFailed("文档转换失败，请下载原件查看")
        if result.exit_code == 11:
            raise SandboxError("沙箱内存不足，请让管理员调高沙箱内存上限")
        if result.exit_code == 12:
            raise SandboxError("文件已变更，请重新打开")
        if result.exit_code:
            raise _file_error(result)
        header, _, data = result.stdout.partition(b"\n")
        match = re.fullmatch(rb"([0-9]{1,18}) ([a-f0-9]{64})", header)
        if not match or result.truncated:
            raise SandboxError("预览文件读取不完整")
        size = int(match[1])
        start, end = span.bounds(size)
        if size > (max_bytes if ext == "pdf" else max_pdf_bytes) or len(data) != end - start:
            raise SandboxError("预览文件大小不符")
        return FilePart(data, start, size, match[2].decode("ascii"))

    async def exec(self, workspace_id: str, session_id: str, command: list[str], *, timeout_seconds: float,
                   max_output_bytes: int, user: str | None = None, workdir: WorkPath = ROOT,
                   env: dict[str, str] | None = None) -> ExecResult:
        """user 留空用配置的执行账号（默认 root）；可按调用指定，例如 "1000:1000"。workdir 是工作区里的目录。"""
        command = _env_argv(env, command)
        _check_command(command)
        if not 0 < timeout_seconds <= self._max_timeout:
            raise SandboxError(f"超时时间须在 0 到 {self._max_timeout:g} 秒之间")
        if not 0 < max_output_bytes <= MAX_EXEC_OUTPUT:
            raise SandboxError("输出上限不合法")
        if user is not None and (not isinstance(user, str) or not user.strip() or "\x00" in user):
            raise SandboxError("执行账号不合法")
        async with self._containers.using(SandboxKey.of(workspace_id, session_id)) as container_id:
            result = await self._run(str(container_id), list(command), timeout=timeout_seconds,
                                     cap=max_output_bytes, user=user, workdir=SANDBOX.at(workdir))
        return ExecResult(exit_code=result.exit_code, stdout=result.stdout.decode("utf-8", errors="replace"),
                          stderr=result.stderr.decode("utf-8", errors="replace"), timed_out=result.timed_out,
                          truncated=result.truncated)

    async def convert_to_pdf(self, workspace_id: str, session_id: str, extension: str, data: bytes, *,
                             max_bytes: int, timeout_seconds: float, batches: PdfBatches | None = None,
                             include_hidden_slides: bool = False) -> bytes:
        if extension not in CONVERTIBLE:
            raise SandboxError("这种文件不能转换成 PDF")
        return await self._convert(workspace_id, session_id, data, extension, "pdf", b"%PDF-",
                                   max_bytes=max_bytes, timeout_seconds=timeout_seconds, batches=batches,
                                   include_hidden_slides=include_hidden_slides and extension in {"ppt", "pptx"})

    async def convert_doc_to_docx(self, workspace_id: str, session_id: str, data: bytes, *, max_bytes: int,
                                  timeout_seconds: float) -> bytes:
        return await self.convert_legacy_office(workspace_id, session_id, "doc", data,
                                                max_bytes=max_bytes, timeout_seconds=timeout_seconds)

    async def convert_svg_to_png(self, workspace_id: str, session_id: str, data: bytes, *,
                                 max_bytes: int, timeout_seconds: float) -> bytes:
        """静态 SVG 交给沙箱内的 LibreOffice Draw 转换，沿用独立临时目录及大小和超时约束。"""
        return await self._convert(workspace_id, session_id, data, "svg", "png", b"\x89PNG\r\n\x1a\n",
                                   max_bytes=max_bytes, timeout_seconds=timeout_seconds)

    async def convert_legacy_office(self, workspace_id: str, session_id: str, extension: str, data: bytes, *,
                                    max_bytes: int, timeout_seconds: float) -> bytes:
        if extension not in {"doc", "xls", "ppt"}:
            raise SandboxError("不支持这种旧版 Office 格式")
        return await self._convert(workspace_id, session_id, data, extension, extension + "x", b"PK",
                                   max_bytes=max_bytes, timeout_seconds=timeout_seconds)

    async def _convert(self, workspace_id: str, session_id: str, data: bytes, source: str, target: str,
                       magic: bytes, *, max_bytes: int, timeout_seconds: float, batches: PdfBatches | None = None,
                       include_hidden_slides: bool = False) -> bytes:
        if len(data) > self._max_preview_input:
            raise SandboxTooLarge("文件超出转换上限")
        directory = f"/tmp/kw-convert-{secrets.token_hex(8)}"
        tar = await asyncio.to_thread(build, [Entry(f"{directory.lstrip('/')}/in.{source}", 0, 0, 0o600, data)])
        async with self._containers.using(SandboxKey.of(workspace_id, session_id)) as container_id:
            container = str(container_id)
            await self._backend.put_archive(container, "/", tar)
            del tar
            cleaned = False
            try:
                if batches and source == "pptx" and batches.pages > 0:
                    deadline = asyncio.get_running_loop().time() + timeout_seconds
                    try:
                        return await pdf_batches.convert(self._backend, container, directory, batches,
                                                         max_bytes, timeout_seconds, include_hidden_slides)
                    except (SandboxError, OSError) as error:
                        # 分批与整份转换共用一次总预算，避免挂起的转换再等完整的超时时间。
                        timeout_seconds = deadline - asyncio.get_running_loop().time()
                        if timeout_seconds <= 0:
                            raise SandboxError("文档转换超时") from error
                        logging.getLogger(__name__).warning("分批导出不可用，改用整份转换：%s", error)
                if include_hidden_slides:
                    target = "pdf:impress_pdf_Export:" + pdf_batches.HIDDEN_SLIDES
                args = ["sh", "-c", CONVERT_OFFICE, "kw", directory, SOFFICE, source, str(max_bytes), target,
                        str(max(1, int(timeout_seconds)))]
                result = await self._run(container, args, timeout=timeout_seconds, cap=max_bytes, workdir="/", user="root")
                cleaned = not result.timed_out
                return self._conversion_result(result, magic)
            finally:
                if not cleaned:
                    with suppress(SandboxError):
                        await self._run(container, ["rm", "-rf", "--", directory], workdir="/", user="root")

    @staticmethod
    def _conversion_result(result: RawExec, magic: bytes) -> bytes:
        if result.timed_out:
            raise SandboxError("文档转换超时")
        if result.exit_code == 9 or result.truncated:
            raise SandboxTooLarge("转换出的文件超出上限")
        if result.exit_code == 11:
            raise SandboxError("沙箱内存不足，文档转换被系统终止，请让管理员调高沙箱内存上限")
        if result.exit_code != 0 or not result.stdout.startswith(magic):
            detail = result.stderr.decode("utf-8", errors="replace")[-300:]
            raise SandboxConversionFailed(f"文档转换失败（{detail.strip() or '没有输出'}）")
        return result.stdout

    async def recalc_xlsx(self, workspace_id: str, session_id: str, data: bytes, *, max_bytes: int,
                          timeout_seconds: float) -> bytes:
        """用 LibreOffice 重算一份 xlsx 里的公式，返回重算后的文件（知识库解析表格前用：没有缓存值的公式算出来）。
        和转 PDF 一样放在容器的私有临时目录里，算完即删。引用了别的文件（外部链接）的不算：重算会把那些格子变成
        #NAME?，比留着缓存值更糟。"""
        if len(data) > self._max_input:
            raise SandboxTooLarge("文件超出重算上限")
        directory = f"/tmp/kw-recalc-{secrets.token_hex(8)}"
        tar = build([Entry(f"{directory.lstrip('/')}/in.xlsx", 0, 0, 0o600, data)])
        async with self._containers.using(SandboxKey.of(workspace_id, session_id)) as container_id:
            await self._backend.put_archive(str(container_id), "/", tar)
            result = await self._run(str(container_id), ["sh", "-c", RECALC_XLSX, "kw", directory, RECALC,
                                                         str(max(1, int(timeout_seconds) - 5)), str(max_bytes)],
                                     timeout=timeout_seconds, cap=max_bytes, workdir="/", user="root")
        if result.timed_out:
            raise SandboxError("公式重算超时")
        if result.exit_code == 9 or result.truncated:
            raise SandboxTooLarge("重算后的文件超出上限")
        if result.exit_code == 11:
            raise SandboxError("沙箱内存不足，公式重算被系统终止，请让管理员调高沙箱内存上限")
        if result.exit_code != 0 or not result.stdout.startswith(b"PK"):
            detail = result.stderr.decode("utf-8", errors="replace")[-300:]
            raise SandboxError(f"公式重算失败（{detail.strip() or '没有输出'}）")
        return result.stdout

    async def extract_text(self, workspace_id: str, session_id: str, extension: str, data: bytes, *,
                           max_bytes: int, timeout_seconds: float) -> bytes:
        """不经版面模型直接提取文字（会话附件用：一两秒就好）。和格式转换一样放在容器的私有临时目录里，提取完即删；
        外来文档的解析风险留在断网、无凭证的沙箱里。"""
        if extension not in EXTRACTABLE:
            raise SandboxError("这种文件不能直接提取文字")
        if len(data) > self._max_input:
            raise SandboxTooLarge("文件超出提取上限")
        directory = f"/tmp/kw-extract-{secrets.token_hex(8)}"
        tar = build([Entry(f"{directory.lstrip('/')}/in.{extension}", 0, 0, 0o600, data)])
        async with self._containers.using(SandboxKey.of(workspace_id, session_id)) as container_id:
            await self._backend.put_archive(str(container_id), "/", tar)
            result = await self._run(str(container_id), ["sh", "-c", EXTRACT_TEXT, "kw", directory, extension,
                                                         str(max_bytes)],
                                     timeout=timeout_seconds, cap=max_bytes, workdir="/", user="root")
        if result.timed_out:
            raise SandboxError("文字提取超时")
        if result.exit_code == 9 or result.truncated:
            raise SandboxTooLarge("提取出的文字超出上限")
        if result.exit_code == 11:
            raise SandboxError("沙箱内存不足，文字提取被系统终止，请让管理员调高沙箱内存上限")
        if result.exit_code != 0:
            detail = result.stderr.decode("utf-8", errors="replace")[-300:]
            raise SandboxConversionFailed(f"文字提取失败（{detail.strip() or '没有输出'}）")
        return result.stdout

    async def started(self, workspace_id: str, session_id: str) -> bool:
        async with self._containers.using(SandboxKey.of(workspace_id, session_id), create=False) as container_id:
            return container_id is not None

    async def destroy(self, workspace_id: str, session_id: str) -> None:
        await self._containers.destroy(SandboxKey.of(workspace_id, session_id))

    # -- 工作区文件（工作流、Office 写回用） ------------------------------------

    async def write_file(self, workspace_id: str, session_id: str, path: WorkPath, data: bytes) -> int:
        await self._write(workspace_id, session_id, path, data, create=True)
        return len(data)

    async def write_back(self, workspace_id: str, session_id: str, path: WorkPath, data: bytes) -> bool:
        return await self._write(workspace_id, session_id, path, data, create=False)

    async def _write(self, workspace_id: str, session_id: str, path: WorkPath, data: bytes, *,
                     create: bool) -> bool:
        target = SANDBOX.at(writable(path))
        if len(data) > self._max_write:
            raise SandboxTooLarge("写入内容超出上限")
        parent, name = posixpath.split(target)
        uid, gid = self._owner
        tar = build([Entry(name, uid, gid, 0o644, data)])
        async with self._containers.using(SandboxKey.of(workspace_id, session_id), create=create) as container_id:
            if container_id is None:
                return False
            prepared = await self._run(str(container_id), ["sh", "-c", PREPARE_WRITE, "kw", target])
            if prepared.exit_code != 0:
                raise _file_error(prepared)
            await self._backend.put_archive(str(container_id), parent, tar)
        return True
