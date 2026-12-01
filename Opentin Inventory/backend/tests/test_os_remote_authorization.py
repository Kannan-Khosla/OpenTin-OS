"""Real request authorization with invented storage and intercepted remote seams."""
from types import SimpleNamespace

from fastapi import HTTPException
import pytest
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.inventory import InventoryItem
from tests.test_items_api import client
from tests.test_os_auth import assertion, inventory_capabilities, os_client


def headers(path, *, role="owner", **capabilities):
    return {"X-OpenTin-Identity": assertion(path, "POST", role=role, inventoryCapabilities=inventory_capabilities(**capabilities))}


def enable_draft_setting(monkeypatch):
    monkeypatch.setattr("app.api.routes.items.effective_woocommerce_settings", lambda db, settings: SimpleNamespace(woocommerce_allow_product_metadata_write=True))


@pytest.mark.parametrize("role,admin,stock,expected", [
    ("staff", False, True, 403),
    ("owner", False, True, 403),
    ("owner", True, False, 403),
    ("owner", False, False, 403),
    ("owner", True, True, 418),
])
def test_direct_woo_status_requires_independent_admin_and_stock_caps(os_client, monkeypatch, role, admin, stock, expected):
    calls = []

    def intercepted_status(*args, **kwargs):
        calls.append(kwargs)
        raise HTTPException(status_code=418, detail="Invented fixture intercepted before remote operation")

    monkeypatch.setattr("app.api.routes.orders.effective_woocommerce_settings", lambda db, settings: settings)
    monkeypatch.setattr("app.api.routes.orders.WooCommerceClient", lambda settings: object())
    monkeypatch.setattr("app.api.routes.orders.change_live_woo_order_status", intercepted_status)
    path = "/api/orders/woocommerce/17001/status"
    response = os_client.post(path, headers=headers(path, role=role, inventoryAdmin=admin, inventoryStockWrite=stock), json={"target_status": "cancelled", "idempotency_key": "invented-admin-status", "reason": "Invented authorization fixture"})
    assert response.status_code == expected, response.text
    assert len(calls) == (1 if expected == 418 else 0)
    if calls:
        assert calls[0]["actor"] == "admin@opentin.ca"


@pytest.mark.parametrize("role,admin,catalog,expected", [
    ("staff", False, True, 403),
    ("owner", False, True, 403),
    ("owner", True, False, 403),
    ("owner", False, False, 403),
    ("owner", True, True, 418),
])
def test_explicit_woo_draft_requires_independent_admin_and_catalog_caps(os_client, monkeypatch, role, admin, catalog, expected):
    created = os_client.post("/api/items", headers=headers("/api/items"), json={"SKU": "INVENTED-EXPLICIT-DRAFT"})
    assert created.status_code == 201, created.text
    enable_draft_setting(monkeypatch)
    calls = []

    def intercepted_draft(db, item, settings):
        calls.append(item.id)
        raise HTTPException(status_code=418, detail="Invented fixture intercepted before remote operation")

    monkeypatch.setattr("app.api.routes.items.create_or_link_woo_draft", intercepted_draft)
    path = f"/api/items/{created.json()['id']}/woocommerce-draft"
    response = os_client.post(path, headers=headers(path, role=role, inventoryAdmin=admin, inventoryCatalogWrite=catalog))
    assert response.status_code == expected, response.text
    assert calls == ([created.json()["id"]] if expected == 418 else [])


@pytest.mark.parametrize("role,admin,publish", [
    ("staff", False, False),
    ("owner", False, False),
    ("owner", True, True),
    # A signed capability, rather than the role name, controls this branch.
    ("staff", True, True),
])
def test_catalog_creation_persists_locally_and_only_admin_may_auto_publish(os_client, monkeypatch, role, admin, publish):
    enable_draft_setting(monkeypatch)
    calls = []

    def intercepted_draft(db, item, settings):
        calls.append(item.id)
        return item

    monkeypatch.setattr("app.api.routes.items.create_or_link_woo_draft", intercepted_draft)
    path = "/api/items"
    response = os_client.post(path, headers={**headers(path, role=role, inventoryAdmin=admin), "X-Inventory-Admin": "true"}, json={"SKU": "INVENTED-LOCAL-CATALOG"})
    assert response.status_code == 201, response.text
    with Session(os_client.test_engine) as db:
        item = db.scalar(select(InventoryItem).where(InventoryItem.sku == "INVENTED-LOCAL-CATALOG"))
        assert item is not None
        assert item.id == response.json()["id"]
    assert calls == ([response.json()["id"]] if publish else [])


def test_catalog_write_capability_remains_required_for_local_creation(os_client, monkeypatch):
    enable_draft_setting(monkeypatch)
    calls = []
    monkeypatch.setattr("app.api.routes.items.create_or_link_woo_draft", lambda *args: calls.append(args))
    response = os_client.post("/api/items", headers=headers("/api/items", inventoryCatalogWrite=False), json={"SKU": "INVENTED-DENIED-CATALOG"})
    assert response.status_code == 403
    assert calls == []
    with Session(os_client.test_engine) as db:
        assert db.scalar(select(InventoryItem).where(InventoryItem.sku == "INVENTED-DENIED-CATALOG")) is None


def test_standalone_auto_and_explicit_draft_paths_remain_compatible(client, monkeypatch):
    enable_draft_setting(monkeypatch)
    calls = []

    def intercepted_draft(db, item, settings):
        calls.append(item.id)
        return item

    monkeypatch.setattr("app.api.routes.items.create_or_link_woo_draft", intercepted_draft)
    created = client.post("/api/items", json={"SKU": "INVENTED-STANDALONE-DRAFT"})
    assert created.status_code == 201, created.text
    item_id = created.json()["id"]
    explicit = client.post(f"/api/items/{item_id}/woocommerce-draft")
    assert explicit.status_code == 200, explicit.text
    assert calls == [item_id, item_id]
