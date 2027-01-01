"""会话沙箱：一会话一个长驻容器，工作区在 /workspace。容器跑在哪由沙箱后端决定（backend.py）：自带 Docker，
别的由扩展提供（providers.py）。

模型用的是宿主里 DSH 官方的 bash、文件工具与 present：它们经宿主的远程执行器回调本包的内部接口（internal_api）
落到会话容器。装配：`build_sandbox(SandboxSettings())` 返回 SandboxModule；没有打开 KNOWWORK_SANDBOX_DOCKER_ENABLED
（也没选扩展提供的 KNOWWORK_SANDBOX_BACKEND）时返回 None，这时 EXECUTION_TOOLS 进每个会话的 deny，模型看不到这些工具。
"""

import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

from .backend import SandboxBackend
from .config import DOCKER, ContainerPosture, SandboxSettings
from .container_sandbox import ContainerSandbox
from .containers import ContainerManager, CreatedHook
from .contract import SessionSandbox
from .docker_backend import DockerBackend
from .docker_engine import DockerEngine
from .docker_host import ClientFactory, client_factory
from .egress import ContainerTokens, EgressEnv
from .environment_pipe import EnvironmentPipes
from .providers import NO_PROVIDERS, Providers, SandboxBackendProvider, provider_of
from .ssh_pipe import SshPipes
from .sweeper import IdleSweeper, LiveCheck, reap_orphans

log = logging.getLogger(__name__)

# 沙箱不建表：容器就是它的状态，按标记找回
SANDBOX_RLS_TABLES: tuple[str, ...] = ()

# 宿主里落到沙箱执行的官方工具（dsh-tool-bash、dsh-tool-fs、dsh-tool-present、dsh-tool-jobs）；没开沙箱时一律收掉
EXECUTION_TOOLS: tuple[str, ...] = ("bash", "read", "read_image", "write", "edit", "present", "job_output", "job_kill", "job_list")


class ConversationRef(Protocol):
    id: str
    workspace_id: str


def sandbox_eraser(sandbox: SessionSandbox) -> Callable[[ConversationRef], Awaitable[None]]:
    """会话删除时删掉容器（连匿名卷）。删不掉就让删除失败（会话留着可重试），不留下无主的工作区。"""

    async def erase(conversation: ConversationRef) -> None:
        await sandbox.destroy(conversation.workspace_id, conversation.id)

    return erase


@dataclass
class SandboxModule:
    sandbox: ContainerSandbox
    containers: ContainerManager
    sweeper: IdleSweeper
    backend: SandboxBackend
    orphan_grace_seconds: float
    max_timeout_seconds: float
    ssh: SshPipes | None = None  # 流式执行（KNOWWORK_SANDBOX_SSH_ENABLED）没打开时为空
    backend_name: str = DOCKER  # KNOWWORK_SANDBOX_BACKEND
    provider: SandboxBackendProvider | None = None  # 后端是扩展提供的时候是它（插件试装也起在它上面）
    egress: EgressEnv | None = None  # 出网代理（KNOWWORK_SANDBOX_EGRESS_PROXY）没配时为空
    environment: EnvironmentPipes | None = None  # 会话沙箱的守护进程管道（宿主读写文件、跑命令的唯一的路）

    def eraser(self) -> Callable[[ConversationRef], Awaitable[None]]:
        return sandbox_eraser(self.sandbox)

    def warmer(self) -> Callable[[ConversationRef], Awaitable[None]]:
        """用户要发带附件的消息前，先把这段对话的容器备好（会话服务的 warm 调）。"""

        async def warm(conversation: ConversationRef) -> None:
            await self.sandbox.prepare(conversation.workspace_id, conversation.id)

        return warm

    def on_created(self, hook: CreatedHook) -> None:
        """新建了容器时回调（工作空间, 会话），主线接附件 restage：容器被回收后工作区是空的。"""
        self.containers.add_created_hook(hook)

    async def reap_orphans(self, is_live: LiveCheck) -> int:
        """删掉会话已不存在的沙箱容器；is_live 由主线提供。默认不定时调用。"""
        return await reap_orphans(self.backend, self.containers, is_live, grace_seconds=self.orphan_grace_seconds)

    def start(self) -> None:
        """服务启动时清扫一次（之后只在创建、连接沙箱时触发）；在事件循环里调用。"""
        self.sweeper.trigger()

    async def aclose(self) -> None:
        await self.sweeper.aclose()
        if self.ssh is not None:
            await self.ssh.aclose()
        await self.backend.aclose()

    @property
    def docker_engine(self) -> DockerEngine | None:
        """后端是 Docker 时它底下的 DockerEngine（插件试装的一次性宿主容器还只会在 Docker 上起）；不是 Docker 时为空。"""
        return self.backend.engine if isinstance(self.backend, DockerBackend) else None


