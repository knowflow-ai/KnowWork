"""云端对话的文件页：列会话工作目录里的一个目录、全工作区按名字或路径搜（照 DSH 官方文件页；宿主上挂官方工作区文件，
读的是会话容器，见对话服务的 list_workspace / search_workspace）。

容器没起的（还没跑过命令、已被空闲回收）不为看一眼去起它，标明 started=False：工作区不挂卷，容器回收后里面的文件就没了，
只有回合结束时收进存储的产物（交付过的文件）还在，这时按它们的路径拼出目录层级来列、在它们里面搜，点开按路径读到的就是
收好的那份（files.py 的 delivered_at）。页面据 started 说明工作目录已回收、列的是交付过的文件。
在用户电脑上执行的对话由桌面端读本机，不走这里。
"""

from collections.abc import Awaitable, Callable
from dataclasses import dataclass

from ..artifacts.service import DeliveredFile
from ..conversations.constants import DEVICE_SOURCE
from ..conversations.models import Conversation
from ..kernel.contract import (
    WorkspaceEntry,
    WorkspaceFileStat,
    WorkspaceListing,
    WorkspaceMatch,
    WorkspaceSearch,
    WorkspaceSearchResult,
)
from ..sandbox.contract import SessionSandbox
from .files import FilesOnDevice

Lister = Callable[[Conversation, str], Awaitable[WorkspaceListing]]
Searcher = Callable[[Conversation, WorkspaceSearch], Awaitable[WorkspaceSearchResult]]
Stater = Callable[[Conversation, str], Awaitable[WorkspaceFileStat]]
Delivered = Callable[[Conversation], Awaitable[tuple[DeliveredFile, ...]]]


@dataclass(frozen=True)
class Listed:
    started: bool
    listing: WorkspaceListing


@dataclass(frozen=True)
class Found:
    started: bool
    result: WorkspaceSearchResult


@dataclass(frozen=True)
class Stated:
    """文件的新旧：容器没起时没有版本号（容器里的文件不会自己变，文件标签不用重新读）"""

    started: bool
    stat: WorkspaceFileStat | None


def delivered_listing(files: tuple[DeliveredFile, ...], path: str) -> WorkspaceListing:
    """交付过的文件里 path 这一层的直接子项：更深的拼成目录，文件夹在前、各按名字排。"""
    prefix = f"{path}/" if path else ""
    folders: set[str] = set()
    found: dict[str, int] = {}
    for file in files:
        if not file.path.startswith(prefix):
            continue
        head, nested, _ = file.path[len(prefix):].partition("/")
        if not head:
            continue
        if nested:
            folders.add(head)
        else:
            found[head] = file.size
    entries = ([WorkspaceEntry(name=name, type="directory") for name in sorted(folders)]
               + [WorkspaceEntry(name=name, type="file", size=size) for name, size in sorted(found.items())])
    return WorkspaceListing(path=path, entries=tuple(entries))


def delivered_search(files: tuple[DeliveredFile, ...], request: WorkspaceSearch) -> WorkspaceSearchResult:
    """在交付过的文件里搜，规则同官方：不带 / 比文件名、带 / 比相对路径，不分大小写；排除的目录、隐藏文件照请求跳过。"""
    query = request.query.lower()
    excluded = tuple(p.strip("/") for p in request.excluded_paths if p.strip("/"))

    def wanted(path: str) -> bool:
        if any(path == p or path.startswith(f"{p}/") for p in excluded):
            return False
        if not request.include_hidden and any(part.startswith(".") for part in path.split("/")):
            return False
        target = path if "/" in query else path.rsplit("/", 1)[-1]
        return query in target.lower()

    return WorkspaceSearchResult(matches=tuple(WorkspaceMatch(path=f.path, type="file") for f in files if wanted(f.path)))


class WorkspaceBrowser:
    def __init__(self, sandbox: SessionSandbox, lister: Lister, searcher: Searcher, *, stater: Stater,
                 delivered: Delivered | None = None) -> None:
        """stater：文件的版本号（文件标签看文件变没变）。delivered：这段对话交付过的文件（产物）；容器不在时列、搜它们。
        不给时容器不在就是空的。"""
        self._sandbox = sandbox
        self._lister = lister
        self._searcher = searcher
        self._stater = stater
        self._delivered = delivered

    async def _started(self, conversation: Conversation) -> bool:
        if conversation.source == DEVICE_SOURCE:
            raise FilesOnDevice(conversation.id)
        return await self._sandbox.started(conversation.workspace_id, conversation.id)

    async def _delivered_files(self, conversation: Conversation) -> tuple[DeliveredFile, ...]:
        return await self._delivered(conversation) if self._delivered is not None else ()

    async def list(self, conversation: Conversation, path: str) -> Listed:
        if not await self._started(conversation):
            return Listed(started=False, listing=delivered_listing(await self._delivered_files(conversation), path))
        return Listed(started=True, listing=await self._lister(conversation, path))

    async def search(self, conversation: Conversation, request: WorkspaceSearch) -> Found:
        if not await self._started(conversation):
            return Found(started=False, result=delivered_search(await self._delivered_files(conversation), request))
        return Found(started=True, result=await self._searcher(conversation, request))

    async def stat(self, conversation: Conversation, path: str) -> Stated:
        if not await self._started(conversation):
            return Stated(started=False, stat=None)
        return Stated(started=True, stat=await self._stater(conversation, path))
