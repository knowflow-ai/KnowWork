"""系统替本人发起的对话，用量只算空间

Revision ID: 0078
Revises: 0077
Create Date: 2026-12-22 00:00:00

系统在后台替本人发起的一轮（TurnStart.trigger 是 learning）用的模型不是他自己要用的：照旧记在他名下（知道是谁的对话引起的），
但分得出来，配额扩展按人算额度时不计入，空间合计里照样有。三处各加一列，已有的行都是本人发起的：
- conversation.space_usage：这段对话现在这一轮是不是系统发起的；
- usage_record.space_only：这一步是不是；
- usage_daily.space_tokens：这一行的 total_tokens 里有多少是。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = '0078'
down_revision: str | None = '0077'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column('conversation', sa.Column('space_usage', sa.Boolean(), server_default='false', nullable=False))
    op.add_column('usage_record', sa.Column('space_only', sa.Boolean(), server_default='false', nullable=False))
    op.add_column('usage_daily', sa.Column('space_tokens', sa.BigInteger(), server_default='0', nullable=False))


def downgrade() -> None:
    op.drop_column('usage_daily', 'space_tokens')
    op.drop_column('usage_record', 'space_only')
    op.drop_column('conversation', 'space_usage')
