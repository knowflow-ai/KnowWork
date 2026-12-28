"""固定到侧栏的插件（使用端侧栏「插件」下面的那几个），预置插件和上传的插件共用。

两层：管理员给所有人固定（登记在 plugin_installation.pinned，只能是默认安装的：没装的人点了也用不了，改掉默认安装、下架时
跟着取消）；各人自己的（plugin_pin）只记和默认不一样的选择：自己固定的，和不要管理员固定的那个。所以管理员没固定时，
自己取消就是删掉记录，不留「不要」：以后管理员固定了照样看得到。固定不等于装着，没装、用不了的由页面不列。
"""

from collections.abc import Mapping
from typing import Any

from sqlalchemy import delete, func, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import async_sessionmaker

from ..db.base import in_workspace
from .models import MODE_ON, PluginPin


def with_pin(changes: Mapping[str, Any], pinned: bool | None) -> dict[str, Any]:
    """管理员改一个插件时，档和「给所有人固定」一起定：固定了就是默认安装；改成别的档（含下架）就不再固定。"""
    if pinned:
        return {**changes, "mode": MODE_ON, "pinned": True}
    if pinned is False or changes.get("mode", MODE_ON) != MODE_ON:
        return {**changes, "pinned": False}
    return dict(changes)


async def own_pins(sessions: async_sessionmaker, workspace_id: str, user_id: str) -> dict[str, bool]:
    """他自己定的：真是固定了，假是不要管理员固定的那个；没动过的没有。键是插件名（预置的是目录里的键）。"""
    with in_workspace(workspace_id):
        async with sessions() as session:
            rows = await session.execute(select(PluginPin.plugin, PluginPin.pinned).where(
                PluginPin.workspace_id == workspace_id, PluginPin.user_id == user_id))
    return dict(rows.all())


async def set_own_pin(sessions: async_sessionmaker, workspace_id: str, user_id: str, plugin: str, pinned: bool, *,
                      for_all: bool) -> None:
    """自己固定、取消固定。for_all：管理员给所有人固定着，取消要记下来。"""
    with in_workspace(workspace_id):
        async with sessions.begin() as session:
            if not pinned and not for_all:
                await session.execute(delete(PluginPin).where(
                    PluginPin.workspace_id == workspace_id, PluginPin.user_id == user_id, PluginPin.plugin == plugin))
                return
            await session.execute(
                insert(PluginPin).values(workspace_id=workspace_id, user_id=user_id, plugin=plugin, pinned=pinned)
                .on_conflict_do_update(index_elements=["workspace_id", "user_id", "plugin"],
                                       set_={"pinned": pinned, "updated_at": func.now()}))
