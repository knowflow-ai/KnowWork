"""流式执行的字节管道：宿主的 ssh 客户端经这里连进会话容器里的 `sshd -i`。

宿主用 DSH 官方的 SSH 执行环境（dsh-ssh 与配套的子进程提供方）跑执行中要来回通话的能力：PTC 的 fd 7 控制管道、
终端、stdin/stdout 管道。这里只做最底下那一段传输：
- 只转发字节，不分帧、不看内容。SSH 自己做多路复用与流控，程序的每条流在 SSH 里各占一条通道，官方辅助程序
  再用 TLS-PSK 认证两端；业务服务看不到也改不了里面的内容（技能环境变量因此只在收集模式的 exec 里注入）；
- 连之前把这次的临时公钥装进容器：宿主为每个执行环境现生成一对，公钥随握手带来。登录账号与 exec 的执行账号
  一致（root 或 uid 1000），两条路径建的文件属主才不打架；
- 管道开着期间持有容器的 using()：空闲清扫跳过正在用的容器；
- 握手时判过一次权限，开着期间每 30 秒再判一次（still_allowed），被移出空间就断开，同 HTTP 接口「权限收回立即生效」；
- 一头断了另一头跟着断：宿主断开就关 sshd 的 stdin，sshd 退出后官方辅助程序（它的子进程）按租约清掉它管的进程。
转发本身（双向搬字节、权限复查）在 byte_pipe.py，和官方执行环境的守护进程管道共用。
"""

import logging
import re
from collections.abc import Callable
from dataclasses import dataclass

from .backend import Pipe, SandboxBackend
from .byte_pipe import Peer, relay
from .containers import ContainerManager, SandboxKey
from .contract import SandboxError
from .execution import ExecRequest, RawExec, run
from .scripts import SSH_AUTHORIZE, SSH_IDENTITY, SSHD_ARGV

log = logging.getLogger(__name__)

# ed25519 公钥：类型名加 51 字节密钥块的 base64（68 个字符，不带补位）
PUBLIC_KEY = re.compile(r"^ssh-ed25519 [A-Za-z0-9+/]{68}$")
ACCOUNT = re.compile(r"^[a-z_][a-z0-9_-]{0,31}$")
SCRIPT_TIMEOUT_SECONDS = 15.0
RECHECK_SECONDS = 30.0


class SshUnavailable(SandboxError):
    """镜像不带 sshd、主机密钥或执行账号；宿主据此认定这个部署不能流式执行。"""


class InvalidKey(SandboxError):
    """宿主带来的公钥格式不对。"""


UNAVAILABLE = "这个部署的沙箱镜像不支持流式执行"
BUSY = "流式执行的连接数已满，请稍后再试"


@dataclass(frozen=True)
class SshIdentity:
    user: str  # 登录账号名
    host_key: str  # 本容器的主机公钥（类型 + base64）


class SshPipes:
    def __init__(self, backend: SandboxBackend, containers: ContainerManager, *, exec_user: str, max_pipes: int,
                 recheck_seconds: float = RECHECK_SECONDS) -> None:
        self._backend = backend
        self._recheck = recheck_seconds
        self._containers = containers
        self._account = exec_user.partition(":")[0]  # root，或 uid（getent 按 uid 也查得到名字）
        self._max = max_pipes
        self._open = 0

    async def aclose(self) -> None:
        """管道的线程与连接归后端管，这里没有要收的。"""

    async def identity(self, workspace_id: str, session_id: str) -> SshIdentity:
        """登录账号与主机公钥（宿主写进 known_hosts）；容器没有就建。"""
        async with self._containers.using(SandboxKey.of(workspace_id, session_id)) as container_id:
            return await self._identity(str(container_id))

    async def relay(self, workspace_id: str, session_id: str, public_key: str, peer: Peer,
                    still_allowed: Callable[[], bool] | None = None) -> None:
        """装好公钥、起 `sshd -i`，在 peer 与 sshd 之间转发字节，直到任一头关掉，或 still_allowed 不再成立。"""
        if not PUBLIC_KEY.match(public_key):
            raise InvalidKey("公钥格式不对")
        if self._open >= self._max:
            raise SandboxError(BUSY)
        self._open += 1
        try:
            async with self._containers.using(SandboxKey.of(workspace_id, session_id)) as container_id:
                cid = str(container_id)
                identity = await self._identity(cid)
                if (await self._as_root(cid, SSH_AUTHORIZE, [identity.user, public_key])).exit_code != 0:
                    raise SandboxError("流式执行准备失败")
                pipe = await self._backend.pipe(cid, list(SSHD_ARGV), user="root", workdir="/")
                await self._pump(pipe, peer, still_allowed)
        finally:
            self._open -= 1

    async def _identity(self, container_id: str) -> SshIdentity:
        result = await self._as_root(container_id, SSH_IDENTITY, [self._account])
        if result.exit_code in (3, 4):
            raise SshUnavailable(UNAVAILABLE)
        lines = result.stdout.decode("utf-8", errors="replace").splitlines()
        if result.exit_code != 0 or len(lines) < 2 or not ACCOUNT.match(lines[0]) or not PUBLIC_KEY.match(lines[1]):
            log.warning("沙箱容器里的 SSH 身份读不出来（退出码 %s）", result.exit_code)
            raise SshUnavailable(UNAVAILABLE)
        return SshIdentity(user=lines[0], host_key=lines[1])

    async def _as_root(self, container_id: str, script: str, args: list[str]) -> RawExec:
        # 装公钥要写 /etc/ssh，sshd -i 要 root 才能做权限分离，所以这两步固定用 root（不受 exec_user 影响）
        request = ExecRequest(argv=("sh", "-c", script, "kw", *args), user="root", workdir="/",
                              timeout_seconds=SCRIPT_TIMEOUT_SECONDS, max_output_bytes=8192)
        return await run(self._backend, container_id, request)

    async def _pump(self, pipe: Pipe, peer: Peer, still_allowed: Callable[[], bool] | None = None) -> None:
        await relay(pipe, peer, still_allowed=still_allowed, recheck_seconds=self._recheck, label="流式执行")


__all__ = ["PUBLIC_KEY", "InvalidKey", "Peer", "SshIdentity", "SshPipes", "SshUnavailable"]
