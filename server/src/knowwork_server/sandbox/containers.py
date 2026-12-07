"""一会话一个长驻容器：按需创建、按 label 找回、停了就拉起、
配置变了重建、销毁时连匿名卷一起删。

找回、新建、收养、重建这套做法写在通用的 ManagedContainers 里，容器长什么样由「容器规格」（ContainerSpec）给：
沙箱是 SandboxSpec（一会话一个），扩展里的长驻容器（例如一人一个的 Office 编辑器）传自己的规格，同一套逻辑只写一次。
规格给的是中立的容器描述（backend.ContainerConfig），跑在 Docker 还是 K8s 上由沙箱后端决定，这里不管。

- 工作区不挂卷，就在容器自己的文件系统里（容器被删后之前的文件不保留）。容器被空闲清扫或配置变更删掉后，下一次使用会新建一个空的；新建时调用 on_created 钩子，
  主线把它接到附件的 restage 上，把已就绪的附件重新放进去。产物在每轮结束时已收走，不受影响。
- 容器名由（工作空间, 会话）的摘要确定，同一会话不管哪个进程来找都落到同一个名字上；找到同名容器时再核对
  label，不是我们为这个会话建的就拒绝，不收养。
- 业务服务与 worker 是两个进程，各有各的锁：同一会话几乎同时来建（上传附件时放原件、解析任务转 .doc）时，后到的
  那边后端报同名冲突，这时按名字找回另一边刚建的接着用，不报错让调用方退避重试（2026-11-06 一份 .doc 因此多等了 30 秒）。
"""

import asyncio
import contextlib
import hashlib
import logging
import re
import weakref
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping
from dataclasses import dataclass
from typing import Protocol

from ..workpath import SANDBOX, host_mount
from .backend import ContainerConfig, Instance, InstanceConflict, SandboxBackend, State
from .config import ContainerPosture
from .contract import SandboxError
from .egress import INSTALL_CA, EgressEnv
from .execution import ExecRequest, run
from .scripts import ENTRYPOINT, ENTRYPOINT_SSH

log = logging.getLogger(__name__)

LABEL_COMPONENT = "io.knowwork.component"  # 归属标记：清扫只碰带它的容器，与其他业务共用 daemon 也不误删
LABEL_WORKSPACE = "io.knowwork.workspace"
LABEL_SESSION = "io.knowwork.session"
LABEL_POSTURE = "io.knowwork.posture"
LABEL_IDLE_TTL = "io.knowwork.idle-ttl-seconds"
COMPONENT = "sandbox"
ID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$")
CONFLICT = "沙箱环境冲突，请联系管理员"
# CapDrop ALL 之后加回的能力：以 root 运行的装包工具要写镜像里的
# 目录、改属主（CHOWN/DAC_OVERRIDE/FOWNER/FSETID），apt、pip 解包时会降权（SETUID/SETGID），KILL 用来停自己的子进程。
# NET_RAW、NET_BIND_SERVICE、MKNOD、SYS_CHROOT、AUDIT_WRITE、SETPCAP、SETFCAP 不加回。
CAPABILITIES = ("CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID", "SETGID", "SETUID", "KILL")
# 打开流式执行时多加 SYS_CHROOT：sshd 的权限分离必须 chroot 到 /run/sshd，没有开关能关
# （不加时 sshd 在 preauth 阶段报 chroot Operation not permitted 断开）。no-new-privileges 下靠 setuid 程序
# 提权的路子走不通；执行账号是 uid 1000 时普通进程本来就拿不到能力。
SSH_CAPABILITIES = ("SYS_CHROOT",)
START_READY_SECONDS = 15.0
START_READY_POLL = 0.05
STARTUP_SECONDS = 20.0  # 起来后的准备命令（装出网 CA）最多等多久

CreatedHook = Callable[[str, str], Awaitable[object]]


