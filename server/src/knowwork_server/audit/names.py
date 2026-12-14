"""审计记录里对象和所在对话的名字（2026-12-11 起）：审计页拼成「tom 在对话『查找绿毛怪相关资料』里调用了
知识库检索」，原来只有对象类型和编号。查一页时按编号批量取：对话标题、成员与用户的名字（没名字用邮箱）、部门、用户组。
找不到的（删了）给空，页面退回编号。扩展的资源（知识库、数据源……）由扩展登记取名函数（NameResolvers，
ApiContext.audit_names），在同一个事务里调；某一类取名出错只记日志，这一类退回编号，不影响整页。
"""

import logging
from collections.abc import Awaitable, Callable, Iterable, Mapping, Sequence

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from ..access.models import Department, UserGroup
from ..conversations.models import Conversation
from ..identity.models import User
from .models import AuditLog

log = logging.getLogger(__name__)

_CONVERSATION, _PEOPLE = ("conversation",), ("member", "user")
BUILTIN_TYPES = frozenset({"conversation", "member", "user", "department", "group"})

# 取名函数：在审计查询的事务里（已声明空间）按编号批量取名字，取不到的不出现在结果里
Resolver = Callable[[AsyncSession, Sequence[str]], Awaitable[Mapping[str, str]]]


class NameResolvers:
    """扩展登记自己资源类型的取名函数：names.add("knowledge_base", 函数)。内置的类型不能顶替，同一类只能登记一次。"""

    def __init__(self) -> None:
        self._by_type: dict[str, Resolver] = {}

    def add(self, resource_type: str, resolver: Resolver) -> None:
        if resource_type in BUILTIN_TYPES or resource_type in self._by_type:
            raise ValueError(f"审计取名已经有 {resource_type} 了")
        self._by_type[resource_type] = resolver

    async def resolve(self, session: AsyncSession, rows: Sequence[AuditLog]) -> dict[tuple[str, str], str]:
        found: dict[tuple[str, str], str] = {}
        for kind, resolver in self._by_type.items():
            ids = sorted({r.resource_id for r in rows if r.resource_type == kind and r.resource_id})
            if not ids:
                continue
            try:
                async with session.begin_nested():  # 出错只回滚这一段，不连累同一事务里别的查询
                    names = await resolver(session, ids)
            except Exception:
                log.exception("audit name lookup failed for %s", kind)
                continue
            found.update({(kind, ident): name for ident, name in names.items() if ident in ids and name})
        return found


async def _titles(session: AsyncSession, ids: Iterable[str]) -> dict[str, str]:
    wanted = list({i for i in ids if i})
    if not wanted:
        return {}
    rows = (await session.execute(select(Conversation.id, Conversation.title).where(Conversation.id.in_(wanted)))).all()
    return {row_id: title for row_id, title in rows if title}


async def _people(session: AsyncSession, ids: Iterable[str]) -> dict[str, str]:
    wanted = list({i for i in ids if i})
    if not wanted:
        return {}
    label = func.coalesce(func.nullif(User.name, ""), User.email)
    rows = (await session.execute(select(User.id, label).where(User.id.in_(wanted)))).all()
    return {row_id: name for row_id, name in rows if name}


async def _named(session: AsyncSession, model, ids: Iterable[str]) -> dict[str, str]:
    wanted = list({i for i in ids if i})
    if not wanted:
        return {}
    rows = (await session.execute(select(model.id, model.name).where(model.id.in_(wanted)))).all()
    return dict(rows)


async def names_for(session: AsyncSession, rows: Sequence[AuditLog], extra: NameResolvers | None = None,
                    ) -> tuple[dict[tuple[str, str], str], dict[str, str]]:
    """（对象类型, 编号）→ 名字，会话编号 → 对话标题。在调用方声明了空间的事务里调。"""
    def ids(*kinds: str) -> list[str]:
        return [r.resource_id for r in rows if r.resource_type in kinds and r.resource_id]

    titles = await _titles(session, [*ids(*_CONVERSATION), *(r.session_id for r in rows if r.session_id)])
    people = await _people(session, ids(*_PEOPLE))
    departments = await _named(session, Department, ids("department"))
    groups = await _named(session, UserGroup, ids("group"))
    by_kind = {"conversation": titles, "member": people, "user": people, "department": departments, "group": groups}
    resources = {(r.resource_type, r.resource_id): name for r in rows if r.resource_type and r.resource_id
                 for name in [by_kind.get(r.resource_type, {}).get(r.resource_id)] if name}
    sessions = {r.session_id: titles[r.session_id] for r in rows if r.session_id and r.session_id in titles}
    if extra is not None:
        resources = {**resources, **await extra.resolve(session, rows)}
    return resources, sessions
