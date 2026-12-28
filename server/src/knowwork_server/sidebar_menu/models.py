"""左栏菜单设置：一个工作空间一行，按工作空间做行级安全。没有这一行就是没设过，按产品自带的样子。"""

from datetime import datetime

from sqlalchemy import DateTime, String, func
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from ..db.base import Base

ID = String(64)


class SidebarMenu(Base):
    __tablename__ = "sidebar_menu"

    workspace_id: Mapped[str] = mapped_column(ID, primary_key=True)
    # 按顺序的 [{"key", "place"}]：key 是菜单的站内地址，place 是 main、more、hidden
    items: Mapped[list[dict[str, str]]] = mapped_column(JSONB)
    updated_by: Mapped[str] = mapped_column(ID)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(),
                                                 onupdate=func.now())
