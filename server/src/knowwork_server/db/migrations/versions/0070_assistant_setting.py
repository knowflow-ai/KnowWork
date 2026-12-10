"""个人助理的空间开关

Revision ID: 0070
Revises: 0069
Create Date: 2026-12-09 22:00:00

个人助理（官方 IM）：管理员决定允不允许员工把个人助理接进 IM，默认关（assistant/）。机器人归谁记在宿主的属主账本里，
这里只有开关。按空间开行级安全。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = '0070'
down_revision: str | None = '0069'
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
        'assistant_setting',
        sa.Column('workspace_id', sa.String(length=64), nullable=False),
        sa.Column('enabled', sa.Boolean(), server_default='false', nullable=False),
        sa.Column('updated_by', sa.String(length=64), nullable=True),
        sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.PrimaryKeyConstraint('workspace_id'),
    )
    for statement in _rls('assistant_setting'):
        op.execute(statement)


def downgrade() -> None:
    op.drop_table('assistant_setting')
