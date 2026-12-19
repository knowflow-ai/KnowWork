"""默认模型

Revision ID: 0076
Revises: 0075
Create Date: 2026-12-18 00:00:00

新表 model_default：「管理 → 模型」里选的默认模型，按用途一行（chat 对话默认、background 后台任务），记模型 id，
模型删了跟着删。没有行时照旧：对话默认按别名叫 default 的、没有就用最早添加的对话模型；后台任务跟对话默认一样。
和模型表一样落在平台空间，按空间开行级安全。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = '0076'
down_revision: str | None = '0075'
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
        'model_default',
        sa.Column('workspace_id', sa.String(length=64), nullable=False),
        sa.Column('purpose', sa.String(length=16), nullable=False),
        sa.Column('model_id', sa.String(length=64), nullable=False),
        sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.ForeignKeyConstraint(['model_id'], ['model.id'], ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('workspace_id', 'purpose'),
    )
    op.create_index('ix_model_default_model_id', 'model_default', ['model_id'])
    for statement in _rls('model_default'):
        op.execute(statement)


def downgrade() -> None:
    op.drop_index('ix_model_default_model_id', table_name='model_default')
    op.drop_table('model_default')
