"""Add receiving reversal costs and targeted WooCommerce stock sync.

Revision ID: 20260913_0038
Revises: 20260807_0037
"""

from alembic import op
import sqlalchemy as sa


revision = "20260913_0038"
down_revision = "20260807_0037"
branch_labels = None
depends_on = None


def column_names(table_name: str) -> set[str]:
    return {column["name"] for column in sa.inspect(op.get_bind()).get_columns(table_name)}


def upgrade() -> None:
    if "previous_unit_cost" not in column_names("receipt_items"):
        op.add_column("receipt_items", sa.Column("previous_unit_cost", sa.Numeric(12, 2), nullable=True))
    if "target_item_ids" not in column_names("woo_stock_sync_jobs"):
        op.add_column("woo_stock_sync_jobs", sa.Column("target_item_ids", sa.JSON(), nullable=True))


def downgrade() -> None:
    if "target_item_ids" in column_names("woo_stock_sync_jobs"):
        op.drop_column("woo_stock_sync_jobs", "target_item_ids")
    if "previous_unit_cost" in column_names("receipt_items"):
        op.drop_column("receipt_items", "previous_unit_cost")
