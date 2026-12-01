"""Bind durable WooCommerce work to its originating store.

Revision ID: 20260913_0040
Revises: 20260913_0039
"""

from alembic import op
import sqlalchemy as sa


revision = "20260913_0040"
down_revision = "20260913_0039"
branch_labels = None
depends_on = None


LEGACY_ENVIRONMENT = "legacy-unknown"
LEGACY_QUEUE_ERROR = (
    "woo_store_identity_mismatch: this legacy operation has no provable WooCommerce store; "
    "create a new operation for the current store."
)
LEGACY_JOB_ERROR = (
    "woo_store_identity_mismatch: this legacy stock-sync job has no provable WooCommerce store; "
    "create a new job for the current store."
)


def column_names(table_name: str) -> set[str]:
    return {column["name"] for column in sa.inspect(op.get_bind()).get_columns(table_name)}


def matching_unique_constraints(table_name: str, columns: set[str]) -> list[str]:
    return [
        constraint["name"]
        for constraint in sa.inspect(op.get_bind()).get_unique_constraints(table_name)
        if constraint.get("name") and set(constraint.get("column_names") or []) == columns
    ]


def upgrade() -> None:
    if "store_identity" not in column_names("woo_writeback_queue"):
        op.add_column("woo_writeback_queue", sa.Column("store_identity", sa.String(320), nullable=True))
    stock_columns = column_names("woo_stock_sync_jobs")
    if "store_identity" not in stock_columns:
        op.add_column("woo_stock_sync_jobs", sa.Column("store_identity", sa.String(320), nullable=True))
    if "environment" not in stock_columns:
        op.add_column("woo_stock_sync_jobs", sa.Column("environment", sa.String(40), nullable=True))
    if "allowed_host" not in stock_columns:
        op.add_column("woo_stock_sync_jobs", sa.Column("allowed_host", sa.String(255), nullable=True))

    bind = op.get_bind()
    queue = sa.table(
        "woo_writeback_queue",
        sa.column("id", sa.Integer()),
        sa.column("status", sa.String()),
        sa.column("environment", sa.String()),
        sa.column("allowed_host", sa.String()),
        sa.column("store_identity", sa.String()),
        sa.column("error_message", sa.Text()),
    )
    for row in bind.execute(sa.select(
        queue.c.id,
        queue.c.status,
        queue.c.environment,
        queue.c.allowed_host,
        queue.c.error_message,
    )).mappings():
        environment = str(row["environment"] or "").strip().casefold()
        host = str(row["allowed_host"] or "").strip().casefold() or None
        proven = bool(environment and host)
        values = {
            "environment": environment or LEGACY_ENVIRONMENT,
            "allowed_host": host,
            "store_identity": f"{environment}:{host}" if proven else f"legacy-unknown:writeback:{row['id']}",
        }
        if not proven and row["status"] in {"approved", "sending"}:
            values.update(status="failed", error_message=LEGACY_QUEUE_ERROR)
        bind.execute(queue.update().where(queue.c.id == row["id"]).values(**values))

    stock_jobs = sa.table(
        "woo_stock_sync_jobs",
        sa.column("id", sa.Integer()),
        sa.column("status", sa.String()),
        sa.column("store_identity", sa.String()),
        sa.column("environment", sa.String()),
        sa.column("allowed_host", sa.String()),
        sa.column("last_error", sa.Text()),
    )
    for row in bind.execute(sa.select(stock_jobs.c.id, stock_jobs.c.status)).mappings():
        values = {
            "store_identity": f"legacy-unknown:stock-job:{row['id']}",
            "environment": LEGACY_ENVIRONMENT,
            "allowed_host": None,
        }
        if row["status"] in {"queued", "running", "cancelling"}:
            values.update(status="paused", last_error=LEGACY_JOB_ERROR)
        bind.execute(stock_jobs.update().where(stock_jobs.c.id == row["id"]).values(**values))

    old_queue_uniques = matching_unique_constraints(
        "woo_writeback_queue",
        {"operation_type", "idempotency_key"},
    )
    new_queue_uniques = matching_unique_constraints(
        "woo_writeback_queue",
        {"store_identity", "operation_type", "idempotency_key"},
    )
    with op.batch_alter_table("woo_writeback_queue") as batch:
        for constraint_name in old_queue_uniques:
            batch.drop_constraint(constraint_name, type_="unique")
        batch.alter_column("store_identity", existing_type=sa.String(320), nullable=False)
        if not new_queue_uniques:
            batch.create_unique_constraint(
                "uq_woo_writeback_store_operation_idempotency",
                ["store_identity", "operation_type", "idempotency_key"],
            )

    old_job_uniques = matching_unique_constraints("woo_stock_sync_jobs", {"idempotency_key"})
    new_job_uniques = matching_unique_constraints(
        "woo_stock_sync_jobs",
        {"store_identity", "idempotency_key"},
    )
    with op.batch_alter_table("woo_stock_sync_jobs") as batch:
        for constraint_name in old_job_uniques:
            batch.drop_constraint(constraint_name, type_="unique")
        batch.alter_column("store_identity", existing_type=sa.String(320), nullable=False)
        batch.alter_column("environment", existing_type=sa.String(40), nullable=False)
        if not new_job_uniques:
            batch.create_unique_constraint(
                "uq_woo_stock_sync_jobs_store_idempotency",
                ["store_identity", "idempotency_key"],
            )


