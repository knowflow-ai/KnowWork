"""上传插件记下试装通过的是哪份包

Revision ID: 0062
Revises: 0061
Create Date: 2026-12-02 12:00:00

空间插件要进共享宿主（方案 tech-design-shared-host-plugins），只认试装通过的那份包：没开试装时传的插件也记成可用，
光看状态分不出来。之前的都没记，当作没试装过（要进共享宿主的重新上传一次，或等试装开着时再升级）。
"""
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = '0062'
down_revision: str | None = '0061'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column('plugin_installation', sa.Column('trialed_digest', sa.String(length=64), nullable=True))


def downgrade() -> None:
    op.drop_column('plugin_installation', 'trialed_digest')
