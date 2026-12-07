"""沙箱后端：长驻容器（会话沙箱、Office 编辑器）跑在 Docker 还是 K8s 上，上层不用知道。

上层（容器管理 containers.py、执行 execution.py、流式执行 ssh_pipe.py、空闲清扫 sweeper.py、Office 容器）只认这里的说法：
- ContainerConfig：中立的容器描述（镜像、入口、账号、能力、资源上限、网络姿态……），各后端自己翻成 Docker 参数或 K8s 的 Pod；
- Instance：查到的一个实例（状态、标记、环境变量、地址）；
- ExecHandle：在实例里跑一条命令（流式拿输出、可从别的线程关掉、拿退出码）；
- Pipe：一条双向流（流式执行的 SSH 管道）；
- Capabilities：各后端不一样的地方。上层按能力降级，不去判断「这是哪一家」。

后端只给「执行」和「放、取 tar」这类原语；文件操作是一组在容器里执行的脚本（scripts.py），各后端共用，
新后端要写的东西因此很少。容器名由键的摘要算出（同一会话不管哪个进程来找都落到同一个名字），不另存归属。
"""

from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from enum import StrEnum
from typing import Protocol

from .contract import SandboxError
from .output import STDERR, STDOUT

Sink = Callable[[int, bytes], None]  # （STDOUT 或 STDERR, 数据）


class InstanceNotFound(SandboxError):
    """实例不存在。"""


class InstanceConflict(SandboxError):
    """同名实例已经存在（另一个进程刚建了）。"""


class State(StrEnum):
    RUNNING = "running"
    PAUSED = "paused"  # 暂停着（Docker 的 pause；K8s 没有这一态）
    STOPPED = "stopped"  # 停着：Docker 的 exited；K8s 的挂起
    CREATED = "created"  # 建好还没启动过（Docker 的 created）：要 start，刚 start 完的一小会儿也可能还是它
    STARTING = "starting"  # 正在起或重启，还不能 exec
    DEAD = "dead"  # 坏了，只能删


@dataclass(frozen=True)
class Capabilities:
    # 停了再起，容器自己文件系统里的改动还在不在（Docker 在；K8s 挂起只留 ContainerConfig.keep 里的目录）
    stop_keeps_filesystem: bool
    # 能不能给单个实例限进程数（Docker 能；K8s 只能在节点上统一配 kubelet 的 pod-max-pids）
    per_instance_pids_limit: bool


@dataclass(frozen=True)
class ContainerConfig:
    """一个长驻容器长什么样，和后端无关。

    安全姿态固定：去掉全部能力再加回 capabilities 里的、禁止提权（no-new-privileges），不给后端访问凭据。
    """

    image: str
    labels: Mapping[str, str]
    memory_bytes: int
    nano_cpus: int
    pids_limit: int
    env: Mapping[str, str] = field(default_factory=dict)
    entrypoint: tuple[str, ...] | None = None  # None：用镜像自己的入口
    user: str | None = None  # 1 号进程的账号；None 用镜像的
    workdir: str | None = None
    capabilities: tuple[str, ...] = ()
    init: bool = False  # 让 1 号进程替入口回收僵尸（入口是不调 wait() 的 sleep 时要开）
    shm_bytes: int | None = None  # /dev/shm 的大小（浏览器内核要大一点）
    internet: bool = False  # 能不能上外网；能上时也连不到内网里的服务
    ports: tuple[int, ...] = ()  # 业务服务要连进来的端口；有端口的实例不上外网
    runtime: str = ""  # 可选的安全运行时（例如 gVisor 的 runsc）
    keep: tuple[str, ...] = ()  # 停了再起要留住的目录（stop_keeps_filesystem 为假的后端给它们挂卷）
    # 出网代理：只通代理的那张内部网络（Docker 按名字接；K8s 不用名字，非空就按「经代理出网」管网络策略）；
    # 这时 internet 表示还能不能直连（docker-compose 的 KNOWWORK_SANDBOX_DIRECT_EGRESS）
    egress_network: str = ""


