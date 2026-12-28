"""技能市场：默认安装、分类，各人装了、卸了什么

Revision ID: 0084
Revises: 0083
Create Date: 2026-12-26 15:00:00

skill 加 default_install（原有的都算默认安装，大家手上的不变）与 category；skill_workspace_setting 加 optional、category
（企业技能、内置技能在本空间的）；skill_switch：各人和默认不一样的选择（skills/installs.py）。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = '0084'
down_revision: str | None = '0083'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column('skill', sa.Column('default_install', sa.Boolean(), nullable=False, server_default=sa.true()))
    op.add_column('skill', sa.Column('category', sa.String(length=20), nullable=False, server_default=''))
    op.add_column('skill_workspace_setting', sa.Column('optional', sa.Boolean(), nullable=False, server_default=sa.false()))
    op.add_column('skill_workspace_setting', sa.Column('category', sa.String(length=20), nullable=False, server_default=''))
    op.create_table(
        'skill_switch',
        sa.Column('workspace_id', sa.String(length=64), nullable=False),
        sa.Column('user_id', sa.String(length=64), nullable=False),
        sa.Column('skill_key', sa.String(length=80), nullable=False),
        sa.Column('installed', sa.Boolean(), nullable=False),
        sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.ForeignKeyConstraint(['workspace_id'], ['workspace.id'], ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('workspace_id', 'user_id', 'skill_key'),
    )
    condition = "workspace_id = current_setting('app.workspace_id', true)"
    for statement in (
        'ALTER TABLE "skill_switch" ENABLE ROW LEVEL SECURITY',
        'ALTER TABLE "skill_switch" FORCE ROW LEVEL SECURITY',
        f'CREATE POLICY workspace_isolation ON "skill_switch" USING ({condition}) WITH CHECK ({condition})',
    ):
        op.execute(statement)


def downgrade() -> None:
    op.drop_table('skill_switch')
    op.drop_column('skill_workspace_setting', 'category')
    op.drop_column('skill_workspace_setting', 'optional')
    op.drop_column('skill', 'category')
    op.drop_column('skill', 'default_install')
