"""插件界面（方案 tech-design-user-plugins §5、§11）：列出这个人生效的插件里带的界面、取界面文件、核对界面要调的操作。

界面的源码（ui/ 下的 .jsx）就在插件包里（上传时按清单检查过，ui_manifest.py），按需从压缩包里取出来交给页面，页面放进
沙箱 iframe 由插件界面运行时编译、挂上；同一份包
（按摘要寻址）的同一个文件在进程里缓存着。界面能调的操作只有这个插件清单里列的工具（含只给界面的）：插件要对他生效，
工具要在清单里；云端还有试装确认过这些工具确实是这个插件自己登记的（trial_job.py）。
"""

import asyncio
from collections import OrderedDict
from dataclasses import dataclass
from typing import Any, Protocol

from .archive import read_files
from .models import TARGET_CLOUD, TARGETS, PluginInstallation
from .ui_manifest import MAX_UI_BYTES, MAX_UI_FILE_BYTES, UI_FILE_SUFFIXES

CACHE_SIZE = 64
# 一个界面包最大 16MB 多（入口加 ui/ 下的文件），只按条数限会占到 1GB：再按内容总量限一道（最近用的那个总留着）
CACHE_BYTES = 64 * 1024 * 1024


class Uploads(Protocol):
    async def effective_rows(self, workspace_id: str, user_id: str, target: str) -> tuple[PluginInstallation, ...]: ...
    async def cloud_rows(self, workspace_id: str, user_id: str) -> tuple[PluginInstallation, ...]: ...

    async def blob(self, digest: str) -> bytes: ...


class UiNotFound(Exception):
    """插件不生效、没有这个界面、界面文件取不出来。"""


class ToolRefused(Exception):
    """界面要调的工具不在这个插件的清单里，或插件对他不生效。message 直接给人看。"""


@dataclass(frozen=True)
class UiNetwork:
    """部署对插件界面联网的开关（config.plugin_ui_network、plugin_ui_domains）：列界面时按它筛清单里声明的地址，页面只按
    这里给的生成内容安全策略，插件自己绕不过去。默认关：声明了也不生效。"""

    enabled: bool = False
    allowed: tuple[str, ...] = ()  # 部署允许的地址；空的是不限（按清单）

    @classmethod
    def parse(cls, mode: str, domains: str) -> "UiNetwork":
        return cls(enabled=mode == "on",
                   allowed=tuple(item.strip().lower() for item in domains.split(",") if item.strip()))

    def domains(self, declared: object) -> list[str]:
        if not self.enabled or not isinstance(declared, list):
            return []
        wanted = [str(item).lower() for item in declared]
        if not self.allowed or "*" in self.allowed:
            return wanted
        if "*" in wanted:
            return list(self.allowed)
        return [item for item in wanted if any(_covers(rule, item) for rule in self.allowed)]

    def ui(self, entry: dict[str, Any]) -> dict[str, Any]:
        """交给页面的界面：地址按部署筛过，筛完没有的不带这一项。"""
        plain = {key: value for key, value in entry.items() if key not in ("connectDomains", "resourceDomains")}
        kept = {key: self.domains(entry.get(key)) for key in ("connectDomains", "resourceDomains")}
        return {**plain, **{key: value for key, value in kept.items() if value}}


def _covers(rule: str, item: str) -> bool:
    """部署允许的一条（https://*.corp.com）管不管得住清单里的一个地址（https://a.corp.com、https://*.corp.com）。"""
    if rule == item:
        return True
    scheme, _, host = rule.partition("://")
    if not host.startswith("*."):
        return False
    item_scheme, _, item_host = item.partition("://")
    # 去掉清单里的通配前缀再比后缀：a.corp.com、*.corp.com、*.a.corp.com 都在 *.corp.com 里，corp.com 本身不在（同 CSP）
    return item_scheme == scheme and item_host.removeprefix("*").endswith(host[1:])


@dataclass(frozen=True)
class UiBundle:
    """一个界面交给页面的东西：入口源码、入口的路径（相对 import 按它解析），和 ui/ 下其他界面用得上的文件（路径 → 内容）。"""

    app: str
    path: str
    files: dict[str, str]


@dataclass(frozen=True)
class PluginWithUi:
    id: str
    name: str
    title: str
    version: str
    tools: tuple[str, ...]  # 界面能调的（清单里的全部工具）
    ui: tuple[dict[str, Any], ...]
    # 包的摘要：页面按它缓存界面源码、换了就重新加载（创造模式里同名装回去时版本号常常不变，按版本认会一直用旧的）
    digest: str = ""


