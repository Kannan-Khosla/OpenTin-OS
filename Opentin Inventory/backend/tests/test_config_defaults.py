from app.core.config import Settings
from app.services.auth import REGISTRATION_THROTTLE_LOCK_KEY
from app.services.location_inventory import INVENTORY_SERIALIZATION_LOCK_KEY
from app.services.woocommerce_order_reconciliation import POSTGRES_ORDER_JOB_QUEUE_LOCK_KEY
from app.services.woocommerce_orders import POSTGRES_ORDER_IMPORT_LOCK_KEY
from app.services.woocommerce_stock_sync_jobs import POSTGRES_STOCK_JOB_WORKER_LOCK_KEY


def test_external_work_is_opt_in_by_default() -> None:
    fields = Settings.model_fields

    assert fields["registration_enabled"].default is False
    assert fields["woocommerce_read_enabled"].default is False
    assert fields["woocommerce_order_reconciliation_enabled"].default is False
    assert fields["woocommerce_stock_sync_jobs_enabled"].default is False
    assert fields["woocommerce_daily_full_stock_sync_enabled"].default is False
    assert fields["auth_required"].default is True
    assert fields["opentin_os_mode"].default is False
    assert fields["opentin_os_integrations_enabled"].default is False
    assert fields["woocommerce_read_only"].default is True
    assert fields["woocommerce_writeback_enabled"].default is False
    assert fields["woocommerce_writeback_dry_run"].default is True
    assert fields["woocommerce_webhook_enabled"].default is False
    assert all(fields[name].default is False for name in fields if name.startswith("woocommerce_allow_"))


def test_staging_is_a_hosted_environment() -> None:
    settings = Settings(_env_file=None, app_env="staging")

    assert settings.is_hosted is True


def test_postgres_advisory_lock_keys_fit_signed_bigint_and_are_unique() -> None:
    keys = {
        REGISTRATION_THROTTLE_LOCK_KEY,
        INVENTORY_SERIALIZATION_LOCK_KEY,
        POSTGRES_ORDER_JOB_QUEUE_LOCK_KEY,
        POSTGRES_ORDER_IMPORT_LOCK_KEY,
        POSTGRES_STOCK_JOB_WORKER_LOCK_KEY,
    }

    assert len(keys) == 5
    assert all(0 <= key <= (2**63 - 1) for key in keys)
