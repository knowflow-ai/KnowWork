"""插件数据表：清单里声明的表、记录与改动记录

Revision ID: 0064
Revises: 0063
Create Date: 2026-12-02 22:00:00

插件可以在清单里声明数据表（knowwork.data.tables：按人或空间共享，字段、读写规则、状态流转），上传时读好存在
plugin_installation.data_tables。记录存 plugin_record（声明过的字段放 JSONB，按空间做行级安全），每次新建、改、删记一条
plugin_record_change（审批留痕）。现在的键值数据（plugin_data）照旧。之前传的插件没有声明表。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = '0064'
down_revision: str | None = '0063'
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
    op.add_column('plugin_installation', sa.Column('data_tables', postgresql.JSONB(astext_type=sa.Text()),
                                                   server_default=sa.text("'{}'::jsonb"), nullable=False))
    op.create_table(
        'plugin_record',
        sa.Column('id', sa.String(length=64), nullable=False),
        sa.Column('workspace_id', sa.String(length=64), nullable=False),
        sa.Column('plugin', sa.String(length=128), nullable=False),
        sa.Column('installation_id', sa.String(length=64), nullable=True),
        sa.Column('table_name', sa.String(length=40), nullable=False),
        sa.Column('owner_user_id', sa.String(length=64), nullable=False),
        sa.Column('data', postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column('size', sa.Integer(), nullable=False),
        sa.Column('revision', sa.Integer(), nullable=False),
        sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.Column('updated_by', sa.String(length=64), nullable=False),
        sa.PrimaryKeyConstraint('id'),
    )
    op.create_index('ix_plugin_record_table', 'plugin_record', ['workspace_id', 'plugin', 'table_name', 'created_at'])
    op.create_index('ix_plugin_record_data', 'plugin_record', ['data'], postgresql_using='gin',
                    postgresql_ops={'data': 'jsonb_path_ops'})
    op.create_table(
        'plugin_record_change',
        sa.Column('id', sa.BigInteger(), autoincrement=True, nullable=False),
        sa.Column('workspace_id', sa.String(length=64), nullable=False),
        sa.Column('record_id', sa.String(length=64), nullable=False),
        sa.Column('plugin', sa.String(length=128), nullable=False),
        sa.Column('table_name', sa.String(length=40), nullable=False),
        sa.Column('actor_user_id', sa.String(length=64), nullable=False),
        sa.Column('op', sa.String(length=8), nullable=False),
        sa.Column('changes', postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column('at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.PrimaryKeyConstraint('id'),
    )
    op.create_index('ix_plugin_record_change_record', 'plugin_record_change', ['workspace_id', 'record_id', 'at'])
    for table in ('plugin_record', 'plugin_record_change'):
        for statement in _rls(table):
            op.execute(statement)


def downgrade() -> None:
    op.drop_table('plugin_record_change')
    op.drop_table('plugin_record')
    op.drop_column('plugin_installation', 'data_tables')
