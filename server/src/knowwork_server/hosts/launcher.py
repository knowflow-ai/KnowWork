"""起试装用的一次性宿主（插件上传后、进共享宿主前，在 worker 里真加载一遍，hosts/trial.py）。两种起法，接口一样：

- ProcessLauncher：在业务服务这台机器上直接起宿主进程。只给本机开发和测试用：插件代码没有容器隔离；
- 容器的起法在 docker_launcher.py（部署用）。

一次性宿主和共享宿主是同一份 DSH 组合，另外把要试的插件整包装进去：压缩包解开即用（不跑包管理器），在配置档的
node_modules 里放一个指向它的链接、把包名加进配置档的插件包清单，宿主启动时按包里自带的配置补丁加载。
主目录用完就删，不开会话、不碰任何人的数据。
"""

import asyncio
import contextlib
import io
import json
import logging
import os
import re
import secrets
import shutil
import tarfile
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

log = logging.getLogger(__name__)

PROFILE = "knowwork-host"
PROFILE_FILES = ("package.json", "cordis.yml", "cordis.patch.yml", "pnpm-workspace.yaml")
START_TIMEOUT_SECONDS = 90.0
STOP_TIMEOUT_SECONDS = 10.0
MAX_LOG_BYTES = 64 * 1024  # 宿主最近的输出留这么多：试装时从里面找插件加载失败的原因


@dataclass(frozen=True)
class HostPlugin:
    """要装进宿主的一个上传插件；load 取压缩包内容（宿主上已经有这份摘要的就不取）。"""

    name: str
    digest: str
    load: Callable[[], Awaitable[bytes]]


class Launched(Protocol):
    base_url: str
    token: str

    async def stop(self) -> None: ...

    async def logs(self) -> str:
        """宿主最近的输出（试装时找加载失败的原因）。"""
        ...


class HostLauncher(Protocol):
    async def launch(self, label: str, plugins: Sequence[HostPlugin]) -> Launched:
        """起一个装着 plugins 的一次性宿主；label 区分同时在试的几个（目录名、容器名用它）。停掉时连主目录一起删。"""
        ...


class LaunchFailed(RuntimeError):
    """detail：宿主最后的输出（起不来的原因多半在里面），试装时给上传的人看。"""

    def __init__(self, message: str, detail: str = "") -> None:
        super().__init__(message)
        self.detail = detail


def unpack_plugin(archive: bytes, dest: Path) -> None:
    """把插件压缩包解到 dest（去掉唯一的顶层目录）。压缩包上传时已经查过（plugins/archive.py）；这里用 tarfile 的
    data 过滤器再挡一遍链接、设备文件与越出目录的路径。先解到旁边的临时目录再改名：中途断了不留半个插件。"""
    staging = dest.with_name(f".{dest.name}.{secrets.token_hex(4)}")
    staging.mkdir(parents=True)
    try:
        with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as tar:
            tar.extractall(staging, filter="data")
        tops = [entry for entry in staging.iterdir()]
        if len(tops) != 1 or not tops[0].is_dir() or not (tops[0] / "package.json").is_file():
            raise LaunchFailed("插件压缩包的布局不对")
        tops[0].rename(dest)
    finally:
        shutil.rmtree(staging, ignore_errors=True)


LAYER_NAME = re.compile(r"^(?:@[a-z0-9._-]+/)?[a-z0-9._-]+$")


def extra_layers(runtime: Path, names: str | None) -> dict[str, Path]:
    """扩展多挂的配置层（KNOWWORK_HOST_BUNDLES，逗号分隔的包名，例如造插件、Office 编辑）：同共享宿主的装法（scripts/dev_stack.py、
    镜像的入口脚本 deploy/runtime-host/entrypoint.sh），包装在 runtime-host/node_modules 下。名字不对、没装的直接报错，
    不悄悄少挂一层（少了的话试装的宿主和共享宿主不一样）。"""
    layers: dict[str, Path] = {}
    for name in (part.strip() for part in (names or "").split(",")):
        if not name:
            continue
        if not LAYER_NAME.match(name) or ".." in name:
            raise ValueError(f"配置层的包名不对：{name}（KNOWWORK_HOST_BUNDLES）")
        target = runtime / "node_modules" / name
        if not target.is_dir():
            raise ValueError(f"找不到配置层 {name}（KNOWWORK_HOST_BUNDLES），没装在 {runtime / 'node_modules'} 下")
        layers[name] = target
    return layers


