"""插件固定到侧栏

Revision ID: 0083
Revises: 0082
Create Date: 2026-12-26 10:00:00

plugin_installation 加 pinned：管理员给所有人固定；plugin_pin：各人自己固定的，和不要管理员固定的那个（plugins/pins.py）。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = '0083'
down_revision: str | None = '0082'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column('plugin_installation', sa.Column('pinned', sa.Boolean(), nullable=False, server_default=sa.false()))
    op.create_table(
        'plugin_pin',
        sa.Column('workspace_id', sa.String(length=64), nullable=False),
        sa.Column('user_id', sa.String(length=64), nullable=False),
        sa.Column('plugin', sa.String(length=128), nullable=False),
        sa.Column('pinned', sa.Boolean(), nullable=False),
        sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.PrimaryKeyConstraint('workspace_id', 'user_id', 'plugin'),
    )
    condition = "workspace_id = current_setting('app.workspace_id', true)"
    for statement in (
        'ALTER TABLE "plugin_pin" ENABLE ROW LEVEL SECURITY',
        'ALTER TABLE "plugin_pin" FORCE ROW LEVEL SECURITY',
        f'CREATE POLICY workspace_isolation ON "plugin_pin" USING ({condition}) WITH CHECK ({condition})',
    ):
        op.execute(statement)


def downgrade() -> None:
    op.drop_table('plugin_pin')
    op.drop_column('plugin_installation', 'pinned')
