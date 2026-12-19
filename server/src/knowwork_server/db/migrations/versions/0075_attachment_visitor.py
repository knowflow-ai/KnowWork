"""附件记下网页嵌入的访客

Revision ID: 0075
Revises: 0074
Create Date: 2026-12-17 00:00:00

attachment 加 visitor：网页嵌入公开访问的访客共用渠道账号（user_id 都是渠道），暂存附件按 user_id + visitor 分开，
访客才能在嵌入页里传附件、又碰不到别的访客传的。已有的行都不是访客传的，为空。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = '0075'
down_revision: str | None = '0074'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column('attachment', sa.Column('visitor', sa.String(length=64), nullable=True))


def downgrade() -> None:
    op.drop_column('attachment', 'visitor')
