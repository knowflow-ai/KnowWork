"""对话的会话预设

Revision ID: 0060
Revises: 0059
Create Date: 2026-12-01 22:00:00

对话可以带一个会话预设（照官方：一段会话选一种 Agent 预设，例如造插件的创造模式），新开时定、之后不改。
预设由宿主的环境层登记，业务服务只记名字、带进会话合同；带预设的对话开在这个人的专属宿主上。之前的对话都没有预设。
"""
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = '0060'
down_revision: str | None = '0059'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column('conversation', sa.Column('preset', sa.String(length=48), server_default='', nullable=False))


def downgrade() -> None:
    op.drop_column('conversation', 'preset')