@dataclass(frozen=True)
class Instance:
    id: str
    name: str
    state: State
    labels: Mapping[str, str]
    env: Mapping[str, str] = field(default_factory=dict)
    created: float | None = None  # 创建时间（Unix 秒）
    address: str | None = None  # 业务服务连它用的 IP（Docker：指定网络上的地址；K8s：Pod 的地址）
    published: Mapping[int, int] = field(default_factory=dict)  # 发布到本机回环口的端口：容器端口 → 本机端口


class ExecHandle(Protocol):
    """在实例里跑的一条命令。"""

    async def run(self, sink: Sink) -> None:
        """启动并把输出按流交给 sink，直到进程结束或 close() 被调用。"""
        ...

    def close(self) -> None:
        """断开输出流（可从别的线程调）。容器里的进程不会因此停下，要停另起一条命令按进程组杀（见 execution.py）。"""
        ...

    async def exit_code(self, *, settle: bool) -> int:
        """退出码；进程刚被杀时状态可能还没落定，settle 时稍等；拿不到是 -1。"""
        ...


class Pipe(Protocol):
    """一条双向流：写进去的是进程的标准输入，读出来的是它的输出。"""

    async def read(self) -> tuple[int, bytes] | None:
        """下一段输出（STDOUT 或 STDERR, 数据）；进程那头结束了是 None。"""
        ...

    async def write(self, data: bytes) -> None:
        ...

    async def close_write(self) -> None:
        """关掉标准输入（进程读到结尾自己退出）。"""
        ...

    async def close(self) -> None:
        ...


class SandboxBackend(Protocol):
    @property
    def capabilities(self) -> Capabilities: ...

    async def inspect(self, ref: str) -> Instance | None:
        """按名字或 ID 查；不存在是 None。"""
        ...

    async def list_by_labels(self, labels: Mapping[str, str]) -> list[Instance]:
        """带这些标记的全部实例（含停着的）。"""
        ...

    async def create(self, name: str, config: ContainerConfig) -> str:
        """建好但不启动，返回 ID；同名已存在抛 InstanceConflict。"""
        ...

    async def start(self, ref: str, *, paused: bool = False) -> None:
        """拉起来：停着的启动，paused 时是恢复暂停的。"""
        ...

    async def stop(self, ref: str) -> None:
        """停掉（不占内存；能留住什么看 capabilities）；本来就不存在不算错。"""
        ...

    async def remove(self, ref: str) -> None:
        """删掉，连它的卷一起；本来就不存在不算错。"""
        ...

    async def logs(self, ref: str, *, tail: int = 300) -> str:
        ...

    async def ensure_image(self, image: str) -> None:
        """本机没有就拉（K8s 由节点按需拉，不用管）。"""
        ...

    async def put_archive(self, ref: str, path: str, tar_bytes: bytes) -> None:
        """把一个 tar 在 path 下展开（以 root 展开，包里的属主与权限照样设）。"""
        ...

    async def read_file(self, ref: str, path: str, *, max_bytes: int) -> bytes | None:
        """取一个普通文件；不存在是 None，超过 max_bytes 抛错。"""
        ...

    async def modified_at(self, ref: str, path: str) -> float | None:
        """一个文件的修改时间（Unix 秒，活动标记用）；不存在或读不出是 None。"""
        ...

    async def exec(self, ref: str, argv: list[str], *, user: str, workdir: str) -> ExecHandle:
        """准备一条命令（实例没在跑时这里就报错）；run() 才开始执行。"""
        ...

    async def pipe(self, ref: str, argv: list[str], *, user: str, workdir: str) -> Pipe:
        """起一条带标准输入的命令，交回双向流。"""
        ...

    async def aclose(self) -> None:
        ...


__all__ = ["STDERR", "STDOUT", "Capabilities", "ContainerConfig", "ExecHandle", "Instance", "InstanceConflict",
           "InstanceNotFound", "Pipe", "SandboxBackend", "Sink", "State"]
