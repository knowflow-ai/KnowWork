"""沙箱后端的 Docker 实现：在 DockerEngine（docker-py 的薄封装）上把中立的说法翻成 Docker 的。

- 容器描述 → containers.create 的参数（docker_options）；查到的容器 → Instance；
- 业务服务连进容器的端口：配了服务网络（编排里的容器网络）就接到那张网络上、按网络地址连；没配时（本机开发，
  业务服务不在 Docker 里）发布到 127.0.0.1 的随机端口；
- 双向流（流式执行的 SSH 管道）：docker-py 接管的是阻塞套接字，读写放进专用线程池（每条两个线程），
  与普通 exec 的线程池分开，长连接不饿死短命令。读线程按 Docker 的分帧解出输出，经有界队列交给协程：
  对端收得慢时读线程跟着等（背压），不在内存里无限堆积。
"""

import asyncio
import contextlib
import logging
import socket as pysocket
from collections.abc import Mapping
from concurrent.futures import CancelledError, Future, ThreadPoolExecutor
from datetime import datetime
from typing import Any

from docker.utils.socket import frames_iter

from .backend import Capabilities, ContainerConfig, Instance, Sink, State
from .docker_engine import DockerEngine, ExecStream

log = logging.getLogger(__name__)

CAPABILITIES = Capabilities(stop_keeps_filesystem=True, per_instance_pids_limit=True)
SETTLE_SECONDS = 2.0  # 进程刚被杀时，等 exec 的状态落定最多这么久
SETTLE_POLL_SECONDS = 0.1
PIPE_QUEUE_FRAMES = 64
PIPE_CLOSE_SECONDS = 5.0
DIRECT_NETWORK = "bridge"  # 出网代理开着、又允许直连时再接上的默认网络（等于以前的 network_mode=bridge）

# Docker 的容器状态 → 中立状态（restarting 正在起；removing 正在删，当坏的处理，不再去连它）
_STATES = {"running": State.RUNNING, "paused": State.PAUSED, "exited": State.STOPPED, "created": State.CREATED,
           "restarting": State.STARTING, "dead": State.DEAD, "removing": State.DEAD}


def docker_options(config: ContainerConfig, *, service_network: str | None) -> dict[str, Any]:
    """docker-py containers.create 的参数。"""
    options: dict[str, Any] = {"image": config.image}
    if config.entrypoint is not None:
        # 用 entrypoint 而不是 command，并把 command 清空：否则镜像自带的 ENTRYPOINT 会接管 PID 1
        options["entrypoint"] = list(config.entrypoint)
        options["command"] = []
    if config.user is not None:
        options["user"] = config.user
    if config.workdir is not None:
        options["working_dir"] = config.workdir
    options["environment"] = [f"{key}={value}" for key, value in config.env.items()]
    options["labels"] = dict(config.labels)
    options["cap_drop"] = ["ALL"]
    if config.capabilities:
        options["cap_add"] = list(config.capabilities)
    options["security_opt"] = ["no-new-privileges"]
    if config.init:
        options["init"] = True
    if config.shm_bytes is not None:
        options["shm_size"] = config.shm_bytes
    # 内存与内存+交换相等即关掉交换：失控的分配直接被杀，不去拖垮宿主机磁盘
    options["mem_limit"] = config.memory_bytes
    options["memswap_limit"] = config.memory_bytes
    options["nano_cpus"] = config.nano_cpus
    options["pids_limit"] = config.pids_limit
    if config.ports:
        if service_network:
            options["network"] = service_network
        else:
            options["ports"] = {f"{port}/tcp": ("127.0.0.1", None) for port in config.ports}
    elif config.egress_network:
        # 出网代理：建在只通代理的内部网络上；能直连时 create 后再接上默认的 bridge（DockerBackend.create）
        options["network"] = config.egress_network
    else:
        options["network_mode"] = "bridge" if config.internet else "none"
    options["restart_policy"] = {"Name": "no"}
    if config.runtime:
        options["runtime"] = config.runtime
    return options


def timestamp(raw: Any) -> float | None:
    """Docker 给的时间（ISO 文本，例如取档接口文件头里的 mtime、inspect 的 Created）→ Unix 秒。"""
    if not isinstance(raw, str) or not raw:
        return None
    try:
        parsed = datetime.fromisoformat(raw)
    except ValueError:
        return None
    return parsed.timestamp() if parsed.year > 1 else None


