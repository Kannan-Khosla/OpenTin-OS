from datetime import date
from io import BytesIO
from uuid import uuid4

import pdfplumber
from sqlalchemy import select

from app.services import receiving as receiving_service
from app.db.session import get_db
from app.main import app
from app.models.inventory import InventoryAuditEvent, InventoryItem
from app.models.receipts import Receipt
from tests.test_items_api import client, seed_item  # noqa: F401
from tests.test_locations_api import force_location_active_for_legacy_test, seed_location
from tests.test_woocommerce_order_sync_api import patch_woo_order_client, woo_order


def direct_payload(**overrides):
    payload = {
        "idempotency_key": f"receipt-{uuid4()}",
        "warehouse": "Main Warehouse",
        "reference_number": "INV-12345",
        "notes": "Manual receiving without PO",
        "created_by": "system",
        "lines": [
            {
                "sku": "RCV-001",
                "barcode": "RCV-001-BAR",
                "inventory_location": "REC-01",
                "default_location": "REC-01",
                "quantity_received": 5,
                "unit_cost": 3.5,
                "notes": "Received from delivery",
            }
        ],
    }
    payload.update(overrides)
    return payload


def setup_receiving_item_and_location(client, sku="RCV-001", barcode="RCV-001-BAR", in_stock=10, allocated=2, location_code="REC-01", active=True):
    item = seed_item(client, sku=sku, Barcode=barcode, **{"In Stock": in_stock, "Allocated": allocated, "Unit Cost": 4, "Inventory Location": location_code})
    location = seed_location(client, code=location_code, name=location_code, isActive=True)
    if not active:
        force_location_active_for_legacy_test(location["id"], False)
        location["isActive"] = False
    return item, location


def test_direct_receiving_preview_validates_valid_line(client):
    setup_receiving_item_and_location(client)

    response = client.post("/api/receipts/direct/preview", json=direct_payload())

    assert response.status_code == 200
    body = response.json()
    assert body["valid_lines"] == 1
    assert body["invalid_lines"] == 0
    assert body["preview_lines"][0]["previous_in_stock"] == 10
    assert body["preview_lines"][0]["new_in_stock"] == 15


def test_direct_receiving_preview_does_not_update_stock(client):
    setup_receiving_item_and_location(client)

    client.post("/api/receipts/direct/preview", json=direct_payload())

    item = client.get("/api/items", params={"sku": "RCV-001"}).json()["items"][0]
    assert item["In Stock"] == 10


def test_direct_receiving_commit_creates_receipt_line_stock_and_movement(client, monkeypatch):
    transaction_date = date(2026, 1, 15)
    monkeypatch.setattr("app.services.receiving.admin_today", lambda now=None: transaction_date)
    created_item, _ = setup_receiving_item_and_location(client)

    response = client.post("/api/receipts/direct/commit", json=direct_payload())

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["receipt_number"].startswith("DR-")
    assert body["status"] == "posted"
    assert body["total_lines"] == 1
    assert body["total_quantity_received"] == 5
    assert body["created_movements"] == 1

    item = client.get("/api/items", params={"sku": "RCV-001"}).json()["items"][0]
    assert item["In Stock"] == 15
    assert item["Allocated"] == 2
    assert item["Sellable"] == 13
    assert item["Unit Cost"] == 3.5
    override = app.dependency_overrides[get_db]()
    db = next(override)
    try:
        assert db.get(Receipt, body["receipt_id"]).received_date == transaction_date
        assert db.get(InventoryItem, created_item["id"]).unit_cost == 3.5
        assert db.scalar(
            select(InventoryAuditEvent).where(
                InventoryAuditEvent.item_id == created_item["id"],
                InventoryAuditEvent.event_type == "receiving_unit_cost_update",
            )
        ) is not None
    finally:
        override.close()

    detail = client.get(f"/api/receipts/{body['receipt_id']}")
    assert detail.status_code == 200
    assert detail.json()["lines"][0]["sku"] == "RCV-001"
    assert detail.json()["lines"][0]["quantity_received"] == 5

    pdf_preview = client.get(f"/api/receipts/{body['receipt_id']}/pdf", params={"preview": True})
    pdf_download = client.get(f"/api/receipts/{body['receipt_id']}/pdf")
    assert pdf_preview.status_code == 200
    assert pdf_preview.headers["content-type"] == "application/pdf"
    assert pdf_preview.headers["content-disposition"].startswith("inline;")
    assert pdf_download.headers["content-disposition"].startswith("attachment;")
    with pdfplumber.open(BytesIO(pdf_preview.content)) as document:
        pdf_text = "\n".join(page.extract_text() or "" for page in document.pages)
    assert body["receipt_number"] in pdf_text
    assert "RCV-001" in pdf_text

    movements = client.get("/api/stock-movements", params={"sku": "RCV-001", "movement_type": "receive_direct"}).json()["movements"]
    assert len(movements) == 1
    assert movements[0]["movement_type"] == "receive_direct"
    assert movements[0]["quantity_delta"] == 5
    assert movements[0]["previous_in_stock"] == 10
    assert movements[0]["new_in_stock"] == 15
    assert movements[0]["reference_type"] == "direct_receipt"


