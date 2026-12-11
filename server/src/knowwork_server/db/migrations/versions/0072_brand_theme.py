"""品牌主题色

Revision ID: 0072
Revises: 0071
Create Date: 2026-12-10 00:00:00

system_brand 加 theme：默认黑白之外的预设主题色（blue、green、orange），为空表示默认黑白。全局单行，不分空间。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = '0072'
down_revision: str | None = '0071'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("system_brand", sa.Column("theme", sa.String(length=16), nullable=True))


def downgrade() -> None:
    op.drop_column("system_brand", "theme")
