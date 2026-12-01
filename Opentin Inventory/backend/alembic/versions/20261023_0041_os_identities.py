"""Keep OS subjects separate from local Inventory accounts.

Revision ID: 20261023_0041
Revises: 20260913_0040
"""

from alembic import context, op
import sqlalchemy as sa

revision = "20261023_0041"
down_revision = "20260913_0040"
branch_labels = None
depends_on = None


def upgrade() -> None:
    if not context.is_offline_mode() and sa.inspect(op.get_bind()).has_table("os_identities"):
        inspector = sa.inspect(op.get_bind())
        columns = {column["name"] for column in inspector.get_columns("os_identities")}
        primary_key = inspector.get_pk_constraint("os_identities").get("constrained_columns")
        unique_columns = {tuple(key["column_names"]) for key in inspector.get_unique_constraints("os_identities")}
        foreign_keys = inspector.get_foreign_keys("os_identities")
        if (
            not {"subject", "user_id", "created_at", "updated_at"}.issubset(columns)
            or primary_key != ["subject"]
            or ("user_id",) not in unique_columns
            or not any(key.get("constrained_columns") == ["user_id"] and key.get("referred_table") == "users" for key in foreign_keys)
        ):
            raise RuntimeError("Existing os_identities table has an unexpected shape.")
        return
    op.create_table(
        "os_identities",
        sa.Column("subject", sa.String(36), primary_key=True),
        sa.Column("user_id", sa.Integer(), nullable=False, unique=True),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.ForeignKeyConstraint(["user_id"], ["users.id"], ondelete="CASCADE"),
    )


def downgrade() -> None:
    op.drop_table("os_identities")