def test_direct_receiving_idempotency_replays_and_rejects_changed_payload(client):
    setup_receiving_item_and_location(client)
    payload = direct_payload(idempotency_key="direct-receipt-1")

    first = client.post("/api/receipts/direct/commit", json=payload)
    replay = client.post("/api/receipts/direct/commit", json=payload)
    changed = client.post(
        "/api/receipts/direct/commit",
        json={**payload, "lines": [{**payload["lines"][0], "quantity_received": 6}]},
    )

    assert first.status_code == replay.status_code == 200
    assert replay.json() == first.json()
    assert changed.status_code == 409
    assert client.get("/api/items", params={"sku": "RCV-001"}).json()["items"][0]["In Stock"] == 15
    assert client.get("/api/stock-movements", params={"sku": "RCV-001", "movement_type": "receive_direct"}).json()["total"] == 1


def test_direct_receiving_revalidates_after_taking_stock_locks(client, monkeypatch):
    setup_receiving_item_and_location(client)
    real_validate = receiving_service.validate_direct_receipt
    call_count = 0

    def validate_with_changed_state(payload, db):
        nonlocal call_count
        call_count += 1
        lines, receipt_errors, warnings = real_validate(payload, db)
        if call_count >= 3:
            lines[0].errors.append("Receiving state changed after preview.")
        return lines, receipt_errors, warnings

    monkeypatch.setattr(receiving_service, "validate_direct_receipt", validate_with_changed_state)

    response = client.post("/api/receipts/direct/commit", json=direct_payload())

    assert response.status_code == 409
    assert client.get("/api/items", params={"sku": "RCV-001"}).json()["items"][0]["In Stock"] == 10


def test_direct_receiving_commit_requires_a_nonblank_idempotency_key(client):
    setup_receiving_item_and_location(client)
    missing = direct_payload()
    missing.pop("idempotency_key")

    missing_response = client.post("/api/receipts/direct/commit", json=missing)
    blank_response = client.post("/api/receipts/direct/commit", json={**missing, "idempotency_key": " "})

    assert missing_response.status_code == 422
    assert blank_response.status_code == 409
    assert client.get("/api/items", params={"sku": "RCV-001"}).json()["items"][0]["In Stock"] == 10


def test_direct_receiving_fails_closed_for_duplicate_barcode(client):
    setup_receiving_item_and_location(client, sku="DUP-RCV-A", barcode="DUP-RCV")
    seed_item(client, sku="DUP-RCV-B", Barcode="DUP-RCV")

    response = client.post(
        "/api/receipts/direct/commit",
        json=direct_payload(lines=[{"barcode": "DUP-RCV", "inventory_location": "REC-01", "quantity_received": 1}]),
    )

    assert response.status_code == 400
    assert "multiple" in response.text


