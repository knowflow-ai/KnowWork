"""会话操作的请求号与成功回执。"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = "0090"
down_revision = "0089"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # 存储提供者可以给单元加命名空间，已有单元名保持原样。
    op.alter_column("host_storage_unit", "name", type_=sa.String(100))
    op.alter_column("host_storage_record", "unit", type_=sa.String(100))
    op.create_table(
        "conversation_request",
        sa.Column("workspace_id", sa.String(64), primary_key=True),
        sa.Column("conversation_id", sa.String(64), sa.ForeignKey("conversation.id", ondelete="CASCADE"),
                  primary_key=True),
        sa.Column("request_key", sa.String(128), primary_key=True),
        sa.Column("digest", sa.String(64), nullable=False),
        sa.Column("operation", sa.String(32), nullable=False),
        sa.Column("response", JSONB()),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
    )
    condition = "workspace_id = current_setting('app.workspace_id', true)"
    op.execute("ALTER TABLE conversation_request ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE conversation_request FORCE ROW LEVEL SECURITY")
    op.execute(f"CREATE POLICY workspace_isolation ON conversation_request USING ({condition}) WITH CHECK ({condition})")


def downgrade() -> None:
    op.drop_table("conversation_request")
    op.alter_column("host_storage_unit", "name", type_=sa.String(64))
    op.alter_column("host_storage_record", "unit", type_=sa.String(64))
