"""部署用：试装用的一次性宿主是一个容器（和共享宿主同一个镜像），读完插件清单就删。

- 容器只连得到宿主那张内部网络（模型网关、业务服务的宿主回调入口）；数据库、对象存储不在那张网络上；
- 里面没有服务器的密钥：宿主令牌是这一个容器现生成的；
- 镜像只读、非 root、去掉全部系统能力、限内存与进程数，照共享宿主和会话沙箱的姿态；
- 插件在容器启动前拷进去（/plugins/<摘要>/，匿名卷），入口脚本把它们登记进配置档；主目录也用匿名卷，删容器时一起删；
- 容器名按标签算（试装用登记表那一行的编号）：上次没收干净的同名容器先删掉再建。
"""

import asyncio
import hashlib
import io
import logging
import secrets
import tarfile
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Protocol

import docker.types
import httpx

from .launcher import HostPlugin, Launched, LaunchFailed

log = logging.getLogger(__name__)

LABEL = "com.knowwork.plugin-trial"
PORT = 7300
PLUGIN_ROOT = "/plugins"
READY_TIMEOUT_SECONDS = 90.0


class Engine(Protocol):
    """用到的 Docker 操作（sandbox.docker_engine.DockerEngine 满足它）。"""

    async def ensure_image(self, image: str) -> None: ...

    async def inspect_container(self, ref: str) -> dict[str, Any] | None: ...

    async def create_container(self, name: str, options: dict[str, Any]) -> str: ...

    async def put_archive(self, container_id: str, path: str, tar_bytes: bytes) -> None: ...

    async def start_container(self, container_id: str) -> None: ...

    async def remove_container(self, container_id: str) -> None: ...

    async def container_logs(self, container_id: str, *, tail: int = 300) -> str: ...



@dataclass(frozen=True)
class HostPosture:
    image: str
    network: str  # 宿主那张内部网络的名字（编排里的 host-link）
    memory_bytes: int = 768 * 1024 * 1024
    pids_limit: int = 512
    nano_cpus: int = 2_000_000_000
    # 业务服务不在 Docker 里跑时（本机用 Docker Desktop 试）：容器的内部地址从外面连不到，改成把端口发布到本机回环口
    publish: bool = False


def container_name(label: str) -> str:
    """容器名：标签的摘要（标签里可能有容器名不认的字符）。"""
    digest = hashlib.sha256(label.encode()).hexdigest()[:24]
    return f"kw-plugin-trial-{digest}"


def repack(archive: bytes, prefix: str) -> bytes:
    """把插件压缩包（.tgz，内容在唯一的顶层目录下）改成放进容器用的 tar：顶层目录换成 prefix。只留普通文件和目录。"""
    out = io.BytesIO()
    with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as source, tarfile.open(fileobj=out, mode="w") as target:
        for member in source:
            _, _, inner = member.name.partition("/")
            if ".." in member.name.split("/") or member.name.startswith("/") or not (member.isfile() or member.isdir()):
                raise LaunchFailed("插件压缩包里有不能装的条目")
            info = tarfile.TarInfo(f"{prefix}/{inner}" if inner else prefix)
            info.mode = 0o755 if member.isdir() else 0o644
            info.type = tarfile.DIRTYPE if member.isdir() else tarfile.REGTYPE
            info.size = 0 if member.isdir() else member.size
            target.addfile(info, None if member.isdir() else source.extractfile(member))
    return out.getvalue()


class _Container:
    def __init__(self, engine: Engine, container_id: str, base_url: str, token: str) -> None:
        self._engine = engine
        self._id = container_id
        self.base_url = base_url
        self.token = token

    async def logs(self) -> str:
        return await self._engine.container_logs(self._id)

    async def stop(self) -> None:
        await self._engine.remove_container(self._id)


