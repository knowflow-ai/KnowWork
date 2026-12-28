"""空间插件的分类

Revision ID: 0081
Revises: 0080
Create Date: 2026-12-25 00:00:00

插件市场里按分类筛。管理员填，没填为空；预置插件的分类写在清单里，不入库。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = '0081'
down_revision: str | None = '0080'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column('plugin_installation', sa.Column('category', sa.String(length=20), nullable=False, server_default=''))


def downgrade() -> None:
    op.drop_column('plugin_installation', 'category')
