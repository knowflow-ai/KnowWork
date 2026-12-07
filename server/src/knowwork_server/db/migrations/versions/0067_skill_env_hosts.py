"""技能凭据允许发往的域名

Revision ID: 0067
Revises: 0066
Create Date: 2026-12-07 12:00:00

技能凭据改由出网代理代填（sandbox/egress/）：容器里只放占位符，代理只往凭据绑定的域名
代填真值。域名由技能作者在 SKILL.md 里写（hosts=），管理员可以改，改的存这里（{名字: [域名]}，不是机密，明文）。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = '0067'
down_revision: str | None = '0066'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column('skill', sa.Column('env_hosts', postgresql.JSONB(astext_type=sa.Text()), nullable=True))


def downgrade() -> None:
    op.drop_column('skill', 'env_hosts')
