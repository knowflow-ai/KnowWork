"""去掉对话落在哪个宿主的登记表

Revision ID: 0063
Revises: 0062
Create Date: 2026-12-02 18:00:00

只有一个共享宿主了（方案 tech-design-shared-host-plugins）：个人专属宿主整个拆掉，空间插件在共享宿主里按会话装，
个人插件只在桌面端。对话的去处不用再记，session_host 表不要了。以前开在专属宿主上的对话，之后都在共享宿主上恢复打开。
"""
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = '0063'
down_revision: str | None = '0062'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.drop_table('session_host')


def downgrade() -> None:
    op.create_table(
        'session_host',
        sa.Column('session_id', sa.String(length=128), nullable=False),
        sa.Column('host_workspace', sa.String(length=64), nullable=True),
        sa.Column('host_user', sa.String(length=64), nullable=True),
        sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.PrimaryKeyConstraint('session_id'),
    )
