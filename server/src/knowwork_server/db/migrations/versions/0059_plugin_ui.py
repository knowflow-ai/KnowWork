"""插件界面：上传的插件登记界面清单；插件数据

Revision ID: 0059
Revises: 0058
Create Date: 2026-12-01 20:00:00

插件可以带界面（包里的 HTML，页面放进沙箱 iframe，协议照 MCP Apps）。上传时从 package.json 的 knowwork 字段读出
界面、声明的工具、只给界面调的工具，以及包里有没有官方客户端界面（我们的页面不显示），存在 plugin_installation 上。
之前传的插件没有界面。

插件留下来的数据（插件里的 ctx.pluginData）存在业务服务的 plugin_data，按空间 + 人 + 插件 + 键：网页和桌面端看到同一份，
不放宿主里（专属宿主会回收，本机宿主在用户电脑上）。按空间做行级安全。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = '0059'
down_revision: str | None = '0058'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_JSONB_LISTS = ('ui', 'declared_tools', 'app_only_tools')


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
    for column in _JSONB_LISTS:
        op.add_column('plugin_installation', sa.Column(column, postgresql.JSONB(astext_type=sa.Text()),
                                                       server_default=sa.text("'[]'::jsonb"), nullable=False))
    op.add_column('plugin_installation', sa.Column('official_client', sa.Boolean(), server_default=sa.text('false'),
                                                   nullable=False))
    op.create_table(
        'plugin_data',
        sa.Column('workspace_id', sa.String(length=64), nullable=False),
        sa.Column('user_id', sa.String(length=64), nullable=False),
        sa.Column('plugin', sa.String(length=128), nullable=False),
        sa.Column('key', sa.String(length=200), nullable=False),
        sa.Column('value', postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column('size', sa.Integer(), nullable=False),
        sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.PrimaryKeyConstraint('workspace_id', 'user_id', 'plugin', 'key'),
    )
    for statement in _rls('plugin_data'):
        op.execute(statement)


def downgrade() -> None:
    op.drop_table('plugin_data')
    op.drop_column('plugin_installation', 'official_client')
    for column in reversed(_JSONB_LISTS):
        op.drop_column('plugin_installation', column)