def test_direct_receiving_auto_allocates_oldest_waiting_processing_order(client, monkeypatch):
    seed_item(
        client,
        sku="RCV-FIFO",
        Barcode="RCV-FIFO-BAR",
        wooProductId=951,
        **{"In Stock": 0, "Allocated": 0, "Inventory Location": "REC-FIFO"},
    )
    seed_location(client, code="REC-FIFO", name="REC-FIFO")
    order_line = {
        **woo_order()["line_items"][0],
        "id": 9951,
        "product_id": 951,
        "sku": "RCV-FIFO",
        "quantity": 2,
        "meta_data": [{"key": "barcode", "value": "RCV-FIFO-BAR"}],
    }
    patch_woo_order_client(monkeypatch, [woo_order(id=951, number="RCV-WAITING", line_items=[order_line])])
    client.post("/api/integrations/woocommerce/orders/commit", json={})
    waiting = next(row for row in client.get("/api/orders/allocate").json()["orders"] if row["woo_order_number"] == "RCV-WAITING")

    response = client.post(
        "/api/receipts/direct/commit",
        json=direct_payload(
            reference_number="FIFO-RESTOCK",
            lines=[{"sku": "RCV-FIFO", "inventory_location": "REC-FIFO", "quantity_received": 2}],
        ),
    )

    assert response.status_code == 200, response.text
    detail = client.get(f"/api/orders/{waiting['id']}").json()
    assert detail["lines"][0]["quantity_allocated"] == 2
    assert detail["shows_in_allocate"] is False
    assert detail["shows_in_pick_orders"] is True


def test_receiving_by_sku_works(client):
    setup_receiving_item_and_location(client)
    payload = direct_payload(lines=[{"sku": "RCV-001", "inventory_location": "REC-01", "quantity_received": 1}])

    response = client.post("/api/receipts/direct/commit", json=payload)

    assert response.status_code == 200


def test_receiving_by_barcode_works(client):
    setup_receiving_item_and_location(client)
    payload = direct_payload(lines=[{"barcode": "RCV-001-BAR", "inventory_location": "REC-01", "quantity_received": 1}])

    response = client.post("/api/receipts/direct/commit", json=payload)

    assert response.status_code == 200


def test_direct_receiving_uses_saved_cost_when_line_omits_cost(client):
    setup_receiving_item_and_location(client)
    payload = direct_payload(lines=[{"sku": "RCV-001", "inventory_location": "REC-01", "quantity_received": 1}])

    response = client.post("/api/receipts/direct/commit", json=payload)

    assert response.status_code == 200, response.text
    assert client.get("/api/items", params={"sku": "RCV-001"}).json()["items"][0]["Unit Cost"] == 4


def test_direct_receiving_rejects_when_no_saved_or_received_cost_exists(client):
    seed_item(
        client,
        sku="RCV-NO-COST",
        Barcode="RCV-NO-COST-BAR",
        **{"In Stock": 0, "Allocated": 0, "Unit Cost": 0, "Inventory Location": "REC-01"},
    )
    seed_location(client, code="REC-01", name="REC-01")
    payload = direct_payload(
        lines=[{"sku": "RCV-NO-COST", "inventory_location": "REC-01", "quantity_received": 1}]
    )

    response = client.post("/api/receipts/direct/commit", json=payload)

    assert response.status_code == 400
    assert "Unit Cost is missing" in response.text


def test_receiving_barcode_matches_single_leading_zero_alternate(client):
    setup_receiving_item_and_location(client, sku="RCV-ZERO", barcode="012345678901")
    payload = direct_payload(lines=[{"barcode": "12345678901", "inventory_location": "REC-01", "quantity_received": 1}])

    response = client.post("/api/receipts/direct/commit", json=payload)

    assert response.status_code == 200, response.text


def test_sku_and_barcode_conflict_rejects_full_receipt(client):
    setup_receiving_item_and_location(client, sku="RCV-SKU", barcode="BAR-1")
    seed_item(client, sku="OTHER-SKU", Barcode="BAR-2")
    payload = direct_payload(lines=[{"sku": "RCV-SKU", "barcode": "BAR-2", "inventory_location": "REC-01", "quantity_received": 1}])

    response = client.post("/api/receipts/direct/commit", json=payload)

    assert response.status_code == 400
    item = client.get("/api/items", params={"sku": "RCV-SKU"}).json()["items"][0]
    assert item["In Stock"] == 10


def test_unknown_item_rejects_full_receipt(client):
    seed_location(client, code="REC-01", name="REC-01")

    response = client.post("/api/receipts/direct/commit", json=direct_payload(lines=[{"sku": "UNKNOWN", "inventory_location": "REC-01", "quantity_received": 1}]))

    assert response.status_code == 400


