"""个人插件的提交可以被管理员退回

Revision ID: 0068
Revises: 0067
Create Date: 2026-12-07 20:00:00

成员把个人插件提交给管理员后，原来只有「转成空间插件」一条出路，管理员不想转只能一直挂着。
现在管理员可以退回并写原因（本人在插件页看得到），本人也可以撤回；退回的时间和原因记在安装记录上。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = '0068'
down_revision: str | None = '0067'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column('plugin_installation', sa.Column('rejected_at', sa.DateTime(timezone=True), nullable=True))
    op.add_column('plugin_installation',
                  sa.Column('reject_reason', sa.String(length=500), server_default='', nullable=False))


def downgrade() -> None:
    op.drop_column('plugin_installation', 'reject_reason')
    op.drop_column('plugin_installation', 'rejected_at')
