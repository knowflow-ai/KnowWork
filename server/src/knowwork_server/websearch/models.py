"""联网搜索的设置与用量（方案 tech-design-web-search 4.5）。

- web_search_setting：一空间一行，形态照文档解析的 document_parser（同样「一次只用一家、按种类选」）。用哪家搜索、它的 Key
  （加密存、只回末四位）、服务地址、每次来源数、带不带用户原话、网页读取方式。换服务商清掉原来的 Key（一家的 Key 不发给另一家）。
  不拆成「每家一行 + 选择一行」：搜索一次只用一家，拆了换来的「换回原来那家不用重填」「搜索、读取分属两家」都用不上。
- web_search_usage_daily：按天、按人、按服务商记成功的搜索与读取次数（自己抓不经业务服务，不计）。
"""

from datetime import date, datetime

from sqlalchemy import BigInteger, Boolean, Date, DateTime, Integer, String, Text, func
from sqlalchemy.orm import Mapped, mapped_column

from ..db.base import Base

ID = String(64)
FETCH_LOCAL, FETCH_PROVIDER = "local", "provider"


class WebSearchSetting(Base):
    __tablename__ = "web_search_setting"

    workspace_id: Mapped[str] = mapped_column(ID, primary_key=True)
    provider: Mapped[str | None] = mapped_column(String(16))  # 用哪家搜索；空就是不开搜索（只有网页读取）
    api_key_ciphertext: Mapped[str | None] = mapped_column(Text)
    api_key_last4: Mapped[str | None] = mapped_column(String(4))
    base_url: Mapped[str] = mapped_column(String(500), default="", server_default="")  # 空用这家的默认地址
    count: Mapped[int] = mapped_column(Integer, default=10, server_default="10")
    send_question: Mapped[bool] = mapped_column(Boolean, default=True, server_default="true")
    # local：在对话的执行环境里自己抓（默认）；provider：交给选中的服务商读取（要它能读）
    fetch_mode: Mapped[str] = mapped_column(String(16), default=FETCH_LOCAL, server_default=FETCH_LOCAL)
    updated_by: Mapped[str | None] = mapped_column(ID)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(),
                                                 onupdate=func.now())


class WebSearchUsageDaily(Base):
    __tablename__ = "web_search_usage_daily"

    workspace_id: Mapped[str] = mapped_column(ID, primary_key=True)
    day: Mapped[date] = mapped_column(Date, primary_key=True)
    user_id: Mapped[str] = mapped_column(ID, primary_key=True)
    provider: Mapped[str] = mapped_column(String(16), primary_key=True)
    searches: Mapped[int] = mapped_column(BigInteger, default=0, server_default="0")
    fetches: Mapped[int] = mapped_column(BigInteger, default=0, server_default="0")


WEB_SEARCH_TABLES = (WebSearchSetting.__table__, WebSearchUsageDaily.__table__)
WEB_SEARCH_RLS_TABLES = ("web_search_setting", "web_search_usage_daily")