class ContainerSpec[K](Protocol):
    """一类长驻容器长什么样：名字、归属标记、容器描述，和写在标记上的配置摘要（对不上就重建）。"""

    @property
    def noun(self) -> str: ...  # 给人看的提示里怎么称呼它（「沙箱」「编辑器」）

    @property
    def image(self) -> str: ...

    @property
    def digest(self) -> str: ...

    def name(self, key: K) -> str: ...

    def labels(self, key: K) -> dict[str, str]: ...

    def config(self, key: K) -> ContainerConfig: ...

    # 可选：容器跑起来以后、交出去之前以 root 跑一次的命令（argv），没有就不跑
    @property
    def startup(self) -> tuple[str, ...] | None: ...


@dataclass(frozen=True)
class SandboxKey:
    workspace_id: str
    session_id: str

    @classmethod
    def of(cls, workspace_id: str, session_id: str) -> "SandboxKey":
        if not (isinstance(workspace_id, str) and ID_PATTERN.match(workspace_id)
                and isinstance(session_id, str) and ID_PATTERN.match(session_id)):
            raise SandboxError("会话标识不合法")
        return cls(workspace_id, session_id)

    @classmethod
    def from_labels(cls, labels: Mapping[str, str] | None) -> "SandboxKey | None":
        labels = labels or {}
        try:
            return cls.of(labels.get(LABEL_WORKSPACE, ""), labels.get(LABEL_SESSION, ""))
        except SandboxError:
            return None

    @property
    def name(self) -> str:
        digest = hashlib.sha256(f"{self.workspace_id}\x00{self.session_id}".encode()).hexdigest()[:32]
        return f"kw-sbx-{digest}"

    def labels(self) -> dict[str, str]:
        return {LABEL_COMPONENT: COMPONENT, LABEL_WORKSPACE: self.workspace_id, LABEL_SESSION: self.session_id}

    def owns(self, labels: Mapping[str, str] | None) -> bool:
        labels = labels or {}
        return all(labels.get(key) == value for key, value in self.labels().items())


def container_config(key: SandboxKey, posture: ContainerPosture, *, idle_ttl_seconds: int,
                     egress: EgressEnv | None = None) -> ContainerConfig:
    """会话沙箱的容器描述。egress：出网代理（HTTP(S)_PROXY 带这个容器的口令、出网 CA），见 sandbox/egress。"""
    egress_env = egress.env(key.workspace_id, key.session_id) if egress is not None else {}
    return ContainerConfig(
        image=posture.image,
        labels={**key.labels(), LABEL_POSTURE: posture.digest, LABEL_IDLE_TTL: str(idle_ttl_seconds)},
        memory_bytes=posture.memory_bytes, nano_cpus=posture.nano_cpus, pids_limit=posture.pids_limit,
        env={"LANG": "C.UTF-8", "PYTHONUNBUFFERED": "1", "KW_SESSION_ROOT": host_mount(key.session_id).root,
             **egress_env},
        entrypoint=tuple(ENTRYPOINT_SSH if posture.ssh else ENTRYPOINT),
        # PID 1 固定 uid 0：入口要在 /var/lib 下建活动标记；镜像最后一行是非 root USER 时也照样成立
        user="0", workdir=SANDBOX.root,
        capabilities=(*CAPABILITIES, *(SSH_CAPABILITIES if posture.ssh else ())),
        # 入口是不调 wait() 的 sleep；没有 init（tini）在前面，后台进程退出后成僵尸，久了占满进程数上限
        init=True,
        internet=posture.network_mode == "bridge", runtime=posture.runtime, egress_network=posture.egress_network,
        # 工作区要在停了再起之后还在（K8s 挂起只留卷）
        keep=(SANDBOX.root,),
    )


@dataclass(frozen=True)
class SandboxSpec:
    """会话沙箱：一会话一个，描述见 container_config。"""

    posture: ContainerPosture
    idle_ttl_seconds: int
    noun: str = "沙箱"
    egress: EgressEnv | None = None

    @property
    def startup(self) -> tuple[str, ...] | None:
        """容器跑起来以后、交出去之前以 root 跑一次：装出网 CA（第一条命令就要能认代理签的证书）。"""
        return ("/bin/sh", "-c", INSTALL_CA) if self.egress is not None else None

    @property
    def image(self) -> str:
        return self.posture.image

    @property
    def digest(self) -> str:
        return self.posture.digest

    def name(self, key: SandboxKey) -> str:
        return key.name

    def labels(self, key: SandboxKey) -> dict[str, str]:
        return key.labels()

    def config(self, key: SandboxKey) -> ContainerConfig:
        return container_config(key, self.posture, idle_ttl_seconds=self.idle_ttl_seconds, egress=self.egress)


