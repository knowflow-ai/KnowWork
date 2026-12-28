"""插件的后端与页面声明

Revision ID: 0087
Revises: 0086
Create Date: 2026-12-27 10:00:00

plugin_installation.page：后端（哪一行、服务名、给页面用的方法）与页面（代码文件、位置、外部地址），上传时从包里读
（plugins/page_manifest.py）。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = '0087'
down_revision: str | None = '0086'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column('plugin_installation', sa.Column('page', postgresql.JSONB(astext_type=sa.Text()),
                                                   server_default=sa.text("'{}'::jsonb"), nullable=False))


def downgrade() -> None:
    op.drop_column('plugin_installation', 'page')
