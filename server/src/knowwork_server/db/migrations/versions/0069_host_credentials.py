"""宿主官方凭据服务的记录

Revision ID: 0069
Revises: 0068
Create Date: 2026-12-09 20:00:00

个人助理（官方 IM）的机器人密钥由官方接入服务存成凭据记录，我们挂的官方本地凭据提供方写在宿主内存盘上的文件里，宿主一重启
就没了。现在宿主的 remote-credentials.mjs 把记录存到这里（host_credentials/）：一条记录一行，整份加密，版本号做读、改、写的排他。
不分空间（同宿主存储），不开行级安全；只有内部端口加宿主令牌能读写。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = '0069'
down_revision: str | None = '0068'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        'host_credential_record',
        sa.Column('key', sa.String(length=300), nullable=False),
        sa.Column('kind', sa.String(length=16), nullable=False),
        sa.Column('sealed', sa.Text(), nullable=False),
        sa.Column('version', sa.BigInteger(), nullable=False),
        sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.PrimaryKeyConstraint('key'),
    )


def downgrade() -> None:
    op.drop_table('host_credential_record')
