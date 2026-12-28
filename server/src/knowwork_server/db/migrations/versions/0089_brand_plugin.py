"""品牌的开关与智能体介绍

Revision ID: 0089
Revises: 0088
Create Date: 2026-12-27 00:00:00

品牌做成系统级插件「品牌定制」：enabled 是它的开关（设过品牌的升级后照样生效），agent_persona 是问「你是谁」时
智能体按着回答的介绍，为空按平台名称生成。全局单行，不分空间。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = '0089'
down_revision: str | None = '0088'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("system_brand", sa.Column("enabled", sa.Boolean(), server_default=sa.true(), nullable=False))
    op.add_column("system_brand", sa.Column("agent_persona", sa.Text(), nullable=True))


def downgrade() -> None:
    op.drop_column("system_brand", "agent_persona")
    op.drop_column("system_brand", "enabled")
