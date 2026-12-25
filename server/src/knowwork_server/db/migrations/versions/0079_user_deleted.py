"""账号多一种状态：deleted（系统管理员删除）

Revision ID: 0079
Revises: 0078
Create Date: 2026-12-23 00:00:00

删除账号只做标记：对话、审计、用量还要看得到是谁，见 identity/account_admin.py。
"""

from collections.abc import Sequence

from alembic import op

revision: str = '0079'
down_revision: str | None = '0078'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.drop_constraint('ck_user_status', 'user', type_='check')
    op.create_check_constraint('ck_user_status', 'user', "status in ('active', 'disabled', 'deleted')")


def downgrade() -> None:
    # 旧版本不认识 deleted：退成停用，照样登录不了
    op.execute("""UPDATE "user" SET status = 'disabled', disabled_by = 'manual' WHERE status = 'deleted'""")
    op.drop_constraint('ck_user_status', 'user', type_='check')
    op.create_check_constraint('ck_user_status', 'user', "status in ('active', 'disabled')")