def downgrade() -> None:
    bind = op.get_bind()
    queue = sa.table(
        "woo_writeback_queue",
        sa.column("operation_type", sa.String()),
        sa.column("idempotency_key", sa.String()),
    )
    duplicate_queue_key = bind.execute(
        sa.select(queue.c.operation_type, queue.c.idempotency_key)
        .where(queue.c.idempotency_key.is_not(None))
        .group_by(queue.c.operation_type, queue.c.idempotency_key)
        .having(sa.func.count() > 1)
        .limit(1)
    ).first()
    stock_jobs = sa.table("woo_stock_sync_jobs", sa.column("idempotency_key", sa.String()))
    duplicate_job_key = bind.execute(
        sa.select(stock_jobs.c.idempotency_key)
        .group_by(stock_jobs.c.idempotency_key)
        .having(sa.func.count() > 1)
        .limit(1)
    ).first()
    if duplicate_queue_key or duplicate_job_key:
        raise RuntimeError(
            "Cannot downgrade WooCommerce store provenance while idempotency keys are reused across stores."
        )

    new_queue_uniques = matching_unique_constraints(
        "woo_writeback_queue",
        {"store_identity", "operation_type", "idempotency_key"},
    )
    old_queue_uniques = matching_unique_constraints(
        "woo_writeback_queue",
        {"operation_type", "idempotency_key"},
    )
    with op.batch_alter_table("woo_writeback_queue") as batch:
        for constraint_name in new_queue_uniques:
            batch.drop_constraint(constraint_name, type_="unique")
        if not old_queue_uniques:
            batch.create_unique_constraint(
                "uq_woo_writeback_operation_idempotency",
                ["operation_type", "idempotency_key"],
            )
        if "store_identity" in column_names("woo_writeback_queue"):
            batch.drop_column("store_identity")

    new_job_uniques = matching_unique_constraints(
        "woo_stock_sync_jobs",
        {"store_identity", "idempotency_key"},
    )
    old_job_uniques = matching_unique_constraints("woo_stock_sync_jobs", {"idempotency_key"})
    stock_columns = column_names("woo_stock_sync_jobs")
    with op.batch_alter_table("woo_stock_sync_jobs") as batch:
        for constraint_name in new_job_uniques:
            batch.drop_constraint(constraint_name, type_="unique")
        if not old_job_uniques:
            batch.create_unique_constraint(
                "uq_woo_stock_sync_jobs_idempotency_key",
                ["idempotency_key"],
            )
        for column_name in ("allowed_host", "environment", "store_identity"):
            if column_name in stock_columns:
                batch.drop_column(column_name)