def build_backend(settings: SandboxSettings, *, factory: ClientFactory | None = None,
                  providers: Providers = NO_PROVIDERS) -> SandboxBackend:
    """按 KNOWWORK_SANDBOX_BACKEND 建后端：docker 自带，别的找扩展（没装提供它的扩展时报配置错）。"""
    if settings.backend != DOCKER:
        return provider_of(settings.backend, providers, setting="KNOWWORK_SANDBOX_BACKEND").build(settings)
    factory = factory or client_factory(settings.docker_host, settings.docker_tls_cert_path,
                                        timeout_seconds=settings.http_timeout_seconds)
    engine = DockerEngine(factory, pull_timeout_seconds=settings.pull_timeout_seconds,
                          max_streams=settings.max_concurrent_execs)
    # 每条管道占两个线程：流式执行与官方执行环境的守护进程管道各算各的上限
    return DockerBackend(engine, max_pipes=settings.ssh_max_pipes + settings.environment_max_pipes)


def build_sandbox(settings: SandboxSettings, *, factory: ClientFactory | None = None,
                  backend: SandboxBackend | None = None, providers: Providers = NO_PROVIDERS,
                  egress_key: bytes | None = None) -> SandboxModule | None:
    """egress_key：容器出网口令的签名密钥（由部署主密钥派生）；配了出网代理才用得上。"""
    if not settings.enabled:
        return None
    egress = _egress(settings, egress_key)
    provider = None if settings.backend == DOCKER else provider_of(settings.backend, providers,
                                                                      setting="KNOWWORK_SANDBOX_BACKEND")
    backend = backend or build_backend(settings, factory=factory, providers=providers)
    posture = ContainerPosture.of(settings, egress_ca_pem=egress.ca_pem if egress is not None else "")
    containers = ContainerManager(backend, posture, idle_ttl_seconds=settings.idle_ttl_seconds, egress=egress)
    sweeper = IdleSweeper(backend, containers, default_ttl_seconds=settings.idle_ttl_seconds,
                          min_interval_seconds=settings.sweep_min_interval_seconds)
    containers.on_sweep = sweeper.trigger  # 创建、连接沙箱时在后台触发清扫
    sandbox = ContainerSandbox(backend, containers, user=settings.exec_user,
                               max_input_bytes=settings.max_input_bytes, max_write_bytes=settings.max_write_bytes,
                               max_timeout_seconds=settings.exec_max_timeout_seconds,
                               max_preview_input_bytes=settings.preview_input_limit)
    ssh = SshPipes(backend, containers, exec_user=settings.exec_user, max_pipes=settings.ssh_max_pipes) \
        if settings.ssh_enabled else None
    environment = EnvironmentPipes(backend, containers, exec_user=settings.exec_user,
                                   max_pipes=settings.environment_max_pipes)
    return SandboxModule(sandbox=sandbox, containers=containers, sweeper=sweeper, backend=backend, egress=egress,
                         environment=environment,
                         orphan_grace_seconds=settings.orphan_grace_seconds,
                         max_timeout_seconds=settings.exec_max_timeout_seconds, ssh=ssh,
                         backend_name=settings.backend, provider=provider)


def _egress(settings: SandboxSettings, key: bytes | None) -> EgressEnv | None:
    if not settings.egress_proxy:
        return None
    if key is None:
        raise ValueError("配了出网代理，装配沙箱时要给出网口令的签名密钥")
    try:
        ca_pem = Path(settings.egress_ca_file).read_text(encoding="ascii").strip()
    except (OSError, UnicodeDecodeError) as error:
        raise ValueError(f"读不到出网 CA 证书 KNOWWORK_SANDBOX_EGRESS_CA_FILE：{error}") from error
    if "BEGIN CERTIFICATE" not in ca_pem or "PRIVATE KEY" in ca_pem:
        raise ValueError("KNOWWORK_SANDBOX_EGRESS_CA_FILE 要是只含证书的 PEM（不能带私钥，私钥只给代理）")
    return EgressEnv(proxy=settings.egress_proxy, ca_pem=ca_pem, tokens=ContainerTokens(key))


__all__ = ["EXECUTION_TOOLS", "SANDBOX_RLS_TABLES", "Providers", "SandboxBackendProvider", "SandboxModule",
           "SandboxSettings", "build_backend", "build_sandbox", "sandbox_eraser"]