def test_missing_warehouse_rejects_receipt(client):
    setup_receiving_item_and_location(client)

    response = client.post("/api/receipts/direct/commit", json=direct_payload(warehouse=""))

    assert response.status_code == 400


def test_missing_inventory_location_rejects_line(client):
    setup_receiving_item_and_location(client)
    payload = direct_payload(lines=[{"sku": "RCV-001", "quantity_received": 1}])

    response = client.post("/api/receipts/direct/commit", json=payload)

    assert response.status_code == 400


def test_inactive_location_rejects_line(client):
    setup_receiving_item_and_location(client, active=False)

    response = client.post("/api/receipts/direct/commit", json=direct_payload())

    assert response.status_code == 400


def test_non_existing_location_rejects_line(client):
    seed_item(client, sku="RCV-001", Barcode="RCV-001-BAR")

    response = client.post("/api/receipts/direct/commit", json=direct_payload())

    assert response.status_code == 400


def test_quantity_less_than_or_equal_to_zero_rejects_line(client):
    setup_receiving_item_and_location(client)
    payload = direct_payload(lines=[{"sku": "RCV-001", "inventory_location": "REC-01", "quantity_received": 0}])

    response = client.post("/api/receipts/direct/commit", json=payload)

    assert response.status_code == 400


def test_multiple_valid_lines_commit_atomically(client):
    setup_receiving_item_and_location(client, sku="RCV-A", barcode="BAR-A", in_stock=1, allocated=0)
    seed_item(client, sku="RCV-B", Barcode="BAR-B", **{"In Stock": 2, "Allocated": 0, "Unit Cost": 2})
    payload = direct_payload(
        lines=[
            {"sku": "RCV-A", "inventory_location": "REC-01", "quantity_received": 2},
            {"sku": "RCV-B", "inventory_location": "REC-01", "quantity_received": 3},
        ]
    )

    response = client.post("/api/receipts/direct/commit", json=payload)

    assert response.status_code == 200
    assert client.get("/api/items", params={"sku": "RCV-A"}).json()["items"][0]["In Stock"] == 3
    assert client.get("/api/items", params={"sku": "RCV-B"}).json()["items"][0]["In Stock"] == 5


def test_invalid_line_prevents_all_stock_updates(client):
    setup_receiving_item_and_location(client, sku="RCV-A", barcode="BAR-A", in_stock=1, allocated=0)
    seed_item(client, sku="RCV-B", Barcode="BAR-B", **{"In Stock": 2, "Allocated": 0})
    payload = direct_payload(
        lines=[
            {"sku": "RCV-A", "inventory_location": "REC-01", "quantity_received": 2},
            {"sku": "RCV-B", "inventory_location": "MISSING", "quantity_received": 3},
        ]
    )

    response = client.post("/api/receipts/direct/commit", json=payload)

    assert response.status_code == 400
    assert client.get("/api/items", params={"sku": "RCV-A"}).json()["items"][0]["In Stock"] == 1
    assert client.get("/api/items", params={"sku": "RCV-B"}).json()["items"][0]["In Stock"] == 2


def test_get_receipts_lists_receipts(client):
    setup_receiving_item_and_location(client)
    client.post("/api/receipts/direct/commit", json=direct_payload())

    response = client.get("/api/receipts")

    assert response.status_code == 200
    assert response.json()["total"] == 1
    assert response.json()["receipts"][0]["receipt_type"] == "direct"


def test_get_stock_movements_returns_history(client):
    setup_receiving_item_and_location(client)
    client.post("/api/receipts/direct/commit", json=direct_payload())

    response = client.get("/api/stock-movements", params={"movement_type": "receive_direct"})

    assert response.status_code == 200
    assert response.json()["total"] == 1


def test_inventory_summary_reflects_received_stock_after_commit(client):
    setup_receiving_item_and_location(client, in_stock=10, allocated=2)
    client.post("/api/receipts/direct/commit", json=direct_payload())

    response = client.get("/api/inventory/summary/by-location", params={"inventory_location": "REC-01"})

    group = response.json()["groups"][0]
    assert group["total_in_stock"] == 15
    assert group["total_sellable"] == 13