class ManagedContainers[K]:
    """按规格管一类长驻容器：按需创建、按名字找回（核对归属标记）、停了拉起、配置变了重建、销毁。"""

    def __init__(self, backend: SandboxBackend, spec: ContainerSpec[K]) -> None:
        self._backend = backend
        self._spec = spec
        self.on_sweep: Callable[[], None] | None = None  # 装配时接空闲清扫的 trigger
        self._locks: weakref.WeakValueDictionary[K, asyncio.Lock] = weakref.WeakValueDictionary()
        self._busy: dict[K, int] = {}
        self._created_hooks: list[CreatedHook] = []

    def _owns(self, key: K, labels: Mapping[str, str] | None) -> bool:
        labels = labels or {}
        return all(labels.get(name) == value for name, value in self._spec.labels(key).items())

    def lock(self, key: K) -> asyncio.Lock:
        lock = self._locks.get(key)
        if lock is None:
            lock = asyncio.Lock()
            self._locks[key] = lock
        return lock

    def is_busy(self, key: K) -> bool:
        return bool(self._busy.get(key))

    def add_created_hook(self, hook: CreatedHook) -> None:
        """新建了容器（第一次、或被回收后重建）时调用，参数是（工作空间, 会话）。"""
        self._created_hooks.append(hook)

    @contextlib.asynccontextmanager
    async def using(self, key: K, *, create: bool = True, revive: bool = True) -> AsyncIterator[str | None]:
        """拿到运行中的容器 ID（create=False 且不存在时为 None）；使用期间不会被空闲清扫删掉。
        revive=False：停着的容器也当不在（None），不为一次顺带的查看把它拉起来占内存（空闲先停的 Office 编辑器）。"""
        self._busy[key] = self._busy.get(key, 0) + 1
        try:
            async with self.lock(key):
                container_id, created = await self._ensure(key, create=create, revive=revive)
            if self.on_sweep is not None:
                self.on_sweep()
            if created:
                await self._run_created_hooks(key)
            yield container_id
        finally:
            remaining = self._busy.get(key, 1) - 1
            if remaining > 0:
                self._busy[key] = remaining
            else:
                self._busy.pop(key, None)

    async def _run_created_hooks(self, key: K) -> None:
        for hook in self._created_hooks:
            try:
                await hook(*self._hook_args(key))
            except Exception:  # 钩子失败（例如附件重放失败）不影响这次操作，失败由钩子自己记录与告知
                log.warning("沙箱新建后的钩子执行失败", exc_info=True)

    def _hook_args(self, key: K) -> tuple[str, str]:
        raise NotImplementedError

    async def _ensure(self, key: K, *, create: bool, revive: bool = True) -> tuple[str | None, bool]:
        found = await self._backend.inspect(self._spec.name(key))
        if found is not None and not revive and found.state is not State.RUNNING:
            return None, False
        if found is not None:
            existing = await self._reuse(key, found)
            if existing is not None:
                return existing, False
        if not create:
            return None, False
        container_id = await self._create(key)
        if container_id is not None:
            return container_id, True
        # 另一个进程抢先建了同名容器（见模块说明）：找回它接着用，新建钩子由真正建的那边跑
        found = await self._backend.inspect(self._spec.name(key))
        existing = await self._reuse(key, found) if found is not None else None
        if existing is None:
            raise SandboxError(f"{self._spec.noun}正在准备中，请稍后重试")
        return existing, False

    async def _reuse(self, key: K, found: Instance) -> str | None:
        """按名字找到的容器：不是我们为这个键建的就拒绝；配置没变、没坏的拉起来接着用，否则删掉、返回 None 让调用方新建。"""
        if not self._owns(key, found.labels):
            log.warning("%s容器名被占用且 label 不符，拒绝收养", self._spec.noun)
            raise SandboxError(CONFLICT)
        if found.labels.get(LABEL_POSTURE) == self._spec.digest and found.state is not State.DEAD:
            return await self._connect(found)
        log.info("%s配置已变更或容器已失效，删除重建（容器里的文件不保留）", self._spec.noun)
        await self._backend.remove(found.id)
        return None

    async def _connect(self, found: Instance) -> str:
        """停了的容器拉起来接着用（Docker 停了文件系统还在；K8s 挂起后只剩卷里的，见 ContainerConfig.keep）。"""
        if found.state is State.RUNNING:
            return found.id
        if found.state is State.PAUSED:
            await self._backend.start(found.id, paused=True)
        elif found.state in (State.STOPPED, State.CREATED):
            await self._backend.start(found.id)
        await self._wait_running(found.id)
        await self._startup(found.id)
        return found.id

    async def _startup(self, container_id: str) -> None:
        argv = getattr(self._spec, "startup", None)
        if not argv:
            return
        result = await run(self._backend, container_id, ExecRequest(argv=tuple(argv), user="0", workdir="/",
                                                                    timeout_seconds=STARTUP_SECONDS,
                                                                    max_output_bytes=4096))
        if result.exit_code != 0 or result.timed_out:
            # 装不上 CA 不拦着用：只有经代理代填的 HTTPS 请求会报证书错误，留日志查
            log.warning("%s容器启动后的准备命令没成功：退出码 %s", self._spec.noun, result.exit_code)

    async def _wait_running(self, container_id: str) -> None:
        """后端接受 start 不等于 PID 1 已经跑起来；这时 exec 会报「容器未运行」。"""
        loop = asyncio.get_running_loop()
        deadline = loop.time() + START_READY_SECONDS
        while True:
            found = await self._backend.inspect(container_id)
            state = found.state if found is not None else None
            if state is State.RUNNING:
                return
            if state in (State.STOPPED, State.PAUSED, State.DEAD, None) or loop.time() >= deadline:
                log.warning("%s容器未能进入运行状态：%s", self._spec.noun, state or "missing")
                raise SandboxError(f"{self._spec.noun}启动失败，请稍后重试")
            await asyncio.sleep(START_READY_POLL)

    async def _create(self, key: K) -> str | None:
        """新建并拉起；同名容器已经存在（另一个进程刚建了）时返回 None。"""
        await self._backend.ensure_image(self._spec.image)
        config = self._spec.config(key)
        try:
            container_id = await self._backend.create(self._spec.name(key), config)
        except InstanceConflict:
            return None
        try:
            await self._backend.start(container_id)
            await self._wait_running(container_id)
            await self._startup(container_id)
        except BaseException:
            # 起不来的容器没有用，留着只会等到很久以后的清扫才回收
            with contextlib.suppress(Exception):
                await self._backend.remove(container_id)
            raise
        return container_id

    async def destroy(self, key: K) -> None:
        async with self.lock(key):
            ids = {item.id for item in await self._backend.list_by_labels(self._spec.labels(key))}
            found = await self._backend.inspect(self._spec.name(key))
            if found is not None and self._owns(key, found.labels):
                ids.add(found.id)
            for container_id in ids:
                await self._backend.remove(container_id)


class ContainerManager(ManagedContainers[SandboxKey]):
    """会话沙箱的容器：沙箱规格 + 通用逻辑；新建钩子的参数是（工作空间, 会话）。"""

    def __init__(self, backend: SandboxBackend, posture: ContainerPosture, *, idle_ttl_seconds: int,
                 egress: EgressEnv | None = None) -> None:
        super().__init__(backend, SandboxSpec(posture, idle_ttl_seconds, egress=egress))

    def _hook_args(self, key: SandboxKey) -> tuple[str, str]:
        return key.workspace_id, key.session_id
