"""会话沙箱的字节管道：宿主的 DSH 官方执行环境（dsh-environment）经这里连进会话容器里的官方守护进程
（`node /opt/dsh-environment/daemon.js serve --stdio`，沙箱镜像按 deploy/docker/sandbox/dsh 的锁文件装、和宿主同一版）。宿主那一侧见 runtime-host 的
session-environment.mjs：宿主的 ctx.fs、ctx.subprocess（收集模式）都经它，是宿主读写文件、跑命令的唯一的路。

- 容器不在就这时建（ContainerManager.using）：宿主第一次文件操作或命令时才连，只问答的对话不起容器；
- 守护进程的环境变量里放这段会话的技能凭据（容器的环境变量建好就改不了，所以放在守护进程上，它跑的命令照样拿得到）：
  代填的是占位符，其余的是加载过的技能的真值；宿主加载了新的带凭据技能会断开重连，拿到新的一份；
- 先确认镜像里有守护进程、Node 是 24、守护进程和宿主那份是同一个（宿主带来摘要）：明确不满足才回「部署不支持」（4409，
  宿主在日志里提示更新沙箱镜像）；检查本身超时、出错按一时的故障报（1011）：机器忙时一次慢检查不该说成部署不支持；
- 转发与权限复查同流式执行（byte_pipe.py）；管道开着期间持有容器（空闲清扫跳过），宿主闲置一段时间就断开。
"""

import logging
import re
from collections.abc import Callable, Mapping

from ..workpath import SANDBOX
from .backend import SandboxBackend
from .byte_pipe import Peer, relay
from .containers import ContainerManager, SandboxKey
from .contract import SandboxError
from .execution import ExecRequest, run
from .scripts import ACTIVITY_MARKER

log = logging.getLogger(__name__)
DAEMON = "/opt/dsh-environment/daemon.js"
# 明确不支持时退出码是 UNSUPPORTED：没有守护进程、没有 Node、Node 不到 24（守护进程要 ^24.22.3）、给了摘要（$1）而守护进程
# 和它对不上。别的退出码（Node 自己崩了）与超时都按一时的故障算
UNSUPPORTED = 3
DAEMON_CHECK = (f'[ -r {DAEMON} ] && command -v node >/dev/null 2>&1 || exit {UNSUPPORTED}; '
                f'node -e "process.exit(Number(process.versions.node.split(\'.\')[0]) >= 24 ? 0 : {UNSUPPORTED})" || exit $?; '
                f'[ -z "$1" ] || [ "$(sha256sum {DAEMON} | cut -d " " -f 1)" = "$1" ] || exit {UNSUPPORTED}')
DIGEST = re.compile(r"^[0-9a-f]{64}$")
TOUCH = f"touch {ACTIVITY_MARKER} 2>/dev/null || true"
CHECK_TIMEOUT_SECONDS = 15.0
RECHECK_SECONDS = 30.0
BUSY = "执行环境的连接数已满，请稍后再试"


class EnvironmentUnavailable(SandboxError):
    """镜像不带官方守护进程、Node 太旧或守护进程和宿主的不是同一版；宿主据此认定这个部署不能走官方执行环境。"""


class InvalidDigest(SandboxError):
    """宿主带来的守护进程摘要格式不对。"""


class EnvironmentPipes:
    def __init__(self, backend: SandboxBackend, containers: ContainerManager, *, exec_user: str, max_pipes: int,
                 recheck_seconds: float = RECHECK_SECONDS) -> None:
        self._backend = backend
        self._containers = containers
        self._user = exec_user
        self._max = max_pipes
        self._recheck = recheck_seconds
        self._open = 0

    async def relay(self, workspace_id: str, session_id: str, env: Mapping[str, str], peer: Peer,
                    still_allowed: Callable[[], bool] | None = None, *, digest: str | None = None) -> None:
        """起官方守护进程，在 peer 与它之间转发字节，直到任一头关掉，或 still_allowed 不再成立。
        digest：宿主那份守护进程的 sha256（十六进制），给了就要和容器里的一致。"""
        if digest is not None and not DIGEST.match(digest):
            raise InvalidDigest("守护进程摘要格式不对")
        if self._open >= self._max:
            raise SandboxError(BUSY)
        self._open += 1
        try:
            async with self._containers.using(SandboxKey.of(workspace_id, session_id)) as container_id:
                cid = str(container_id)
                check = await run(self._backend, cid, ExecRequest(
                    argv=("sh", "-c", DAEMON_CHECK, "kw", digest or ""), user=self._user, workdir="/",
                    timeout_seconds=CHECK_TIMEOUT_SECONDS, max_output_bytes=1024))
                if check.timed_out or check.exit_code not in (0, UNSUPPORTED):
                    raise SandboxError("执行环境的检查没跑完，请稍后再试")
                if check.exit_code == UNSUPPORTED:
                    raise EnvironmentUnavailable("这个部署的沙箱镜像不支持官方执行环境（或和宿主不是同一版）")
                argv = ["/usr/bin/env", *(f"{name}={value}" for name, value in env.items()),
                        "node", DAEMON, "serve", "--stdio"]
                pipe = await self._backend.pipe(cid, argv, user=self._user, workdir=SANDBOX.root)
                try:
                    await relay(pipe, peer, still_allowed=still_allowed, recheck_seconds=self._recheck,
                                label="执行环境")
                finally:
                    await self._touch(cid)
        finally:
            self._open -= 1

    async def _touch(self, container_id: str) -> None:
        """管道关掉时刷新活动标记：命令经守护进程跑不刷它，不刷的话空闲清扫按建容器的时间算，刚用完就被回收。"""
        try:
            await run(self._backend, container_id, ExecRequest(argv=("sh", "-c", TOUCH), user=self._user, workdir="/",
                                                               timeout_seconds=CHECK_TIMEOUT_SECONDS,
                                                               max_output_bytes=1024))
        except SandboxError:
            log.warning("执行环境管道关闭后没能刷新容器的活动标记")


__all__ = ["DAEMON", "EnvironmentPipes", "EnvironmentUnavailable", "InvalidDigest"]
