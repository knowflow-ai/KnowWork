"""统一安装的插件改成默认安装：成员能自己卸

Revision ID: 0082
Revises: 0081
Create Date: 2026-12-26 00:00:00

以前统一安装的不看成员自己的开关，早先从市场装过又卸掉的人也照样有。改成默认安装以后卸过的就算没有了，所以把这些插件上
留着的「卸过」清掉，升级后大家手上有的不变。plugin_switch 强制行级安全，逐个空间声明 app.workspace_id 才改得到（同 0080）。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = '0082'
down_revision: str | None = '0081'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    bind = op.get_bind()
    for workspace_id in bind.execute(sa.text("SELECT id FROM workspace")).scalars().all():
        bind.execute(sa.text("SELECT set_config('app.workspace_id', :w, true)"), {"w": workspace_id})
        bind.execute(sa.text(
            "DELETE FROM plugin_switch s USING plugin_installation p WHERE NOT s.enabled AND p.workspace_id = s.workspace_id"
            " AND p.plugin = s.plugin AND p.owner_user_id = '' AND p.mode = 'on'"))
    bind.execute(sa.text("SELECT set_config('app.workspace_id', '', true)"))


def downgrade() -> None:
    pass
