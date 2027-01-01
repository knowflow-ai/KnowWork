"""宿主官方存储的单元与记录（共享宿主的定时任务表、属主账本等，宿主的 remote-storage.mjs 存到这里）。

只有共享宿主一个写的人，按单元整份读、按条写删。不分空间：一个单元里是所有空间的数据，由宿主上的多用户适配层分人，
业务服务只是替宿主保管，不按空间做行级安全（同宿主本地文件一样只有宿主能读写：内部端口加宿主令牌）。
"""

from datetime import datetime
from typing import Any

from sqlalchemy import DateTime, ForeignKey, Integer, String, Text, func
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from ..db.base import Base


class HostStorageUnit(Base):
    """一个单元：格式版本戳（官方后端约定：每次改动盖上宿主当时的版本）与全局值。"""

    __tablename__ = "host_storage_unit"

    name: Mapped[str] = mapped_column(String(100), primary_key=True)
    version: Mapped[int] = mapped_column(Integer)
    global_value: Mapped[Any] = mapped_column(JSONB, nullable=True)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())


class HostStorageRecord(Base):
    """单元里一张表的一条记录。值对业务服务是不透明的 JSON（结构由宿主上的官方领域校验）。"""

    __tablename__ = "host_storage_record"

    unit: Mapped[str] = mapped_column(String(100), ForeignKey("host_storage_unit.name", ondelete="CASCADE"),
                                      primary_key=True)
    table_name: Mapped[str] = mapped_column(String(64), primary_key=True)
    key: Mapped[str] = mapped_column(Text, primary_key=True)
    value: Mapped[Any] = mapped_column(JSONB, nullable=False)
