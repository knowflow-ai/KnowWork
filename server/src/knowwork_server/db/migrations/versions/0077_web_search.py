"""联网搜索

Revision ID: 0077
Revises: 0076
Create Date: 2026-12-21 00:00:00

预置插件「联网搜索」的两张表（方案 tech-design-web-search 4.5）：
- web_search_setting：一空间一行，用哪家搜索、它的 Key（加密）、服务地址、每次来源数、带不带用户原话、网页读取方式；
- web_search_usage_daily：按天、按人、按服务商记成功的搜索与读取次数。
两张都按空间开行级安全。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = '0077'
down_revision: str | None = '0076'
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
        'web_search_setting',
        sa.Column('workspace_id', sa.String(length=64), nullable=False),
        sa.Column('provider', sa.String(length=16), nullable=True),
        sa.Column('api_key_ciphertext', sa.Text(), nullable=True),
        sa.Column('api_key_last4', sa.String(length=4), nullable=True),
        sa.Column('base_url', sa.String(length=500), server_default='', nullable=False),
        sa.Column('count', sa.Integer(), server_default='10', nullable=False),
        sa.Column('send_question', sa.Boolean(), server_default='true', nullable=False),
        sa.Column('fetch_mode', sa.String(length=16), server_default='local', nullable=False),
        sa.Column('updated_by', sa.String(length=64), nullable=True),
        sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.PrimaryKeyConstraint('workspace_id'),
    )
    op.create_table(
        'web_search_usage_daily',
        sa.Column('workspace_id', sa.String(length=64), nullable=False),
        sa.Column('day', sa.Date(), nullable=False),
        sa.Column('user_id', sa.String(length=64), nullable=False),
        sa.Column('provider', sa.String(length=16), nullable=False),
        sa.Column('searches', sa.BigInteger(), server_default='0', nullable=False),
        sa.Column('fetches', sa.BigInteger(), server_default='0', nullable=False),
        sa.PrimaryKeyConstraint('workspace_id', 'day', 'user_id', 'provider'),
    )
    for table in ('web_search_setting', 'web_search_usage_daily'):
        for statement in _rls(table):
            op.execute(statement)


def downgrade() -> None:
    op.drop_table('web_search_usage_daily')
    op.drop_table('web_search_setting')
