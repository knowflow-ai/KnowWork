"""左栏菜单的空间设置：成员读，空间所有者和管理员改。

这里只存「哪个地址放哪一段、什么顺序」，不认具体菜单：有哪些菜单由前端按启用的模块定，多出来的（模块停用了）留着位置，
没提到的（新出现的）前端排在左栏最后。放到「不显示」不是收权限，页面和接口照常按授权判断。
"""

from collections.abc import Sequence
from typing import Protocol

from sqlalchemy import delete, func, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import async_sessionmaker

from ..access.vocab import WORKSPACE_RESOURCE, Action
from ..db.base import in_workspace
from .models import SidebarMenu


class AccessChecker(Protocol):
    def check(self, user_id: str, workspace_id: str, resource: str, action: str) -> bool: ...


class Forbidden(Exception):
    """不是空间所有者或管理员。"""


class SidebarMenuService:
    def __init__(self, sessionmaker: async_sessionmaker, access: AccessChecker) -> None:
        self._sessions = sessionmaker
        self._access = access

    def _require_admin(self, actor: str, workspace_id: str) -> None:
        if not self._access.check(actor, workspace_id, WORKSPACE_RESOURCE, Action.EDIT):
            raise Forbidden()

    async def view(self, workspace_id: str) -> list[dict[str, str]] | None:
        """None 是没设过。"""
        with in_workspace(workspace_id):
            async with self._sessions() as session:
                return await session.scalar(select(SidebarMenu.items).where(SidebarMenu.workspace_id == workspace_id))

    async def save(self, actor: str, workspace_id: str, items: Sequence[dict[str, str]]) -> None:
        self._require_admin(actor, workspace_id)
        values = {"items": list(items), "updated_by": actor}
        with in_workspace(workspace_id):
            async with self._sessions.begin() as session:
                await session.execute(
                    insert(SidebarMenu).values(workspace_id=workspace_id, **values)
                    .on_conflict_do_update(index_elements=["workspace_id"], set_={**values, "updated_at": func.now()}))

    async def reset(self, actor: str, workspace_id: str) -> None:
        self._require_admin(actor, workspace_id)
        with in_workspace(workspace_id):
            async with self._sessions.begin() as session:
                await session.execute(delete(SidebarMenu).where(SidebarMenu.workspace_id == workspace_id))
