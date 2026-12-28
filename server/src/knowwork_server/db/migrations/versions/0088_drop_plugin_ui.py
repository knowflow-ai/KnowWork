"""去掉旧的插件界面写法

Revision ID: 0088
Revises: 0087
Create Date: 2026-12-27 12:00:00

插件界面改用官方客户端写法（plugin_installation.page，0087）：去掉界面清单、只给界面的工具、有没有官方客户端界面这三列，
和「界面联网」「官方客户端里有自己的一页」两项能力（后一项看 page 里的位置）。旧写法的插件留着工具，界面要重做后重新上传。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = '0088'
down_revision: str | None = '0087'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    # 等着换上的新版本（pending）里也有同样几项：不去掉的话，试装通过换上时会带进旧字段。
    # 没有新版本时 pending 可能是 SQL 的空，也可能是 JSON 的 null，对后一种做减法会报错，只动对象
    op.execute("""UPDATE plugin_installation SET capabilities = capabilities - 'ui-network' - 'official-page'
                  WHERE jsonb_typeof(capabilities) IN ('array', 'object')""")
    op.execute("""UPDATE plugin_installation SET pending = pending - ARRAY['ui', 'app_only_tools', 'official_client']
                  WHERE jsonb_typeof(pending) = 'object'""")
    for name in ('ui', 'app_only_tools', 'official_client'):
        op.drop_column('plugin_installation', name)


def downgrade() -> None:
    for name in ('ui', 'app_only_tools'):
        op.add_column('plugin_installation', sa.Column(name, postgresql.JSONB(astext_type=sa.Text()),
                                                       server_default=sa.text("'[]'::jsonb"), nullable=False))
    op.add_column('plugin_installation', sa.Column('official_client', sa.Boolean(), server_default=sa.text('false'),
                                                   nullable=False))
