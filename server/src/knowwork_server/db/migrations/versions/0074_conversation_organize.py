"""对话的置顶、归档

Revision ID: 0074
Revises: 0073
Create Date: 2026-12-16 00:00:00

conversation 加 pinned_at、archived_at：左栏照官方的置顶、归档，按人存在对话上、各端一致（官方存成整台宿主一份清单，多人共用的
宿主上不对）。个人助理的对话以前在侧栏单列一组排在最上面，改成默认置顶的普通行：已有的补上置顶，时间取最近有动静的时间，
这样它们之间的先后照旧。对话表强制行级安全，迁移账号也受约束（它不是超级用户），回填要逐个空间声明 app.workspace_id，
不然一行都改不到（12-19 拿 123 的库做升级验证时查出来的）。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = '0074'
down_revision: str | None = '0073'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


_PIN_ASSISTANTS = "UPDATE conversation SET pinned_at = updated_at WHERE preset = 'im-assistant' AND NOT background"


def _each_workspace(statement: str) -> None:
    bind = op.get_bind()
    for workspace_id in bind.execute(sa.text("SELECT id FROM workspace")).scalars().all():
        bind.execute(sa.text("SELECT set_config('app.workspace_id', :w, true)"), {"w": workspace_id})
        bind.execute(sa.text(statement))
    bind.execute(sa.text("SELECT set_config('app.workspace_id', '', true)"))


def upgrade() -> None:
    op.add_column('conversation', sa.Column('pinned_at', sa.DateTime(timezone=True), nullable=True))
    op.add_column('conversation', sa.Column('archived_at', sa.DateTime(timezone=True), nullable=True))
    _each_workspace(_PIN_ASSISTANTS)


def downgrade() -> None:
    op.drop_column('conversation', 'archived_at')
    op.drop_column('conversation', 'pinned_at')