def _state(raw: Any) -> State:
    # 认不出的状态当正在起：等它落定，到点还不行再报错（与原来只认几种失败状态一致）
    return _STATES.get(str(raw or "").lower(), State.STARTING)


def _env(raw: Any) -> dict[str, str]:
    pairs = ((item.split("=", 1) + [""])[:2] for item in raw or [] if isinstance(item, str))
    return {name: value for name, value in pairs}


def _published(ports: Any) -> dict[int, int]:
    found: dict[int, int] = {}
    for name, bindings in (ports or {}).items():
        port, _, protocol = str(name).partition("/")
        host_port = ((bindings or [{}])[0] or {}).get("HostPort")
        if protocol == "tcp" and port.isdigit() and str(host_port or "").isdigit():
            found[int(port)] = int(host_port)
    return found


def instance_of(info: Mapping[str, Any], *, service_network: str | None) -> Instance:
    """inspect 的结果 → Instance。"""
    config = info.get("Config") or {}
    settings = info.get("NetworkSettings") or {}
    address = None
    if service_network:
        address = ((settings.get("Networks") or {}).get(service_network) or {}).get("IPAddress") or None
    created = info.get("Created")
    return Instance(id=str(info["Id"]), name=str(info.get("Name") or "").lstrip("/"),
                    state=_state((info.get("State") or {}).get("Status")), labels=dict(config.get("Labels") or {}),
                    env=_env(config.get("Env")),
                    created=float(created) if isinstance(created, int | float) else timestamp(created),
                    address=address, published=_published(settings.get("Ports")))


def listed_instance(item: Mapping[str, Any]) -> Instance:
    """容器列表里的一项 → Instance（列表不带环境变量与网络，只有状态、标记、创建时间）。"""
    names = item.get("Names") or []
    created = item.get("Created")
    return Instance(id=str(item["Id"]), name=str(names[0]).lstrip("/") if names else "", state=_state(item.get("State")),
                    labels=dict(item.get("Labels") or {}),
                    created=float(created) if isinstance(created, int | float) and created > 0 else None)


class _Exec:
    def __init__(self, engine: DockerEngine, exec_id: str) -> None:
        self._engine = engine
        self._id = exec_id
        self._stream = ExecStream()

    async def run(self, sink: Sink) -> None:
        await self._engine.exec_run(self._id, self._stream, sink)

    def close(self) -> None:
        self._stream.close()

    async def exit_code(self, *, settle: bool) -> int:
        """进程刚被杀时 inspect 可能还显示运行中，settle 时稍等它落定；拿不到退出码就记 -1。"""
        loop = asyncio.get_running_loop()
        deadline = loop.time() + (SETTLE_SECONDS if settle else 0)
        while True:
            info = await self._engine.exec_inspect(self._id)
            if not info.get("Running") and isinstance(info.get("ExitCode"), int):
                return int(info["ExitCode"])
            if loop.time() >= deadline:
                return -1
            await asyncio.sleep(SETTLE_POLL_SECONDS)


def _raw(sock: Any) -> Any:
    return getattr(sock, "_sock", sock)


def _shutdown(sock: Any, how: int) -> None:
    with contextlib.suppress(OSError):
        _raw(sock).shutdown(how)


