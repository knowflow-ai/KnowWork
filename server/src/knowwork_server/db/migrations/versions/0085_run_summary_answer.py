"""每轮汇总带上回答的文字：侧栏能搜回答正文

Revision ID: 0085
Revises: 0084
Create Date: 2026-12-26 20:00:00

run_summary 加 answer。已有的回合从事件投影里取这一轮最后一条助手回答回填，去掉 Markdown 记号的规则同
conversations/search.py 的 searchable。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = '0085'
down_revision: str | None = '0084'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

# 依次：图片占位、链接与图片（留文字）、出处编号、加粗与代码、标题与引用（逐行）、表格竖线；最后压空白
PLAIN = r"last.text"
for _pattern, _kept, _flags in ((r"\[IMG:[^\]]*\]", "", "g"), (r"!?\[([^\]]*)\]\([^)]*\)", r"\1", "g"), (r"\[\d{1,4}\]", "", "g"),
                                (r"\*\*|`", "", "g"), (r"^\s*(#{1,6}|>)\s+", "", "gn"), (r"\|", " ", "g"), (r"\s+", " ", "g")):
    PLAIN = f"regexp_replace({PLAIN}, '{_pattern}', '{_kept}', '{_flags}')"

BACKFILL = f"""
UPDATE run_summary r SET answer = LEFT(BTRIM({PLAIN}), 20000)
FROM (
    SELECT DISTINCT ON (e.conversation_id, item->>'run_id')
           e.conversation_id, item->>'run_id' AS run_id, item->'data'->>'text' AS text
    FROM run_event e CROSS JOIN LATERAL jsonb_array_elements(e.ui) item
    WHERE e.kind = 'session/event' AND e.data->>'type' = 'assistant/message' AND jsonb_typeof(e.ui) = 'array'
      AND item->>'kind' = 'message' AND item->'data'->>'role' = 'assistant'
    ORDER BY e.conversation_id, item->>'run_id', e.seq DESC) last
WHERE last.conversation_id = r.conversation_id AND last.run_id = 'run-' || r.turn AND last.text IS NOT NULL
"""


def upgrade() -> None:
    op.add_column('run_summary', sa.Column('answer', sa.Text(), nullable=False, server_default=''))
    # 表开了 FORCE 行级安全，迁移账号是 owner 也受它管：逐个空间声明了再回填
    bind = op.get_bind()
    for workspace_id in bind.execute(sa.text("SELECT id FROM workspace")).scalars().all():
        bind.execute(sa.text("SELECT set_config('app.workspace_id', :w, true)"), {"w": workspace_id})
        bind.exec_driver_sql(BACKFILL)
    bind.execute(sa.text("SELECT set_config('app.workspace_id', '', true)"))


def downgrade() -> None:
    op.drop_column('run_summary', 'answer')
