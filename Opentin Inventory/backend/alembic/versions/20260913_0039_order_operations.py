"""Add safe order operations and internal order metadata.

Revision ID: 20260913_0039
Revises: 20260913_0038
"""

from alembic import op
import sqlalchemy as sa


revision = "20260913_0039"
down_revision = "20260913_0038"
branch_labels = None
depends_on = None


def column_names(table_name: str) -> set[str]:
    return {column["name"] for column in sa.inspect(op.get_bind()).get_columns(table_name)}


def table_names() -> set[str]:
    return set(sa.inspect(op.get_bind()).get_table_names())


def matching_foreign_keys(table_name: str, column_name: str) -> list[str | None]:
    return [
        foreign_key.get("name")
        for foreign_key in sa.inspect(op.get_bind()).get_foreign_keys(table_name)
        if foreign_key.get("constrained_columns") == [column_name]
        and foreign_key.get("referred_table") == "inventory_items"
        and foreign_key.get("referred_columns") == ["id"]
    ]


def matching_unique_constraints(table_name: str, columns: set[str]) -> list[str | None]:
    return [
        constraint.get("name")
        for constraint in sa.inspect(op.get_bind()).get_unique_constraints(table_name)
        if set(constraint.get("column_names") or []) == columns
    ]


def upgrade() -> None:
    existing_order_columns = column_names("order_items")
    existing_original_item_fks = matching_foreign_keys("order_items", "substituted_from_inventory_item_id")
    with op.batch_alter_table("order_items") as batch:
        for column in (
            sa.Column("substituted_from_inventory_item_id", sa.Integer()),
            sa.Column("substitution_reason", sa.Text()),
            sa.Column("substituted_by", sa.String(120)),
            sa.Column("substituted_at", sa.DateTime(timezone=True)),
            sa.Column("local_invoice_unit_price", sa.Numeric(12, 2)),
        ):
            if column.name not in existing_order_columns:
                batch.add_column(column)
        if not existing_original_item_fks:
            batch.create_foreign_key(
                "fk_order_items_substituted_from_inventory_item",
                "inventory_items",
                ["substituted_from_inventory_item_id"],
                ["id"],
            )

    indexes = {index["name"] for index in sa.inspect(op.get_bind()).get_indexes("order_items")}
    if "ix_order_items_substituted_from_inventory_item_id" not in indexes:
        op.create_index(
            "ix_order_items_substituted_from_inventory_item_id",
            "order_items",
            ["substituted_from_inventory_item_id"],
        )

    existing_writeback_columns = column_names("woo_writeback_queue")
    existing_writeback_uniques = matching_unique_constraints(
        "woo_writeback_queue",
        {"operation_type", "idempotency_key"},
    )
    with op.batch_alter_table("woo_writeback_queue") as batch:
        if "idempotency_key" not in existing_writeback_columns:
            batch.add_column(sa.Column("idempotency_key", sa.String(120)))
        if not existing_writeback_uniques:
            batch.create_unique_constraint(
                "uq_woo_writeback_operation_idempotency",
                ["operation_type", "idempotency_key"],
            )

    op.execute(
        sa.text(
            """
            UPDATE order_items
            SET local_invoice_unit_price = COALESCE(
                (SELECT sales_price FROM inventory_items WHERE inventory_items.id = order_items.inventory_item_id),
                (SELECT recommended_retail_price FROM inventory_items WHERE inventory_items.id = order_items.inventory_item_id),
                unit_price
            )
            WHERE substituted_from_inventory_item_id IS NOT NULL
               OR sync_status = 'local_added'
            """
        )
    )

    existing_tables = table_names()
    if "order_notes" not in existing_tables:
        op.create_table(
            "order_notes",
            sa.Column("id", sa.Integer(), primary_key=True),
            sa.Column("order_id", sa.Integer(), nullable=False),
            sa.Column("note", sa.Text(), nullable=False),
            sa.Column("note_type", sa.String(40), nullable=False, server_default="manual"),
            sa.Column("created_by", sa.String(320), nullable=False),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
            sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
            sa.ForeignKeyConstraint(["order_id"], ["orders.id"], name="fk_order_notes_order", ondelete="CASCADE"),
        )
        op.create_index("ix_order_notes_order_id", "order_notes", ["order_id"])
        op.create_index("ix_order_notes_note_type", "order_notes", ["note_type"])
        op.create_index("ix_order_notes_created_by", "order_notes", ["created_by"])
        op.create_index("ix_order_notes_created_at", "order_notes", ["created_at"])

    if "order_tags" not in existing_tables:
        op.create_table(
            "order_tags",
            sa.Column("id", sa.Integer(), primary_key=True),
            sa.Column("name", sa.String(80), nullable=False),
            sa.Column("normalized_name", sa.String(80), nullable=False),
            sa.Column("color", sa.String(7), nullable=False),
            sa.Column("created_by", sa.String(320), nullable=False),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
            sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        )
        op.create_index("ix_order_tags_normalized_name", "order_tags", ["normalized_name"], unique=True)
        op.create_index("ix_order_tags_created_by", "order_tags", ["created_by"])

    if "order_tag_assignments" not in existing_tables:
        op.create_table(
            "order_tag_assignments",
            sa.Column("order_id", sa.Integer(), nullable=False),
            sa.Column("tag_id", sa.Integer(), nullable=False),
            sa.Column("position", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("assigned_by", sa.String(320), nullable=False),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
            sa.ForeignKeyConstraint(["order_id"], ["orders.id"], name="fk_order_tag_assignments_order", ondelete="CASCADE"),
            sa.ForeignKeyConstraint(["tag_id"], ["order_tags.id"], name="fk_order_tag_assignments_tag", ondelete="CASCADE"),
            sa.PrimaryKeyConstraint("order_id", "tag_id", name="pk_order_tag_assignments"),
        )
        op.create_index("ix_order_tag_assignments_tag_id", "order_tag_assignments", ["tag_id"])
        op.create_index(
            "ix_order_tag_assignments_order_position",
            "order_tag_assignments",
            ["order_id", "position"],
        )


def downgrade() -> None:
    existing_tables = table_names()
    if "order_tag_assignments" in existing_tables:
        op.drop_table("order_tag_assignments")
    if "order_notes" in existing_tables:
        op.drop_table("order_notes")
    if "order_tags" in existing_tables:
        op.drop_table("order_tags")

    existing_writeback_uniques = matching_unique_constraints(
        "woo_writeback_queue",
        {"operation_type", "idempotency_key"},
    )
    existing_writeback_columns = column_names("woo_writeback_queue")
    with op.batch_alter_table("woo_writeback_queue") as batch:
        for constraint_name in existing_writeback_uniques:
            if constraint_name:
                batch.drop_constraint(constraint_name, type_="unique")
        if "idempotency_key" in existing_writeback_columns:
            batch.drop_column("idempotency_key")

    indexes = {index["name"] for index in sa.inspect(op.get_bind()).get_indexes("order_items")}
    if "ix_order_items_substituted_from_inventory_item_id" in indexes:
        op.drop_index("ix_order_items_substituted_from_inventory_item_id", table_name="order_items")
    existing_original_item_fks = matching_foreign_keys("order_items", "substituted_from_inventory_item_id")
    existing_order_columns = column_names("order_items")
    with op.batch_alter_table("order_items") as batch:
        for constraint_name in existing_original_item_fks:
            if constraint_name:
                batch.drop_constraint(constraint_name, type_="foreignkey")
        for column_name in (
            "local_invoice_unit_price",
            "substituted_at",
            "substituted_by",
            "substitution_reason",
            "substituted_from_inventory_item_id",
        ):
            if column_name in existing_order_columns:
                batch.drop_column(column_name)
