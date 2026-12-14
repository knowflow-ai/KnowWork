"""侧栏会话状态：这一轮在等人、对话看到了哪一轮

Revision ID: 0073
Revises: 0072
Create Date: 2026-12-11 00:00:00

run_summary 加 waiting（这一轮停下来在等审批或提问，侧栏「等你」）；新表 conversation_read（对话看到了哪一轮、手动标了未读，
侧栏「没看过」）。已有的对话补一行、读到当时最近结束的一轮：上线时不把以前的对话全标成没看过。按空间开行级安全。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = '0073'
down_revision: str | None = '0072'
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


_BACKFILL = """INSERT INTO conversation_read (conversation_id, workspace_id, read_turn)
    SELECT c.id, c.workspace_id, COALESCE(MAX(r.turn) FILTER (WHERE r.status <> 'running'), 0)
    FROM conversation c LEFT JOIN run_summary r ON r.conversation_id = c.id
    GROUP BY c.id, c.workspace_id
    ON CONFLICT (conversation_id) DO NOTHING"""


def _each_workspace(statement: str) -> None:
    bind = op.get_bind()
    for workspace_id in bind.execute(sa.text("SELECT id FROM workspace")).scalars().all():
        bind.execute(sa.text("SELECT set_config('app.workspace_id', :w, true)"), {"w": workspace_id})
        bind.execute(sa.text(statement))
    bind.execute(sa.text("SELECT set_config('app.workspace_id', '', true)"))


def upgrade() -> None:
    op.add_column("run_summary", sa.Column("waiting", sa.String(length=16), nullable=True))
    op.create_table(
        'conversation_read',
        sa.Column('conversation_id', sa.String(length=64), nullable=False),
        sa.Column('workspace_id', sa.String(length=64), nullable=False),
        sa.Column('read_turn', sa.Integer(), server_default='0', nullable=False),
        sa.Column('marked_unread', sa.Boolean(), server_default='false', nullable=False),
        sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.ForeignKeyConstraint(['conversation_id'], ['conversation.id'], ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('conversation_id'),
    )
    op.create_index('ix_conversation_read_workspace_id', 'conversation_read', ['workspace_id'])
    for statement in _rls('conversation_read'):
        op.execute(statement)
    # 对话和每轮汇总都强制了行级安全（对表的 owner 也生效），逐个空间声明后补
    _each_workspace(_BACKFILL)


def downgrade() -> None:
    op.drop_index('ix_conversation_read_workspace_id', table_name='conversation_read')
    op.drop_table('conversation_read')
    op.drop_column("run_summary", "waiting")
