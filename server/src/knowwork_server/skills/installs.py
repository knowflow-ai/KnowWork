"""技能市场：各人装了、卸了哪些管理员上架的技能（和插件同一套规则）。

- 上架：空间技能是已发布、已启用；企业技能、内置技能是没在本空间下架；
- 默认安装的替成员装好，其余由成员自己装。没有记录就看默认安装，装过、卸过的按自己的选择（skill_switch）；管理员取消
  默认安装、下架再上架，都不改各人的选择；
- 会话清单只收装了的（catalog.py）。例外是这段对话的范围点了名的（例如专家带的技能）：是专家要用，不看使用的人装没装；
- 个人技能不在市场里，没有装没装，只有启停。
"""

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from ..access.rls import set_workspace
from .models import SkillSwitch

Switches = Mapping[str, bool]


async def switches_in(session: AsyncSession, workspace_id: str, user_id: str) -> dict[str, bool]:
    """这个人在本空间的选择（键 → 装没装），用调用方的事务（行级安全变量切到这个空间）。"""
    await set_workspace(session, workspace_id)
    rows = (await session.scalars(select(SkillSwitch).where(
        SkillSwitch.workspace_id == workspace_id, SkillSwitch.user_id == user_id))).all()
    return {row.skill_key: row.installed for row in rows}


async def switch(sessionmaker: async_sessionmaker, workspace_id: str, user_id: str, key: str, installed: bool) -> None:
    async with sessionmaker() as session, session.begin():
        await set_workspace(session, workspace_id)
        await session.execute(insert(SkillSwitch).values(
            workspace_id=workspace_id, user_id=user_id, skill_key=key, installed=installed).on_conflict_do_update(
            index_elements=["workspace_id", "user_id", "skill_key"],
            set_={"installed": installed, "updated_at": func.now()}))


@dataclass(frozen=True)
class MarketSkill:
    """市场里的一个技能，和这个人装没装。"""

    key: str
    name: str
    description: str
    source: str  # platform | workspace | bundled
    version: str
    category: str
    installed: bool
    user_invocable: bool
    inactive: str | None = None  # 装了却进不了会话的原因（catalog.py 的 Skipped）
    kind: str | None = None
    kind_definition: dict[str, Any] | None = None

    def to_json(self) -> dict[str, Any]:
        return {"key": self.key, "name": self.name, "description": self.description, "source": self.source,
                "version": self.version, "category": self.category, "installed": self.installed,
                "userInvocable": self.user_invocable, "inactive": self.inactive}


__all__: Sequence[str] = ("MarketSkill", "Switches", "switch", "switches_in")