class DockerLauncher:
    def __init__(self, engine: Engine, posture: HostPosture, *, env: Mapping[str, str]) -> None:
        self._engine = engine
        self._posture = posture
        self._env = dict(env)

    def _options(self, label: str, token: str) -> dict[str, Any]:
        environment = {**self._env, "KNOWWORK_HOST_TOKEN": token, "KNOWWORK_HOST_PLUGIN_DIR": PLUGIN_ROOT,
                       "NARB_DISABLE_NATIVE_CACHE": "1"}
        return {
            "image": self._posture.image,
            "environment": [f"{k}={v}" for k, v in environment.items()],
            "labels": {LABEL: "1", f"{LABEL}.label": label},
            "read_only": True, "cap_drop": ["ALL"], "security_opt": ["no-new-privileges"], "init": True,
            "mem_limit": self._posture.memory_bytes, "memswap_limit": self._posture.memory_bytes,
            "nano_cpus": self._posture.nano_cpus, "pids_limit": self._posture.pids_limit,
            "network": self._posture.network, "restart_policy": {"Name": "no"},
            **({"ports": {f"{PORT}/tcp": ("127.0.0.1", None)}} if self._posture.publish else {}),
            # 匿名卷放插件和主目录：启动前把插件拷进去，随容器删（engine.remove_container 连匿名卷一起删）
            "mounts": [docker.types.Mount(target=PLUGIN_ROOT, source=None, type="volume"),
                       docker.types.Mount(target="/data/dsh", source=None, type="volume")],
            "tmpfs": {"/tmp": "uid=1000,gid=1000,mode=1777", "/run/knowwork-host-private": "uid=1000,gid=1000,mode=0700"},
        }

    async def launch(self, label: str, plugins: Sequence[HostPlugin]) -> Launched:
        name = container_name(label)
        token = secrets.token_hex(32)
        try:
            await self._engine.ensure_image(self._posture.image)
            stale = await self._engine.inspect_container(name)
            if stale is not None:  # 上次没收干净的：删掉重建
                await self._engine.remove_container(str(stale["Id"]))
            container_id = await self._engine.create_container(name, self._options(label, token))
            try:
                for plugin in plugins:
                    tar = await asyncio.to_thread(repack, await plugin.load(), plugin.digest)
                    await self._engine.put_archive(container_id, PLUGIN_ROOT, tar)
                await self._engine.start_container(container_id)
                base_url = await self._address(container_id)
                await self._wait_ready(base_url)
            except LaunchFailed as error:  # 起不来的原因多半在容器输出里（给上传的人看）
                detail = await self._engine.container_logs(container_id)
                await self._engine.remove_container(container_id)
                raise LaunchFailed(str(error), detail[-4000:]) from error
            except BaseException:
                await self._engine.remove_container(container_id)
                raise
        except LaunchFailed:
            raise
        except Exception as error:
            log.warning("trial host container %s did not start", label, exc_info=True)
            raise LaunchFailed("试装用的宿主容器没有起来") from error
        return _Container(self._engine, container_id, base_url, token)

    def _address_of(self, info: dict[str, Any]) -> str | None:
        settings = info.get("NetworkSettings") or {}
        if self._posture.publish:
            bound = (settings.get("Ports") or {}).get(f"{PORT}/tcp") or []
            return f"http://127.0.0.1:{bound[0]['HostPort']}" if bound else None
        address = ((settings.get("Networks") or {}).get(self._posture.network) or {}).get("IPAddress")
        return f"http://{address}:{PORT}" if address else None

    async def _address(self, container_id: str) -> str:
        """容器的地址。刚启动的那一下网络信息可能还没填上，等一会儿；这期间容器退了（入口脚本失败）直接报错。"""
        for _ in range(40):
            info = await self._engine.inspect_container(container_id) or {}
            if not (info.get("State") or {}).get("Running"):
                raise LaunchFailed("试装用的宿主容器启动后就退出了")
            address = self._address_of(info)
            if address:
                return address
            await asyncio.sleep(0.25)
        raise LaunchFailed("试装用的宿主容器没有拿到地址")

    @staticmethod
    async def _wait_ready(base_url: str) -> None:
        await wait_ready(base_url)


async def wait_ready(base_url: str) -> None:
    """等宿主的 /health 答 ok（Docker、K8s 两种起法共用）。"""
    deadline = asyncio.get_running_loop().time() + READY_TIMEOUT_SECONDS
    async with httpx.AsyncClient(timeout=3.0, trust_env=False) as client:
        while asyncio.get_running_loop().time() < deadline:
            try:
                response = await client.get(f"{base_url}/health")
                if response.is_success and response.json().get("ok") is True:
                    return
            except (httpx.HTTPError, ValueError):
                pass
            await asyncio.sleep(0.5)
    raise LaunchFailed("试装用的宿主容器起来以后一直没有就绪")