def profile_packages(runtime: Path) -> dict[str, Path]:
    """宿主另装、我们的配置补丁按包名引用的官方包（DSH 自己不带的，例如官方 IM）：宿主的加载器按配置档所在的位置解析包名，
    往上找不到 runtime-host/node_modules，要和我们的配置层一样链进配置档。清单在 host-bundle/package.json 的
    knowwork.profilePackages；建配置档的几处（开发栈、两边的测试、试装宿主、镜像的入口脚本）都照它链。只列这几个，DSH 自己
    带的包照旧由它自己解析，不另链一份。"""
    manifest = json.loads((runtime / "plugins" / "host-bundle" / "package.json").read_text())
    names = manifest.get("knowwork", {}).get("profilePackages", [])
    return {name: runtime / "node_modules" / name for name in names}


def install_profile(home: Path, *, template: Path, bundles: Mapping[str, Path], plugins: Mapping[str, Path],
                    layers: Mapping[str, Path] | None = None) -> None:
    """按模板重装配置档：template 是 runtime-host/profile；bundles 是我们自己的配置层（包名 → 目录，模板里已经列着）；
    layers 是扩展多挂的配置层（extra_layers），排在开源那几层之后；plugins 是上传的插件（包名 → 解开的目录），排在最后。"""
    layers = dict(layers or {})
    profile = home / "profiles" / PROFILE
    shutil.rmtree(profile, ignore_errors=True)
    profile.mkdir(parents=True)
    for name in PROFILE_FILES:
        shutil.copy(template / name, profile / name)
    official = profile_packages(template.parent)
    for name, target in {**plugins, **layers, **official, **bundles}.items():  # 同名时我们自己的配置层说了算
        link = profile / "node_modules" / name
        link.parent.mkdir(parents=True, exist_ok=True)
        link.symlink_to(target)
    extra = [name for name in layers if name not in bundles]
    extra += [name for name in plugins if name not in bundles and name not in layers]
    if extra:
        manifest = json.loads((profile / "package.json").read_text())
        manifest["dsh"]["profile"]["bundles"].extend(extra)
        (profile / "package.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2))


class _Output:
    """宿主输出的最后 MAX_LOG_BYTES 字节。"""

    def __init__(self, seed: Sequence[bytes] = ()) -> None:
        self._data = b"".join(seed)[-MAX_LOG_BYTES:]

    def add(self, chunk: bytes) -> None:
        self._data = (self._data + chunk)[-MAX_LOG_BYTES:]

    def text(self) -> str:
        return self._data.decode(errors="replace")


class _Process:
    def __init__(self, proc: asyncio.subprocess.Process, base_url: str, token: str, drains: list[asyncio.Task],
                 output: _Output, cleanup: Callable[[], None]) -> None:
        self._proc = proc
        self._drains = drains
        self._output = output
        self._cleanup = cleanup
        self.base_url = base_url
        self.token = token

    async def logs(self) -> str:
        return self._output.text()

    async def stop(self) -> None:
        if self._proc.returncode is None:
            self._proc.terminate()
            try:
                await asyncio.wait_for(self._proc.wait(), timeout=STOP_TIMEOUT_SECONDS)
            except TimeoutError:
                self._proc.kill()
                await self._proc.wait()
        for task in self._drains:
            task.cancel()
        await asyncio.gather(*self._drains, return_exceptions=True)
        await asyncio.to_thread(self._cleanup)


def _safe(value: str) -> str:
    """标签当目录名用：只留字母、数字、点、下划线、连字符（试装用登记表那一行的编号，本来就是这个字符集）。"""
    cleaned = "".join(ch for ch in value if ch.isalnum() or ch in "._-")
    if not cleaned or cleaned in (".", "..") or cleaned != value:
        raise LaunchFailed("编号里有不能当目录名的字符")
    return cleaned


class ProcessLauncher:
    """本机开发与测试：直接起宿主进程。runtime_dir 是 runtime-host 的目录（里面有 node_modules、profile、plugins）；
    root 下面 plugins/<摘要>/ 放解开的插件（按摘要共用、只读），trials/<标签>/ 是一次性宿主的 DSH_HOME。"""

    def __init__(self, *, runtime_dir: str | Path, root: str | Path, env: Mapping[str, str],
                 node_bin: str = "", patches: Sequence[str | Path] = ()) -> None:
        self._runtime = Path(runtime_dir).resolve()
        self._root = Path(root).resolve()
        self._env = dict(env)
        self._node_bin = node_bin
        self._patches = [str(patch) for patch in patches]

    async def _plugin_dir(self, plugin: HostPlugin) -> Path:
        dest = self._root / "plugins" / plugin.digest
        if not (dest / "package.json").is_file():
            archive = await plugin.load()
            await asyncio.to_thread(self._unpack_readonly, archive, dest)
        return dest

    @staticmethod
    def _unpack_readonly(archive: bytes, dest: Path) -> None:
        dest.parent.mkdir(parents=True, exist_ok=True)
        if dest.exists():
            shutil.rmtree(dest)
        unpack_plugin(archive, dest)
        for path in [dest, *dest.rglob("*")]:  # 几次试装共用这一份：去掉写权限，插件改不了自己的代码
            path.chmod(path.stat().st_mode & ~0o222)

    async def launch(self, label: str, plugins: Sequence[HostPlugin]) -> Launched:
        home = self._root / "trials" / _safe(label)
        await asyncio.to_thread(shutil.rmtree, home, True)
        dirs = {plugin.name: await self._plugin_dir(plugin) for plugin in plugins}
        bundles = {"@knowwork/dsh-host": self._runtime / "plugins" / "dsh-host",
                   "@knowwork/dsh-host-bundle": self._runtime / "plugins" / "host-bundle"}
        layers = extra_layers(self._runtime, os.environ.get("KNOWWORK_HOST_BUNDLES"))
        await asyncio.to_thread(install_profile, home, template=self._runtime / "profile", bundles=bundles,
                                plugins=dirs, layers=layers)
        token = secrets.token_hex(32)
        path = f"{self._node_bin}:{os.environ.get('PATH', '')}" if self._node_bin else os.environ.get("PATH", "")
        env = {**os.environ, "PATH": path, **self._env, "DSH_HOME": str(home), "KNOWWORK_HOST_TOKEN": token,
               "KNOWWORK_HOST_PORT": "0"}
        # 本机试装是一次性进程，不能继承业务服务为共享宿主开启的分区租约和持久化地址。
        for key in ("KNOWWORK_HOST_LEASE_ENABLED", "KNOWWORK_HOST_ACCESS_PROVIDER",
                    "KNOWWORK_HOST_STORAGE_BASE_URL", "KNOWWORK_HOST_CREDENTIALS_BASE_URL"):
            env.pop(key, None)
        args = ["--profile", PROFILE, *(arg for patch in self._patches for arg in ("--patch", patch))]
        proc = await asyncio.create_subprocess_exec(
            str(self._runtime / "node_modules" / ".bin" / "dsh"), *args, cwd=str(self._runtime), env=env,
            stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        tail: list[bytes] = []
        try:
            port = await asyncio.wait_for(self._ready(proc, tail), timeout=START_TIMEOUT_SECONDS)
        except (TimeoutError, LaunchFailed) as error:
            with contextlib.suppress(ProcessLookupError):
                proc.kill()
            await proc.wait()
            detail = b"".join(tail)[-4000:].decode(errors="replace")
            log.warning("trial host %s did not start: %s", label, detail[-2000:])
            await asyncio.to_thread(shutil.rmtree, home, True)
            raise LaunchFailed("试装用的宿主没有起来", detail) from error
        output = _Output(tail)
        drains = [asyncio.create_task(_drain(proc.stdout, output)), asyncio.create_task(_drain(proc.stderr, output))]
        return _Process(proc, f"http://127.0.0.1:{port}", token, drains, output,
                        lambda: shutil.rmtree(home, ignore_errors=True))

    @staticmethod
    async def _ready(proc: asyncio.subprocess.Process, tail: list[bytes]) -> int:
        assert proc.stdout is not None and proc.stderr is not None
        while True:
            line = await proc.stdout.readline()
            if not line:
                tail.append(await proc.stderr.read())
                raise LaunchFailed("宿主进程退出了")
            tail.append(line)
            try:
                parsed = json.loads(line)
            except ValueError:
                continue
            if isinstance(parsed, dict) and parsed.get("knowworkHostReady"):
                return int(parsed["port"])


async def _drain(pipe: asyncio.StreamReader | None, output: _Output) -> None:
    """一直读走宿主的输出，否则管道写满会把宿主卡住；最后一段留着（试装时找原因）。"""
    if pipe is None:
        return
    while chunk := await pipe.read(65536):
        output.add(chunk)
