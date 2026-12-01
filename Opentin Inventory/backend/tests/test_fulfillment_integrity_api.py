from decimal import Decimal

import pytest
from sqlalchemy import func, select

from app.db.session import get_db
from app.main import app
from app.models.fulfillments import Fulfillment, FulfillmentLine
from app.models.inventory import InventoryAuditEvent, InventoryItem, StockMovement
from app.models.orders import OrderItem
from app.models.stock_mutations import StockMutationRequest
from app.schemas.fulfillments import FulfillmentRequest
from app.services import fulfillments
from app.services.auth import authenticated_actor
from tests.test_fulfillments_api import picked_order
from tests.test_items_api import client  # noqa: F401
from tests.test_order_workflow_api import sync_auto_allocated_order
from tests.test_woocommerce_order_sync_api import patch_woo_order_client, woo_order


def fulfillment_counts(client):
    with client.test_engine.connect() as connection:
        return tuple(connection.scalar(select(func.count(model.id))) for model in (
            Fulfillment, FulfillmentLine, InventoryAuditEvent, StockMovement, StockMutationRequest,
        ))


def test_fulfillment_api_lost_response_replays_original_proof_and_conflicts_on_changed_intent(client, monkeypatch):
    order, line = picked_order(client, monkeypatch)
    payload = {"idempotency_key": "fulfillment-lost-response", "order_ids": [order["id"]], "allow_partial": True}
    first = client.post("/api/fulfillments/commit", json=payload)
    assert first.status_code == 200
    assert first.json()["status"] == "posted"
    counts = fulfillment_counts(client)

    replay = client.post("/api/fulfillments/commit", json=payload)
    assert replay.status_code == 200
    assert replay.json() == first.json()
    changed = client.post("/api/fulfillments/commit", json={**payload, "notes": "different intent"})
    assert changed.status_code == 409
    app.dependency_overrides[authenticated_actor] = lambda: "other@example.com"
    try:
        other_actor = client.post("/api/fulfillments/commit", json=payload)
        assert other_actor.status_code == 409
    finally:
        app.dependency_overrides.pop(authenticated_actor)
    assert fulfillment_counts(client) == counts
    detail = client.get(f"/api/orders/{order['id']}").json()
    assert detail["lines"][0]["quantity_fulfilled"] == line["quantity_picked"]


@pytest.mark.parametrize("key", [None, "", " \t ", "x" * 121])
def test_fulfillment_commit_requires_bounded_nonblank_key_but_preview_does_not(client, monkeypatch, key):
    order, _ = picked_order(client, monkeypatch)
    counts = fulfillment_counts(client)
    payload = {"order_ids": [order["id"]], "allow_partial": True}
    assert client.post("/api/fulfillments/preview", json=payload).json()["total_quantity_to_fulfill"] == 2
    response = client.post("/api/fulfillments/commit", json={**payload, "idempotency_key": key})
    assert response.status_code == 409
    assert fulfillment_counts(client) == counts


def test_fulfillment_api_error_rolls_back_proof_rows_and_workflow_then_allows_retry(client, monkeypatch):
    order, _ = picked_order(client, monkeypatch)
    counts = fulfillment_counts(client)
    payload = {"idempotency_key": "fulfillment-failure-retry", "order_ids": [order["id"]], "allow_partial": True}
    original = fulfillments.add_audit_event

    def fail_after_quantity_change(*args, **kwargs):
        original(*args, **kwargs)
        args[0].flush()
        raise RuntimeError("synthetic local audit failure")

    monkeypatch.setattr(fulfillments, "add_audit_event", fail_after_quantity_change)
    response = client.post("/api/fulfillments/commit", json=payload)
    assert response.status_code == 200
    assert response.json()["status"] == "error"
    assert fulfillment_counts(client) == counts
    assert client.get(f"/api/orders/{order['id']}").json()["lines"][0]["quantity_fulfilled"] == 0
    monkeypatch.setattr(fulfillments, "add_audit_event", original)
    assert client.post("/api/fulfillments/commit", json=payload).json()["status"] == "posted"
    counts = fulfillment_counts(client)
    rejected = client.post("/api/fulfillments/commit", json={**payload, "idempotency_key": "new-ineligible-intent"})
    assert rejected.json()["status"] == "rejected"
    assert fulfillment_counts(client) == counts


def test_fulfillment_commit_false_keeps_proof_rows_and_quantities_in_callers_transaction(client, monkeypatch):
    order, line = picked_order(client, monkeypatch)
    counts = fulfillment_counts(client)
    override = app.dependency_overrides[get_db]()
    db = next(override)
    try:
        response = fulfillments.commit_fulfillment(db, FulfillmentRequest(
            idempotency_key="fulfillment-caller-owned", order_ids=[order["id"]], allow_partial=True,
        ), commit=False)
        assert response.status == "posted"
        assert db.get(OrderItem, line["id"]).quantity_fulfilled == Decimal("2")
        assert db.scalar(select(StockMutationRequest).where(StockMutationRequest.operation == "fulfillment")).status == "completed"
        db.rollback()
    finally:
        override.close()
    assert fulfillment_counts(client) == counts
    assert client.get(f"/api/orders/{order['id']}").json()["lines"][0]["quantity_fulfilled"] == 0


