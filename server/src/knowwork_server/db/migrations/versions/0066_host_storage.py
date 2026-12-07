"""宿主官方存储的单元与记录

Revision ID: 0066
Revises: 0065
Create Date: 2026-12-05 20:00:00

共享宿主的官方存储领域（官方定时任务的任务表、多用户适配层的属主账本）原来只写宿主所在机器的盘，K8s 上宿主换了机器、
重启成空目录就没了。现在宿主的 remote-storage.mjs 把它们存到这里（host_storage/）：一个单元一行（版本戳、全局值），
记录一表一键一行。不分空间（宿主上的多用户适配层分人），不开行级安全；只有内部端口加宿主令牌能读写。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = '0066'
down_revision: str | None = '0065'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        'host_storage_unit',
        sa.Column('name', sa.String(length=64), nullable=False),
        sa.Column('version', sa.Integer(), nullable=False),
        sa.Column('global_value', postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.PrimaryKeyConstraint('name'),
    )
    op.create_table(
        'host_storage_record',
        sa.Column('unit', sa.String(length=64), nullable=False),
        sa.Column('table_name', sa.String(length=64), nullable=False),
        sa.Column('key', sa.Text(), nullable=False),
        sa.Column('value', postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.ForeignKeyConstraint(['unit'], ['host_storage_unit.name'], ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('unit', 'table_name', 'key'),
    )


def downgrade() -> None:
    op.drop_table('host_storage_record')
    op.drop_table('host_storage_unit')