class PluginUis:
    def __init__(self, uploads: Uploads, network: UiNetwork | None = None) -> None:
        self._uploads = uploads
        self._network = network or UiNetwork()
        self._files: OrderedDict[tuple[str, str], UiBundle] = OrderedDict()
        self._cached = 0  # 缓存里界面包的内容总量（字符数）

    async def listing(self, workspace_id: str, user_id: str, target: str) -> tuple[PluginWithUi, ...]:
        """target 这种对话（cloud、device）里对他生效的插件，有界面的带上界面（没界面的 ui 是空的：输入框 @ 插件要列它们，
        @ 了这一问优先用它的工具）。云端的只列云端真装着的（UploadService.cloud_rows）。"""
        rows = await self._rows_for(workspace_id, user_id, target)
        return tuple(PluginWithUi(id=row.id, name=row.plugin, title=row.title or row.plugin, version=row.version,
                                  tools=tuple(row.declared_tools or ()),
                                  ui=tuple(self._network.ui(item) for item in (row.ui or ()) if item.get("app")),
                                  digest=row.archive_digest or "")
                     for row in rows)

    async def _rows_for(self, workspace_id: str, user_id: str, target: str) -> tuple[PluginInstallation, ...]:
        if target == TARGET_CLOUD:
            return await self._uploads.cloud_rows(workspace_id, user_id)
        return await self._uploads.effective_rows(workspace_id, user_id, target)

    async def _row(self, workspace_id: str, user_id: str, plugin_id: str) -> PluginInstallation | None:
        for target in TARGETS:
            for row in await self._uploads.effective_rows(workspace_id, user_id, target):
                if row.id == plugin_id:
                    return row
        return None

    async def app(self, workspace_id: str, user_id: str, plugin_id: str, ui_id: str) -> UiBundle:
        """界面的源码，连同 ui/ 下其他界面用得上的文件（库、样式、数据：入口相对路径 import 它们，方案 tech-design-plugin-ui 8.3）。
        清单是旧写法（HTML 文件、视图工具，没有 app）的没有源码可取，当作没有这个界面。"""
        row = await self._row(workspace_id, user_id, plugin_id)
        entry = next((item for item in (row.ui or ()) if item.get("id") == ui_id), None) if row is not None else None
        if row is None or entry is None or not row.archive_digest or not entry.get("app"):
            raise UiNotFound(f"{plugin_id}/{ui_id}")
        key = (row.archive_digest, str(entry["app"]))
        if key in self._files:
            self._files.move_to_end(key)
            return self._files[key]
        data = await self._uploads.blob(row.archive_digest)
        bundle = await asyncio.to_thread(_bundle, data, key[1])
        if bundle is None:
            raise UiNotFound(f"{plugin_id}/{ui_id}")
        self._files[key] = bundle
        self._cached += _weight(bundle)
        while len(self._files) > CACHE_SIZE or (self._cached > CACHE_BYTES and len(self._files) > 1):
            self._cached -= _weight(self._files.popitem(last=False)[1])
        return bundle

    async def tool_owner(self, workspace_id: str, user_id: str, plugin_id: str, tool: str, target: str) -> str:
        """界面要调 tool：插件在 target 这种对话里对他生效、tool 在清单里，返回插件包名（宿主按它核对插件在运行）。"""
        rows = await self._rows_for(workspace_id, user_id, target)
        row = next((item for item in rows if item.id == plugin_id), None)
        if row is None:
            raise ToolRefused("这个插件没有对你启用，或者不适用于这种对话")
        if tool not in (row.declared_tools or ()):
            raise ToolRefused(f"插件 {row.title or row.plugin} 的界面不能调 {tool}：它不在插件清单里")
        return row.plugin


def _bundle(data: bytes, app: str) -> UiBundle | None:
    """一趟读出入口和 ui/ 下其他界面用得上的文件（上传时按清单检查过大小，ui_manifest.py）；入口取不出来是 None。"""
    def limit(path: str) -> int | None:
        if path == app:
            return MAX_UI_BYTES
        return MAX_UI_FILE_BYTES if path.startswith("ui/") and path.endswith(UI_FILE_SUFFIXES) else None

    found = read_files(data, limit)
    if app not in found:
        return None
    files = {path: found[path].decode("utf-8", errors="replace") for path in sorted(found) if path != app}
    return UiBundle(app=found[app].decode("utf-8", errors="replace"), path=app, files=files)


def _weight(bundle: UiBundle) -> int:
    return len(bundle.app) + sum(len(text) for text in bundle.files.values())
