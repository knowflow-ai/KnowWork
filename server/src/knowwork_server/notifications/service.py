"""站内通知：发给一个人、关于一个对象的一句话，点了跳到那一页、标已读。

- 发：notify() 在调用方的事务里写（同任务入队：业务结果和通知一起提交），扩展直接引用这个函数。同一个人同一个去重键
  只有一条，重发不重复；merge 时同一种、同一个对象没读的并成一条：件数加上、标题和说明换成这次的、时间提到现在，
  读过以后再有新的才另起一条（新建议一条条来，不刷屏）；
- 看：本人最近 RETAIN_DAYS 天的，新的在前，最多 LIST_LIMIT 条；有没有未读给页面画小圆点；
- 标已读：点一条时标那一条，或全部标已读；
- 清：人被移出空间时删他在这个空间的（access.on_member_removed）；发通知时顺手删这个空间 RETAIN_DAYS 天前的，不另起
  任务（现成的保留清理只有审计那一套）。
链接只收站内地址（以 / 开头、不以 // 开头）：通知是后台写的，点了在本站里跳，不能被拿去跳到外面。
"""

import uuid
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta

from sqlalchemy import delete, func, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from ..db.base import in_workspace
from .models import Notification

RETAIN_DAYS = 90
SHOWN_DAYS = 30
LIST_LIMIT = 50


@dataclass(frozen=True)
class NotificationView:
    id: str
    kind: str
    object: str
    title: str
    body: str
    link: str
    created_at: datetime
    read: bool
    count: int


def _view(row: Notification) -> NotificationView:
    return NotificationView(id=row.id, kind=row.kind, object=row.object, title=row.title, body=row.body, link=row.link,
                            created_at=row.created_at, read=row.read_at is not None, count=row.count)


def internal_link(link: str) -> str:
    if not link.startswith("/") or link.startswith("//"):
        raise ValueError(f"通知只能链到站内地址：{link!r}")
    return link


async def notify(session: AsyncSession, workspace_id: str, user_ids: Iterable[str], *, kind: str, title: str,
                 link: str, object: str = "", body: str = "", dedupe: str | None = None, merge: bool = False,
                 count: int = 1) -> int:
    """给这几个人各发一条（在调用方声明了空间的事务里）；返回发到了几个人（去重键已有的不算）。
    merge：这个人同一种、同一个对象已经有没读的，就并进那一条（件数加 count、标题说明换成这次的、时间提到现在）。"""
    users = list(dict.fromkeys(u for u in user_ids if u))
    if not users:
        return 0
    title, body, link = title[:300], body[:1000], internal_link(link)[:500]
    await purge(session, workspace_id)
    merged: set[str] = set()
    if merge:
        result = await session.execute(update(Notification).where(
            Notification.workspace_id == workspace_id, Notification.user_id.in_(users), Notification.kind == kind,
            Notification.object == object[:200], Notification.read_at.is_(None),
        ).values(count=Notification.count + count, title=title, body=body, link=link, created_at=func.now())
            .returning(Notification.user_id))
        merged = set(result.scalars().all())
    rows = [{"id": f"ntf_{uuid.uuid4().hex[:24]}", "workspace_id": workspace_id, "user_id": user, "kind": kind,
             "object": object[:200], "title": title, "body": body, "count": count, "link": link, "dedupe": dedupe}
            for user in users if user not in merged]
    if not rows:
        return len(merged)
    result = await session.execute(insert(Notification).values(rows).on_conflict_do_nothing(
        constraint="uq_notification_dedupe").returning(Notification.id))
    return len(merged) + len(result.all())


async def purge(session: AsyncSession, workspace_id: str, *, days: int = RETAIN_DAYS) -> None:
    """删掉这个空间 days 天前的通知（在调用方声明了空间的事务里）。"""
    await session.execute(delete(Notification).where(
        Notification.workspace_id == workspace_id, Notification.created_at < func.now() - timedelta(days=days)))


class NotificationService:
    def __init__(self, sessionmaker: async_sessionmaker) -> None:
        self._sessions = sessionmaker

    async def mine(self, user_id: str, workspace_id: str) -> tuple[tuple[NotificationView, ...], bool]:
        """本人最近的通知（新的在前），和有没有未读。"""
        mine = (Notification.workspace_id == workspace_id, Notification.user_id == user_id,
                Notification.created_at >= func.now() - timedelta(days=SHOWN_DAYS))
        with in_workspace(workspace_id):
            async with self._sessions() as session:
                rows = (await session.scalars(select(Notification).where(*mine)
                                              .order_by(Notification.created_at.desc()).limit(LIST_LIMIT))).all()
                unread = await session.scalar(select(func.count()).select_from(Notification).where(
                    *mine, Notification.read_at.is_(None)))
        return tuple(_view(row) for row in rows), bool(unread)

    async def read(self, user_id: str, workspace_id: str, notification_id: str | None = None, *,
                   ids: Sequence[str] | None = None) -> None:
        """标已读：给了编号标那一条、给了 ids 标那几条（别人的、不存在的什么都不做），都不给标全部。"""
        query = update(Notification).where(Notification.workspace_id == workspace_id,
                                           Notification.user_id == user_id, Notification.read_at.is_(None))
        if notification_id is not None:
            query = query.where(Notification.id == notification_id)
        if ids is not None:
            if not ids:
                return
            query = query.where(Notification.id.in_(list(ids)))
        with in_workspace(workspace_id):
            async with self._sessions.begin() as session:
                await session.execute(query.values(read_at=func.now()))

    async def forget_member(self, session: AsyncSession, workspace_id: str, user_id: str) -> None:
        """人被移出空间（access 的 on_member_removed，同一个事务里）：删他在这个空间的通知。"""
        await session.execute(delete(Notification).where(Notification.workspace_id == workspace_id,
                                                         Notification.user_id == user_id))
