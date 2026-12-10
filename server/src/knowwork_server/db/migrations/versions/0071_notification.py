"""站内通知

Revision ID: 0071
Revises: 0070
Create Date: 2026-12-10 00:00:00

站内通知（notifications/）：发给一个人、关于一个对象的一句话（每周摘要、待审的提交……），点了跳到那一页、标已读。
同一个人同一个去重键只有一条；同一种、同一个对象没读的可以并成一条（count 累加）。按空间开行级安全。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = '0071'
down_revision: str | None = '0070'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _rls(table: str) -> tuple[str, ...]:
    # 行级安全的 DDL 写死在迁移里：以后改应用代码不会改变历史迁移的重放结果。
    condition = "workspace_id = current_setting('app.workspace_id', true)"
    return (
        f'ALTER TABLE "{table}" ENABLE ROW LEVEL SECURITY',
        f'ALTER TABLE "{table}" FORCE ROW LEVEL SECURITY',
        f'DROP POLICY IF EXISTS workspace_isolation ON "{table}"',
        f'CREATE POLICY workspace_isolation ON "{table}" USING ({condition}) WITH CHECK ({condition})',
    )


def upgrade() -> None:
    op.create_table(
        'notification',
        sa.Column('id', sa.String(length=64), nullable=False),
        sa.Column('workspace_id', sa.String(length=64), nullable=False),
        sa.Column('user_id', sa.String(length=64), nullable=False),
        sa.Column('kind', sa.String(length=64), nullable=False),
        sa.Column('object', sa.String(length=200), nullable=False),
        sa.Column('title', sa.String(length=300), nullable=False),
        sa.Column('body', sa.String(length=1000), nullable=False),
        sa.Column('count', sa.Integer(), server_default='1', nullable=False),
        sa.Column('link', sa.String(length=500), nullable=False),
        sa.Column('dedupe', sa.String(length=200), nullable=True),
        sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.Column('read_at', sa.DateTime(timezone=True), nullable=True),
        sa.PrimaryKeyConstraint('id'),
        sa.UniqueConstraint('workspace_id', 'user_id', 'dedupe', name='uq_notification_dedupe'),
    )
    op.create_index('ix_notification_user_created', 'notification', ['workspace_id', 'user_id', 'created_at'])
    for statement in _rls('notification'):
        op.execute(statement)


def downgrade() -> None:
    op.drop_index('ix_notification_user_created', table_name='notification')
    op.drop_table('notification')
