"""扩展提供的沙箱后端。

自带的只有 Docker（docker_backend.py，单机部署）。别的后端由扩展提供：扩展对象上声明
`sandbox_backends = {"<后端名>": 提供者}`（可选属性，见 extensions/contract.py），部署时
`KNOWWORK_SANDBOX_BACKEND=<后端名>` 选它，会话沙箱、Office 编辑器都建在它上面；`KNOWWORK_PLUGIN_TRIAL=<后端名>`
让插件试装的一次性宿主也起在它上面（要会话沙箱用的是同一种后端）。

后端自己的配置（连哪、放在哪、拉镜像的凭据等）由扩展自己读，这里只给通用的 SandboxSettings。
"""

from collections.abc import Mapping
from typing import TYPE_CHECKING, Protocol

from .backend import SandboxBackend
from .config import SandboxSettings

if TYPE_CHECKING:
    from ..hosts.launcher import HostLauncher


class SandboxBackendProvider(Protocol):
    def build(self, settings: SandboxSettings) -> SandboxBackend:
        """建一个后端。会话沙箱建一个、Office 编辑器另建一个（各自的连接，各自关）。"""
        ...

    def trial_launcher(self, backend: SandboxBackend, *, image: str, memory_bytes: int,
                       env: Mapping[str, str]) -> "HostLauncher":
        """插件试装的一次性宿主起在这种后端上。backend 是会话沙箱建的那个；image 是宿主镜像，env 是宿主的环境变量
        （回调业务服务的地址等，hosts/assembly.py 的 host_env）。"""
        ...


Providers = Mapping[str, SandboxBackendProvider]
NO_PROVIDERS: Providers = {}


def provider_of(name: str, providers: Providers, *, setting: str) -> SandboxBackendProvider:
    """按名字找扩展提供的后端；没装提供它的扩展时报配置错，说清是哪个环境变量。"""
    found = providers.get(name)
    if found is None:
        raise ValueError(f"{setting}={name}：没有装提供这种后端的扩展（自带的只有 docker）")
    return found


__all__ = ["NO_PROVIDERS", "Providers", "SandboxBackendProvider", "provider_of"]
