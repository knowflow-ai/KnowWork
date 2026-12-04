"""上传插件的待生效新版本

Revision ID: 0061
Revises: 0060
Create Date: 2026-12-02 00:30:00

同名插件再传一次是升级。原来那一版能用时，新包先放进 pending 单独试装，原来那一版照常生效；通过了才换上，
没通过就留着原来那一版，pending 里写明原因（例如创造模式改插件改到一半，原来好用的插件不会先坏掉）。之前的都没有待生效版本。
"""
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = '0061'
down_revision: str | None = '0060'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column('plugin_installation', sa.Column('pending', postgresql.JSONB(astext_type=sa.Text()), nullable=True))


def downgrade() -> None:
    op.drop_column('plugin_installation', 'pending')
