"""审计页里技能的名字（2026-12-17 起）：审计记录的对象是技能编号，页面原来只能写「发布了技能 3f2a…」。

照技能列表的显示规则取名：扩展登记的、带类型名的技能（例如 SOP，技能名是自动生成的 sop-6933caea）用类型给的标题，
别的用技能名；用发布版本的清单，没发布过用草稿的。在审计查询声明了空间的事务里调，看不到的（别的空间、删了）不给，
页面退回编号。
"""

from collections.abc import Callable, Mapping, Sequence
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from .kinds import SkillKinds
from .models import Skill


def _title(kinds: SkillKinds, name: str, manifest: Mapping[str, Any] | None) -> str:
    display = kinds.display({**(manifest or {}), "name": name})
    return display.title if display is not None else name


def skill_names(kinds: SkillKinds) -> Callable[[AsyncSession, Sequence[str]], Any]:
    async def resolve(session: AsyncSession, ids: Sequence[str]) -> dict[str, str]:
        rows = (await session.execute(
            select(Skill.id, Skill.name, Skill.published_manifest, Skill.draft_manifest).where(Skill.id.in_(ids)))).all()
        return {ident: _title(kinds, name, published or draft) for ident, name, published, draft in rows}

    return resolve