class _Pipe:
    """接管后的 exec 连接：写进去的是标准输入，读出来的是 Docker 按流分帧的输出。"""

    def __init__(self, sock: Any, pool: ThreadPoolExecutor) -> None:
        self._sock = sock
        self._pool = pool
        self._loop = asyncio.get_running_loop()
        self._queue: asyncio.Queue[tuple[int, bytes] | None] = asyncio.Queue(maxsize=PIPE_QUEUE_FRAMES)
        self._putting: list[Future[None]] = []  # 读线程正在等的那次入队：关闭时取消，否则读线程会一直等下去
        self._ended = False  # 读线程已经结束（进程那头没了或连接被关）
        self._closed = False
        self._reader = self._loop.run_in_executor(pool, self._read_frames)

    def _hand_over(self, item: tuple[int, bytes]) -> None:
        future = asyncio.run_coroutine_threadsafe(self._queue.put(item), self._loop)
        self._putting[:] = [future]
        future.result()

    def _end(self) -> None:
        """在事件循环里标记结束；队列满着就只置标志（读的一方取完再看到它），不让读线程卡在入队上。"""
        self._ended = True
        with contextlib.suppress(asyncio.QueueFull):
            self._queue.put_nowait(None)

    def _read_frames(self) -> None:
        try:
            for kind, payload in frames_iter(self._sock, tty=False):
                self._hand_over((kind, payload))
        except (OSError, RuntimeError, CancelledError) as error:  # 套接字被关、事件循环在退出：都按流结束处理
            log.debug("双向流结束：%r", error)
        finally:
            with contextlib.suppress(RuntimeError):  # 事件循环已经关了
                self._loop.call_soon_threadsafe(self._end)

    async def read(self) -> tuple[int, bytes] | None:
        if self._queue.empty() and (self._ended or self._closed):
            return None
        return await self._queue.get()

    async def write(self, data: bytes) -> None:
        await self._loop.run_in_executor(self._pool, _raw(self._sock).sendall, data)

    async def close_write(self) -> None:
        _shutdown(self._sock, pysocket.SHUT_WR)

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        for future in self._putting:
            future.cancel()
        _shutdown(self._sock, pysocket.SHUT_RDWR)  # 唤醒读线程
        with contextlib.suppress(Exception):
            await asyncio.wait_for(self._reader, PIPE_CLOSE_SECONDS)
        with contextlib.suppress(Exception):
            _raw(self._sock).close()


class DockerBackend:
    """service_network：业务服务连进容器的那张网络（Office 编辑器用）；不设时要连的端口发布到本机回环口。"""

    def __init__(self, engine: DockerEngine, *, service_network: str | None = None, max_pipes: int = 64) -> None:
        self.engine = engine
        self._service_network = service_network or None
        # 每条双向流两个线程（读输出、写输入）
        self._pipes = ThreadPoolExecutor(max_workers=2 * max_pipes, thread_name_prefix="kw-sandbox-pipe")

    @property
    def capabilities(self) -> Capabilities:
        return CAPABILITIES

    async def inspect(self, ref: str) -> Instance | None:
        info = await self.engine.inspect_container(ref)
        return instance_of(info, service_network=self._service_network) if info is not None else None

    async def list_by_labels(self, labels: Mapping[str, str]) -> list[Instance]:
        return [listed_instance(item) for item in await self.engine.list_containers(dict(labels))]

    async def create(self, name: str, config: ContainerConfig) -> str:
        container_id = await self.engine.create_container(name, docker_options(config,
                                                                              service_network=self._service_network))
        if config.egress_network and config.internet and not config.ports:
            await self.engine.connect_network(DIRECT_NETWORK, container_id)
        return container_id

    async def start(self, ref: str, *, paused: bool = False) -> None:
        if paused:
            await self.engine.unpause_container(ref)
        else:
            await self.engine.start_container(ref)

    async def stop(self, ref: str) -> None:
        await self.engine.stop_container(ref)

    async def remove(self, ref: str) -> None:
        await self.engine.remove_container(ref)

    async def logs(self, ref: str, *, tail: int = 300) -> str:
        return await self.engine.container_logs(ref, tail=tail)

    async def ensure_image(self, image: str) -> None:
        await self.engine.ensure_image(image)

    async def put_archive(self, ref: str, path: str, tar_bytes: bytes) -> None:
        await self.engine.put_archive(ref, path, tar_bytes)

    async def read_file(self, ref: str, path: str, *, max_bytes: int) -> bytes | None:
        return await self.engine.read_file(ref, path, max_bytes=max_bytes)

    async def modified_at(self, ref: str, path: str) -> float | None:
        stat = await self.engine.stat_path(ref, path)
        return timestamp((stat or {}).get("mtime"))

    async def exec(self, ref: str, argv: list[str], *, user: str, workdir: str) -> _Exec:
        return _Exec(self.engine, await self.engine.exec_create(ref, argv, user=user, workdir=workdir))

    async def pipe(self, ref: str, argv: list[str], *, user: str, workdir: str) -> _Pipe:
        exec_id = await self.engine.exec_create(ref, argv, user=user, workdir=workdir, stdin=True)
        return _Pipe(await self.engine.exec_attach(exec_id), self._pipes)

    async def aclose(self) -> None:
        self._pipes.shutdown(wait=False, cancel_futures=True)
        await self.engine.aclose()


__all__ = ["DockerBackend", "docker_options", "instance_of", "listed_instance", "timestamp"]
