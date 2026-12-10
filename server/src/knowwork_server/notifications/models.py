"""站内通知（notifications/）：发给一个人、关于一个对象的一句话，点了跳到那一页。"""

from datetime import datetime

from sqlalchemy import DateTime, Index, Integer, String, UniqueConstraint, func
from sqlalchemy.orm import Mapped, mapped_column

from ..db.base import Base

ID = String(64)


class Notification(Base):
    __tablename__ = "notification"
    __table_args__ = (
        # 同一个人同一个去重键只有一条（每周摘要用「周 + 对象」：重跑不会发两遍）；不给去重键的不限
        UniqueConstraint("workspace_id", "user_id", "dedupe", name="uq_notification_dedupe"),
        Index("ix_notification_user_created", "workspace_id", "user_id", "created_at"),
    )

    id: Mapped[str] = mapped_column(ID, primary_key=True)
    workspace_id: Mapped[str] = mapped_column(ID)
    user_id: Mapped[str] = mapped_column(ID)
    kind: Mapped[str] = mapped_column(String(64))       # 哪一种，例如 suggestions.weekly
    object: Mapped[str] = mapped_column(String(200))    # 关于哪个对象，例如 library:kb_xxx（可空串）
    title: Mapped[str] = mapped_column(String(300))
    body: Mapped[str] = mapped_column(String(1000))
    count: Mapped[int] = mapped_column(Integer, default=1, server_default="1")  # 并进来的件数（合并时累加）
    link: Mapped[str] = mapped_column(String(500))      # 站内地址，以 / 开头
    dedupe: Mapped[str | None] = mapped_column(String(200))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    read_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
