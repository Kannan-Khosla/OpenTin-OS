import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.models import Base
from app.services.woocommerce_access import change_access_mode, effective_woocommerce_settings
from app.services.woocommerce_client import WooCommerceClient, WooCommerceClientError
from app.services.woocommerce_configuration import save_woocommerce_configuration
from app.services.woocommerce_webhooks import WooCommerceWebhookError, validate_webhook_receiver_configuration, webhook_is_configured


class OfflineConfigurationCheck:
    def __init__(self, _settings):
        pass

    def check_connection(self):
        pass


def test_saved_credentials_and_read_write_mode_cannot_override_os_deployment_switch(monkeypatch):
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    original = Settings(_env_file=None, app_env="production", woocommerce_environment="production", woocommerce_configuration_encryption_key="test-configuration-encryption-key-with-32-bytes")
    with Session(engine) as db:
        save_woocommerce_configuration(
            base_url="https://store.example",
            consumer_key="ck_test_placeholder",
            consumer_secret="cs_test_placeholder",
            settings=original,
            db=db,
            client_type=OfflineConfigurationCheck,
        )
        change_access_mode(db, "read_write", "previous-owner")
        settings = effective_woocommerce_settings(db, original.model_copy(update={"opentin_os_mode": True, "opentin_os_integrations_enabled": False}))
        assert settings.woocommerce_read_enabled is True
        assert settings.woocommerce_writeback_enabled is True
        assert settings.woocommerce_read_only is False
        client = WooCommerceClient(settings)
        calls = []
        monkeypatch.setattr("app.services.woocommerce_client.httpx.request", lambda *args, **kwargs: calls.append(args))
        with pytest.raises(WooCommerceClientError, match="disabled for this OpenTin OS deployment"):
            client.list_products()
        with pytest.raises(WooCommerceClientError, match="disabled for this OpenTin OS deployment"):
            client.guarded_write("update_product_stock", "PUT", "/wp-json/wc/v3/products/1", {"stock_quantity": 1})
        with pytest.raises(WooCommerceClientError, match="disabled for this OpenTin OS deployment"):
            client._request("PUT", "/wp-json/wc/v3/products/1", payload={"stock_quantity": 1})
        assert calls == []


def test_os_deployment_switch_blocks_webhook_even_if_receiver_is_configured():
    settings = Settings(_env_file=None, opentin_os_mode=True, woocommerce_webhook_enabled=True, woocommerce_webhook_secret="test-webhook-secret-with-at-least-32-bytes", woocommerce_allowed_host="store.example")
    assert webhook_is_configured(settings) is False
    with pytest.raises(WooCommerceWebhookError, match="disabled for this OpenTin OS deployment"):
        validate_webhook_receiver_configuration(settings)
    enabled = settings.model_copy(update={"opentin_os_integrations_enabled": True})
    assert webhook_is_configured(enabled) is True
    validate_webhook_receiver_configuration(enabled)
