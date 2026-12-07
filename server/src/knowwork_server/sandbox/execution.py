"""在容器里跑一条命令：输出上限、超时整组杀进程、调用方取消时同样杀掉。

Docker 与 K8s 都是这样：客户端断开 exec 连接**不会**停掉容器里的进程。所以超时有两道：
- 本进程到点后另起一个 exec，按包装脚本记下的进程组号整组 SIGKILL（比容器内 timeout(1) 更彻底：
  timeout 只杀直接子进程，后台子进程会留下）；
- 包装脚本自带的容器内看门狗在「超时 + 宽限」后同样整组 SIGKILL，业务服务中途退出时也停得下来。
"""

import asyncio
import contextlib
import logging
import math
import secrets
from dataclasses import dataclass

from .backend import ExecHandle, SandboxBackend
from .contract import SandboxError
from .output import CappedOutput
from .scripts import EXEC_WRAPPER, KILL_GROUP

log = logging.getLogger(__name__)

KILL_TIMEOUT_SECONDS = 10.0
DRAIN_SECONDS = 5.0
WATCHDOG_GRACE_SECONDS = 10


@dataclass(frozen=True)
class RawExec:
    exit_code: int
    stdout: bytes
    stderr: bytes
    timed_out: bool
    truncated: bool


@dataclass(frozen=True)
class ExecRequest:
    argv: tuple[str, ...]
    user: str
    workdir: str
    timeout_seconds: float
    max_output_bytes: int


async def _drain(job: asyncio.Future, handle: ExecHandle) -> None:
    """等读输出的那一头收尾；进程被杀后连接本该自己断开，断不开就关掉它。"""
    done, _ = await asyncio.wait({job}, timeout=DRAIN_SECONDS)
    if not done:
        handle.close()
        await asyncio.wait({job}, timeout=DRAIN_SECONDS)
    if job.done() and not job.cancelled():
        job.exception()  # 已按超时处理，读输出那头的错误不再上抛


async def _kill_group(backend: SandboxBackend, container_id: str, user: str, token: str) -> None:
    killer: ExecHandle | None = None
    try:
        killer = await backend.exec(container_id, ["sh", "-c", KILL_GROUP, "kw", token], user=user, workdir="/")
        await asyncio.wait_for(killer.run(lambda _s, _p: None), KILL_TIMEOUT_SECONDS)
    except (SandboxError, TimeoutError):
        log.warning("沙箱命令超时后未能确认已终止")
    finally:
        if killer is not None:
            killer.close()


async def _abort(backend: SandboxBackend, container_id: str, request: ExecRequest, token: str,
                 job: asyncio.Future, handle: ExecHandle) -> None:
    await _kill_group(backend, container_id, request.user, token)
    await _drain(job, handle)


def wrap(token: str, request: ExecRequest) -> list[str]:
    watchdog = math.ceil(request.timeout_seconds) + WATCHDOG_GRACE_SECONDS
    return ["sh", "-c", EXEC_WRAPPER, "kw", token, str(watchdog), *request.argv]


async def run(backend: SandboxBackend, container_id: str, request: ExecRequest) -> RawExec:
    token = secrets.token_hex(12)
    handle = await backend.exec(container_id, wrap(token, request), user=request.user, workdir=request.workdir)
    output = CappedOutput(limit=request.max_output_bytes)
    job = asyncio.ensure_future(handle.run(output))
    timed_out = False
    try:
        await asyncio.wait_for(asyncio.shield(job), request.timeout_seconds)
    except TimeoutError:
        timed_out = True
        await _abort(backend, container_id, request, token, job, handle)
    except asyncio.CancelledError:
        with contextlib.suppress(Exception):
            await asyncio.shield(_abort(backend, container_id, request, token, job, handle))
        raise
    finally:
        handle.close()
    exit_code = await handle.exit_code(settle=timed_out)
    return RawExec(exit_code=exit_code, stdout=bytes(output.stdout), stderr=bytes(output.stderr),
                   timed_out=timed_out, truncated=output.truncated)
