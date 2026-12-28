"""左栏菜单的空间设置

Revision ID: 0086
Revises: 0085
Create Date: 2026-12-26 23:30:00

sidebar_menu：一个空间一行，按顺序记每个菜单放左栏、「更多」还是不显示（sidebar_menu/service.py）。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = '0086'
down_revision: str | None = '0085'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        'sidebar_menu',
        sa.Column('workspace_id', sa.String(length=64), nullable=False),
        sa.Column('items', postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column('updated_by', sa.String(length=64), nullable=False),
        sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.PrimaryKeyConstraint('workspace_id'),
    )
    condition = "workspace_id = current_setting('app.workspace_id', true)"
    for statement in (
        'ALTER TABLE "sidebar_menu" ENABLE ROW LEVEL SECURITY',
        'ALTER TABLE "sidebar_menu" FORCE ROW LEVEL SECURITY',
        f'CREATE POLICY workspace_isolation ON "sidebar_menu" USING ({condition}) WITH CHECK ({condition})',
    ):
        op.execute(statement)


def downgrade() -> None:
    op.drop_table('sidebar_menu')
