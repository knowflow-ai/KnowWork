"""宿主官方凭据服务的记录（宿主的 remote-credentials.mjs 存到这里）。

官方凭据服务有两种键：引用（环境变量名，宿主拿来放模型网关的短期令牌）和记录（`<范围>/<id>`，例如官方 IM 接入服务的机器人
密钥 `im-connector/<机器人 id>`）。引用照旧放宿主内存盘上的文件（丢了业务服务会重发），记录存这里。不分空间（同宿主存储，
宿主上的多用户适配层分人），不开行级安全；只有内部端口加宿主令牌能读写。记录整份加密存，版本号用来做「读、改、写」的排他。
"""

from datetime import datetime

from sqlalchemy import BigInteger, DateTime, String, Text, func
from sqlalchemy.orm import Mapped, mapped_column

from ..db.base import Base


class HostCredentialRecord(Base):
    __tablename__ = "host_credential_record"

    key: Mapped[str] = mapped_column(String(300), primary_key=True)  # `<范围>/<id>`，官方 credentialKey
    kind: Mapped[str] = mapped_column(String(16))  # 官方记录的种类：api-key | grant（列出时不解密）
    sealed: Mapped[str] = mapped_column(Text)  # 整条记录的 JSON，AES-256-GCM，附加数据绑定键
    version: Mapped[int] = mapped_column(BigInteger)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())
