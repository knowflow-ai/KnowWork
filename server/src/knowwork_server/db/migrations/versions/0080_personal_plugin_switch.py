"""个人插件的两个管控开关并成一个

Revision ID: 0080
Revises: 0079
Create Date: 2026-12-25 00:00:00

「允许给本机对话装个人插件」去掉：个人插件只剩本机对话能用，它和「允许成员安装个人插件」管的是同一件事。关过它的并到后一个，
不能因为升级就放开。这张表强制行级安全，迁移账号也受约束（它不是超级用户），逐个空间声明 app.workspace_id 才改得到（同 0074）。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = '0080'
down_revision: str | None = '0079'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    bind = op.get_bind()
    for workspace_id in bind.execute(sa.text("SELECT id FROM workspace")).scalars().all():
        bind.execute(sa.text("SELECT set_config('app.workspace_id', :w, true)"), {"w": workspace_id})
        bind.execute(sa.text("UPDATE plugin_workspace_setting SET allow_personal = false WHERE NOT allow_personal_device"))
    bind.execute(sa.text("SELECT set_config('app.workspace_id', '', true)"))
    op.drop_column('plugin_workspace_setting', 'allow_personal_device')


def downgrade() -> None:
    op.add_column('plugin_workspace_setting',
                  sa.Column('allow_personal_device', sa.Boolean(), nullable=False, server_default=sa.true()))
    op.alter_column('plugin_workspace_setting', 'allow_personal_device', server_default=None)
