"""插件的页面（方案 tech-design-plugin-redesign 5.3）：列出这个人用得上的页面、取页面代码、替页面调插件的后端。

网页端只认进共享宿主的空间插件（UploadService.cloud_rows：对他生效、试装通过的就是现在这份包）。桌面端来列时加上只在这台电脑上
跑的（个人插件、只适用于桌面端的空间插件）：代码照样从这里取，后端在本机宿主里，页面经桌面端调它（on_device），不经这里。
后端方法能不能给页面调，由宿主按官方 Remote 标记判断。
"""

import asyncio
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Protocol

from ..kernel.contract import ImOwner, PluginPageCall, PluginPageResult, UploadRef
from .archive import read_files
from .models import TARGET_CLOUD, TARGET_DEVICE, PluginInstallation
from .page_manifest import MAX_CLIENT_BYTES

CACHE_BYTES = 64 * 1024 * 1024


class Uploads(Protocol):
    async def cloud_rows(self, workspace_id: str, user_id: str) -> tuple[PluginInstallation, ...]: ...

    async def effective_rows(self, workspace_id: str, user_id: str, target: str) -> tuple[PluginInstallation, ...]: ...

    async def shelf_rows(self, workspace_id: str, user_id: str) -> tuple[PluginInstallation, ...]: ...

    async def blob(self, digest: str) -> bytes: ...


class Kernel(Protocol):
    async def call_plugin_page(self, call: PluginPageCall) -> PluginPageResult: ...


class PageNotFound(Exception):
    """插件没有对他生效，或没有页面、没有后端。"""


@dataclass(frozen=True)
class PluginPage:
    id: str
    name: str
    title: str
    digest: str
    service: str  # 后端的服务名：页面里的 ctx.remote.<service>；没有后端是空
    external: tuple[str, ...]  # 要平台另外给的共享模块（antd 这类用到才下载的）
    default_hidden: bool  # 未配置菜单位置时，是否只出现在插件页
    on_device: bool  # 后端在他电脑上的本机宿主里，页面经桌面端调


@dataclass(frozen=True)
class UsablePlugin:
    id: str
    name: str
    title: str
    tools: tuple[str, ...]


def _has_client(row: PluginInstallation) -> bool:
    return bool((row.page or {}).get("client"))


def _with_code(digest: str, rows: tuple[PluginInstallation, ...]) -> PluginInstallation | None:
    return next((row for row in rows if row.archive_digest == digest and _has_client(row)), None)


def _page(row: PluginInstallation, *, on_device: bool) -> PluginPage:
    return PluginPage(id=row.id, name=row.plugin, title=row.title or row.plugin, digest=row.archive_digest or "",
                      service=str((row.page.get("backend") or {}).get("service") or ""),
                      default_hidden=bool(row.page.get("default_hidden")),
                      external=tuple(row.page["client"].get("external") or ()), on_device=on_device)


class PluginPages:
    def __init__(self, uploads: Uploads, kernel: Kernel, issue_token: Callable[[str, str], str]) -> None:
        """issue_token(空间, 人) 签插件数据令牌：后端存取数据时带着它，只能碰这个人的。"""
        self._uploads = uploads
        self._kernel = kernel
        self._issue = issue_token
        self._code: OrderedDict[str, bytes] = OrderedDict()

    async def _rows(self, workspace_id: str, user_id: str) -> tuple[tuple[PluginInstallation, ...], tuple[PluginInstallation, ...]]:
        """（后端在云端的，只在他电脑上跑的）：两边都能跑的用云端那份，网页和桌面端看到的是同一个版本。"""
        cloud = await self._uploads.cloud_rows(workspace_id, user_id)
        names = {row.plugin for row in cloud}
        device = await self._uploads.effective_rows(workspace_id, user_id, TARGET_DEVICE)
        return cloud, tuple(row for row in device if row.plugin not in names)

    async def usable(self, workspace_id: str, user_id: str, *, device: bool) -> tuple[UsablePlugin, ...]:
        """他的云端对话（device 是本机对话）里装着的上传插件，有没有页面都列。"""
        rows = (await self._uploads.effective_rows(workspace_id, user_id, TARGET_DEVICE) if device
                else await self._uploads.cloud_rows(workspace_id, user_id))
        return tuple(UsablePlugin(id=row.id, name=row.plugin, title=row.title or row.plugin,
                                  tools=tuple(row.declared_tools or ())) for row in rows)

    async def listing(self, workspace_id: str, user_id: str, *, device: bool = False) -> tuple[PluginPage, ...]:
        """device：桌面端来列，加上只在他电脑上跑的。"""
        cloud, local = await self._rows(workspace_id, user_id)
        return (*(_page(row, on_device=False) for row in cloud if _has_client(row)),
                *(_page(row, on_device=True) for row in (local if device else ()) if _has_client(row)))

    async def shelf(self, workspace_id: str, user_id: str) -> tuple[PluginPage, ...]:
        """空间里上架的全部插件页面，管理员排左栏菜单用；不是管理员是空的。只为列出菜单，后端照样只给插件对他生效的人调。"""
        return tuple(_page(row, on_device=TARGET_CLOUD not in row.targets or row.trialed_digest != row.archive_digest)
                     for row in await self._uploads.shelf_rows(workspace_id, user_id) if _has_client(row))

    async def code(self, workspace_id: str, user_id: str, digest: str) -> bytes:
        """页面代码。按包的摘要取：换了版本地址就变，浏览器可以一直缓存。"""
        cloud, local = await self._rows(workspace_id, user_id)
        row = _with_code(digest, (*cloud, *local)) or _with_code(digest, await self._uploads.shelf_rows(workspace_id, user_id))
        if row is None:
            raise PageNotFound(digest)
        if digest in self._code:
            self._code.move_to_end(digest)
            return self._code[digest]
        file = str(row.page["client"]["file"])
        found = await asyncio.to_thread(read_files, await self._uploads.blob(digest),
                                        lambda path: MAX_CLIENT_BYTES if path == file else None)
        if file not in found:
            raise PageNotFound(digest)
        self._code[digest] = found[file]
        while sum(map(len, self._code.values())) > CACHE_BYTES and len(self._code) > 1:
            self._code.popitem(last=False)
        return found[file]

    async def call(self, workspace_id: str, user_id: str, plugin_id: str, method: str, args: list[Any]) -> PluginPageResult:
        row = next((row for row in await self._uploads.cloud_rows(workspace_id, user_id) if row.id == plugin_id), None)
        if row is None or not (row.page or {}).get("backend"):
            raise PageNotFound(plugin_id)
        return await self._kernel.call_plugin_page(PluginPageCall(
            plugin=UploadRef(name=row.plugin, digest=row.archive_digest or ""), method=method, args=tuple(args),
            owner=ImOwner(workspace_id=workspace_id, user_id=user_id), token=self._issue(workspace_id, user_id)))