def test_fulfillment_rejection_with_commit_false_preserves_outer_work_without_partial_proof(client, monkeypatch):
    order, _ = picked_order(client, monkeypatch)
    override = app.dependency_overrides[get_db]()
    db = next(override)
    try:
        item = db.scalar(select(InventoryItem).where(InventoryItem.sku == "FULFILL-SKU"))
        item.description = "Caller owns this edit"
        response = fulfillments.commit_fulfillment(db, FulfillmentRequest(
            idempotency_key="fulfillment-nested-reject", lines=[{"order_line_id": order["lines"][0]["id"], "quantity_to_fulfill": 99}], allow_partial=True,
        ), commit=False)
        assert response.status == "rejected"
        db.commit()
        assert item.description == "Caller owns this edit"
        assert db.scalar(select(func.count(StockMutationRequest.id)).where(StockMutationRequest.operation == "fulfillment")) == 0
        assert db.scalar(select(func.count(Fulfillment.id))) == 0
    finally:
        override.close()


def test_fulfillment_composition_error_is_raised_and_callers_rollback_removes_all_work(client, monkeypatch):
    order, _ = picked_order(client, monkeypatch)
    counts = fulfillment_counts(client)
    original = fulfillments.add_audit_event

    def fail_after_flush(*args, **kwargs):
        original(*args, **kwargs)
        args[0].flush()
        raise RuntimeError("composed failure")

    monkeypatch.setattr(fulfillments, "add_audit_event", fail_after_flush)
    override = app.dependency_overrides[get_db]()
    db = next(override)
    try:
        item = db.scalar(select(InventoryItem).where(InventoryItem.sku == "FULFILL-SKU"))
        before_description = item.description
        item.description = "Outer operation must also roll back"
        with pytest.raises(RuntimeError, match="composed failure"):
            fulfillments.commit_fulfillment(db, FulfillmentRequest(
                idempotency_key="fulfillment-composed-error", order_ids=[order["id"]], allow_partial=True,
            ), commit=False)
        db.rollback()
        assert item.description == before_description
    finally:
        override.close()
    assert fulfillment_counts(client) == counts
    assert client.get(f"/api/orders/{order['id']}").json()["lines"][0]["quantity_fulfilled"] == 0


def test_source_quantity_growth_requires_additional_legitimate_picks_before_completion(client, monkeypatch):
    order = sync_auto_allocated_order(client, monkeypatch, sku="GROWN-ORDER", barcode="GROWN-BAR", woo_id=9861, product_id=9861, stock=10, allocated=0, quantity=3)
    first_pick = client.post("/api/picks/commit", json={"idempotency_key": "grown-first-three", "order_ids": [order["id"]], "allow_partial": True})
    assert first_pick.json()["status"] == "posted"
    source = woo_order(id=9861, number="9861", line_items=[{
        **woo_order()["line_items"][0], "id": 10861, "product_id": 9861, "sku": "GROWN-ORDER", "quantity": 5,
        "meta_data": [{"key": "barcode", "value": "GROWN-BAR"}],
    }])
    patch_woo_order_client(monkeypatch, [source])
    assert client.post("/api/integrations/woocommerce/orders/quick-sync", json={}).status_code == 200
    grown = client.get(f"/api/orders/{order['id']}").json()
    assert grown["lines"][0]["quantity_ordered"] == 5
    assert grown["lines"][0]["quantity_picked"] == 3

    blocked = client.post(f"/api/orders/{order['id']}/complete/commit", json={"completion_mode": "complete_picked", "queue_woo_status_update": False})
    assert blocked.status_code == 400
    assert "fully picked" in blocked.text
    second_pick = client.post("/api/picks/commit", json={"idempotency_key": "grown-additional-two", "order_ids": [order["id"]], "allow_partial": True})
    assert second_pick.json()["status"] == "posted"
    assert second_pick.json()["total_quantity_picked"] == 2
    complete = client.post(f"/api/orders/{order['id']}/complete/commit", json={"completion_mode": "complete_picked", "queue_woo_status_update": False})
    assert complete.status_code == 200
    assert complete.json()["status"] == "completed"
    with client.test_engine.connect() as connection:
        item_id = connection.scalar(select(InventoryItem.id).where(InventoryItem.sku == "GROWN-ORDER"))
        assert connection.scalar(select(InventoryItem.in_stock).where(InventoryItem.id == item_id)) == Decimal("5")
        movements = connection.execute(select(StockMovement.quantity_change).where(StockMovement.inventory_item_id == item_id, StockMovement.movement_type == "pick_stock_reduction")).scalars().all()
        audits = connection.execute(select(InventoryAuditEvent.quantity_delta).where(InventoryAuditEvent.item_id == item_id, InventoryAuditEvent.event_type == "pick_stock_reduction")).scalars().all()
        assert sorted(movements) == sorted(audits) == [Decimal("-3"), Decimal("-2")]
