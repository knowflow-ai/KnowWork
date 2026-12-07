"""对话记下宿主的官方会话头

Revision ID: 0065
Revises: 0064
Create Date: 2026-12-05 16:00:00

宿主开会话时把官方会话头（宿主会话日志的第一行）报回来，存在 conversation.host_header。宿主的会话日志没了（K8s 上宿主换了
机器、单机丢了数据卷）时，业务服务用它加库里的事件写回宿主再续接（conversations/host_log.py）。之前的对话为空，下次打开时补上。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = '0065'
down_revision: str | None = '0064'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column('conversation', sa.Column('host_header', postgresql.JSONB(astext_type=sa.Text()), nullable=True))


def downgrade() -> None:
    op.drop_column('conversation', 'host_header')
