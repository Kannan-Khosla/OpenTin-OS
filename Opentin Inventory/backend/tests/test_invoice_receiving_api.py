from hashlib import sha256
from io import BytesIO
import json

from reportlab.pdfgen import canvas

from app.core.config import Settings
from app.db.session import get_db
from app.main import app
from app.models.woocommerce import WooStockSyncJob
from app.services.invoice_receiving import parse_invoice_text
from tests.test_items_api import client, seed_item  # noqa: F401
from tests.test_locations_api import seed_location


def invoice_pdf(*, invoice_number: str = "IN20187152", quantity: int = 1, net_price: float = 38.46, line_count: int = 1) -> bytes:
    buffer = BytesIO()
    document = canvas.Canvas(buffer)
    rows = [
        "Nordic Nicotine Distribution Ltd  Invoice                    Date    Page",
        "Aug 27, 2026",
        "Invoice Number",
        invoice_number,
        "Quantity Qty Shipped B/O Item Number UPC Description UOM Sale Net Price Extended Price",
        *[
            f"{quantity}.00 649-71444 731125000001 ZYN Cool Mint 6 mg 20 Pouches EA {net_price:.2f} {net_price:.2f} {quantity * net_price:.2f}"
            for _ in range(line_count)
        ],
    ]
    y = 760
    for row in rows:
        document.drawString(40, y, row)
        y -= 18
    document.save()
    return buffer.getvalue()


def post_invoice_commit(client, payload: dict, document: bytes):
    return client.post(
        "/api/receipts/invoice/commit",
        data={"payload": json.dumps(payload)},
        files={"file": ("invoice.pdf", document, "application/pdf")},
    )


def test_invoice_parser_keeps_upc_net_price_case_pack_and_zero_shipped_rows():
    parsed = parse_invoice_text(
        """
        Nordic Nicotine Distribution Ltd  Invoice                    Date    Page
                                                               Aug 27, 2026 1
                                                                 Invoice Number
                                                                  IN20187152
        Quantity Qty                                          Whole
        Shipped B/O Item Number UPC        Description   UOM  Sale Net Price Extended Price
           1.00 888-13134 731125000002 VELO Polar Mint 10 mg 10/1 can CS 59.60 59.60 59.60
           1.00 649-71444 731125000001 ZYN Cool Mint 6 mg 20 Pouches EA 38.46 38.46 38.46
           0.00 527-08073 731125000003 Zonnic Chill Mint 4 mg EA 95.44 95.44 0.00
                                  24 Pouches
           2 123456789012 Generic Product Without UOM 7.25
        """
    )

    assert parsed["supplier"] == "Nordic Nicotine Distribution Ltd"
    assert parsed["invoice_number"] == "IN20187152"
    assert parsed["invoice_date"] == "2026-08-27"
    assert [(line["upc"], line["shipped_quantity"], line["net_price"]) for line in parsed["lines"]] == [
        ("731125000002", 1.0, 59.6),
        ("731125000001", 1.0, 38.46),
        ("731125000003", 0.0, 95.44),
        ("123456789012", 2.0, 7.25),
    ]
    assert parsed["lines"][2]["invoice_description"].endswith("24 Pouches")
    assert parsed["lines"][3]["uom_inferred"] is True


def test_invoice_parser_handles_description_first_rows_and_generic_metadata():
    parsed = parse_invoice_text(
        """
        Supplier: Canadian Nicotine Supply
        Invoice #: 12345
        Date: 13/09/2026
        Description UPC Qty UOM Unit Price Total
        ZYN Cool Mint 6 mg 731125000001 2 EA 38.46 76.92
        """
    )

    assert parsed["supplier"] == "Canadian Nicotine Supply"
    assert parsed["invoice_number"] == "12345"
    assert parsed["invoice_date"] == "2026-09-13"
    assert parsed["lines"][0] == {
        "line_number": 1,
        "shipped_quantity": 2.0,
        "backordered_quantity": 0.0,
        "supplier_item_number": "",
        "upc": "731125000001",
        "invoice_description": "ZYN Cool Mint 6 mg",
        "uom": "EA",
        "uom_inferred": False,
        "wholesale_price": 38.46,
        "net_price": 38.46,
        "extended_price": 76.92,
        "extraction_warnings": ["A nonstandard invoice row layout was detected; verify the extracted quantity and price."],
    }

    ambiguous_canadian_date = parse_invoice_text("Supplier: Canadian Nicotine Supply\nInvoice #: 12346\nDate: 03/09/2026")
    assert ambiguous_canadian_date["invoice_date"] == "2026-09-03"


def test_invoice_receiving_adds_to_current_stock_blocks_duplicate_and_reverts(client, monkeypatch):
    monkeypatch.setattr(
        "app.services.invoice_receiving.get_settings",
        lambda: Settings(_env_file=None, app_env="test", woocommerce_stock_sync_jobs_enabled=True),
    )
    seed_location(client, code="001", name="Store", isDefault=True)
    item = seed_item(
        client,
        sku="ZYN-COOL-MINT-6",
        Barcode="731125000001",
        Description="ZYN Cool Mint 6 mg 20 Pouches",
        **{"Inventory Location": "001", "Default Location": "001", "In Stock": 4, "Allocated": 0, "Unit Cost": 11},
    )
    document = invoice_pdf()
    payload = {
        "idempotency_key": "invoice-receive-1",
        "supplier": "Nordic Nicotine Distribution Ltd",
        "invoice_number": "IN20187152",
        "invoice_date": "2026-08-27",
        "document_sha256": sha256(document).hexdigest(),
        "warehouse": "Main Warehouse",
        "sync_woocommerce": True,
        "lines": [
            {
                "source_line_number": 1,
                "item_id": item["id"],
                "upc": "731125000001",
                "invoice_description": "ZYN Cool Mint 6 mg 20 Pouches",
                "uom": "EA",
                "shipped_quantity": 1,
                "pack_multiplier": 1,
                "quantity_pieces": 1,
                "net_price": 38.46,
                "unit_cost": 38.46,
                "inventory_location": "001",
            }
        ],
    }

    unverified_adjustment = post_invoice_commit(client, {**payload, "lines": [{**payload["lines"][0], "unit_cost": 30}]}, document)
    assert unverified_adjustment.status_code == 400

    committed = post_invoice_commit(client, payload, document)
    assert committed.status_code == 200, committed.text
    receipt = committed.json()
    assert client.get(f"/api/items/{item['id']}").json()["In Stock"] == 5
    assert client.get(f"/api/items/{item['id']}").json()["Unit Cost"] == 38.46
    override = app.dependency_overrides[get_db]()
    db = next(override)
    try:
        sync_job = db.get(WooStockSyncJob, receipt["woocommerce_sync"]["id"])
        assert sync_job.target_item_ids == [item["id"]]
        assert sync_job.total_items == 1
    finally:
        override.close()

    retry = post_invoice_commit(client, payload, document)
    assert retry.status_code == 200
    assert retry.json()["receipt_id"] == receipt["receipt_id"]
    assert client.get(f"/api/items/{item['id']}").json()["In Stock"] == 5

    duplicate = post_invoice_commit(client, {**payload, "idempotency_key": "invoice-receive-2"}, document)
    assert duplicate.status_code == 409

    reversal_preview = client.post(f"/api/receipts/invoice/{receipt['receipt_id']}/reversal/preview", json={})
    assert reversal_preview.status_code == 200
    assert reversal_preview.json()["lines"][0]["stock_after_reversal"] == 4

    reverted = client.post(
        f"/api/receipts/invoice/{receipt['receipt_id']}/reversal/commit",
        json={"idempotency_key": "invoice-reversal-1", "reason": "Invoice was received in error", "sync_woocommerce": False},
    )
    assert reverted.status_code == 200, reverted.text
    assert client.get(f"/api/items/{item['id']}").json()["In Stock"] == 4
    assert client.get(f"/api/items/{item['id']}").json()["Unit Cost"] == 11
    assert reverted.json()["restored_unit_costs"] == 1
    assert client.post(f"/api/receipts/invoice/{receipt['receipt_id']}/reversal/preview", json={}).status_code == 409


def test_invoice_sync_request_does_not_queue_when_stock_sync_jobs_are_disabled(client, monkeypatch):
    monkeypatch.setattr(
        "app.services.invoice_receiving.get_settings",
        lambda: Settings(_env_file=None, app_env="test", woocommerce_stock_sync_jobs_enabled=False),
    )
    seed_location(client, code="001", name="Store", isDefault=True)
    item = seed_item(
        client,
        sku="SYNC-DISABLED",
        Barcode="731125000001",
        Description="ZYN Cool Mint 6 mg 20 Pouches",
        **{"Inventory Location": "001", "In Stock": 0, "Allocated": 0, "Unit Cost": 11},
    )
    document = invoice_pdf()
    payload = {
        "idempotency_key": "invoice-sync-disabled",
        "supplier": "Nordic Nicotine Distribution Ltd",
        "invoice_number": "IN20187152",
        "invoice_date": "2026-08-27",
        "document_sha256": sha256(document).hexdigest(),
        "warehouse": "Main Warehouse",
        "sync_woocommerce": True,
        "lines": [
            {
                "source_line_number": 1,
                "item_id": item["id"],
                "upc": "731125000001",
                "invoice_description": "ZYN Cool Mint 6 mg 20 Pouches",
                "uom": "EA",
                "shipped_quantity": 1,
                "pack_multiplier": 1,
                "quantity_pieces": 1,
                "net_price": 38.46,
                "unit_cost": 38.46,
                "inventory_location": "001",
            }
        ],
    }

    committed = post_invoice_commit(client, payload, document)

    assert committed.status_code == 200, committed.text
    assert committed.json()["woocommerce_sync"] is None
    assert "stock-sync jobs are disabled" in committed.json()["warnings"][0]
    override = app.dependency_overrides[get_db]()
    db = next(override)
    try:
        assert db.query(WooStockSyncJob).count() == 0
    finally:
        override.close()


def test_invoice_reversal_aggregates_duplicate_lines_at_the_same_location(client):
    seed_location(client, code="001", name="Store", isDefault=True)
    item = seed_item(
        client,
        sku="DUPLICATE-REVERSAL",
        Barcode="731125000001",
        Description="ZYN Cool Mint 6 mg 20 Pouches",
        **{"Inventory Location": "001", "Default Location": "001", "In Stock": 0, "Allocated": 0, "Unit Cost": 10},
    )
    document = invoice_pdf(quantity=5, net_price=50, line_count=2)
    line = {
        "item_id": item["id"],
        "upc": "731125000001",
        "invoice_description": "ZYN Cool Mint 6 mg 20 Pouches",
        "uom": "EA",
        "shipped_quantity": 5,
        "pack_multiplier": 1,
        "quantity_pieces": 5,
        "net_price": 50,
        "unit_cost": 50,
        "inventory_location": "001",
        "review_required": True,
        "human_verified": True,
    }
    committed = post_invoice_commit(
        client,
        {
            "idempotency_key": "duplicate-line-receipt",
            "supplier": "Nordic Nicotine Distribution Ltd",
            "invoice_number": "IN20187152",
            "invoice_date": "2026-08-27",
            "document_sha256": sha256(document).hexdigest(),
            "warehouse": "Main Warehouse",
            "sync_woocommerce": False,
            "lines": [{**line, "source_line_number": 1}, {**line, "source_line_number": 2}],
        },
        document,
    )
    assert committed.status_code == 200, committed.text
    receipt_id = committed.json()["receipt_id"]
    location = client.get("/api/inventory/locations", params={"item_id": item["id"]}).json()["rows"][0]
    adjustment = client.post(
        "/api/inventory/adjustments",
        json={
            "idempotency_key": "duplicate-line-reversal-stock-change",
            "adjustment_type": "manual_decrease",
            "reason": "Units sold after receiving",
            "lines": [{"item_id": item["id"], "inventory_item_location_id": location["id"], "quantity_change": -3}],
        },
    )
    assert adjustment.status_code == 201, adjustment.text

    preview = client.post(f"/api/receipts/invoice/{receipt_id}/reversal/preview", json={})

    assert preview.status_code == 200
    assert preview.json()["can_revert"] is False
    assert [row["stock_after_reversal"] for row in preview.json()["lines"]] == [2, -3]
    assert "Current stock is lower" in preview.json()["lines"][1]["errors"][0]
    rejected = client.post(
        f"/api/receipts/invoice/{receipt_id}/reversal/commit",
        json={"idempotency_key": "duplicate-line-reversal", "reason": "Duplicate invoice", "sync_woocommerce": False},
    )
    assert rejected.status_code == 409
    assert client.get(f"/api/items/{item['id']}").json()["In Stock"] == 7


def test_invoice_commit_rejects_a_pdf_that_does_not_match_the_reviewed_document(client):
    seed_location(client, code="001", name="Store", isDefault=True)
    item = seed_item(client, sku="PDF-BOUNDARY", Barcode="731125000001", Description="ZYN Cool Mint 6 mg 20 Pouches", **{"Inventory Location": "001", "In Stock": 4, "Unit Cost": 11})
    reviewed = invoice_pdf()
    payload = {
        "idempotency_key": "invoice-pdf-boundary",
        "supplier": "Nordic Nicotine Distribution Ltd",
        "invoice_number": "IN20187152",
        "invoice_date": "2026-08-27",
        "document_sha256": sha256(reviewed).hexdigest(),
        "warehouse": "Main Warehouse",
        "sync_woocommerce": False,
        "lines": [{"source_line_number": 1, "item_id": item["id"], "upc": "731125000001", "invoice_description": "ZYN Cool Mint 6 mg 20 Pouches", "uom": "EA", "shipped_quantity": 1, "pack_multiplier": 1, "quantity_pieces": 1, "net_price": 38.46, "unit_cost": 38.46, "inventory_location": "001"}],
    }

    response = post_invoice_commit(client, payload, invoice_pdf(invoice_number="IN99999999"))

    assert response.status_code == 409
    assert client.get(f"/api/items/{item['id']}").json()["In Stock"] == 4


def test_invoice_reversal_retry_repairs_a_failed_woocommerce_queue_without_removing_stock_twice(client, monkeypatch):
    seed_location(client, code="001", name="Store", isDefault=True)
    item = seed_item(client, sku="REV-RETRY", Barcode="731125000001", Description="ZYN Cool Mint 6 mg 20 Pouches", **{"Inventory Location": "001", "In Stock": 0, "Allocated": 0, "Unit Cost": 11})
    document = invoice_pdf()
    payload = {
        "idempotency_key": "invoice-reversal-retry-receive",
        "supplier": "Nordic Nicotine Distribution Ltd",
        "invoice_number": "IN20187152",
        "invoice_date": "2026-08-27",
        "document_sha256": sha256(document).hexdigest(),
        "warehouse": "Main Warehouse",
        "sync_woocommerce": False,
        "lines": [{"source_line_number": 1, "item_id": item["id"], "upc": "731125000001", "invoice_description": "ZYN Cool Mint 6 mg 20 Pouches", "uom": "EA", "shipped_quantity": 1, "pack_multiplier": 1, "quantity_pieces": 1, "net_price": 38.46, "unit_cost": 38.46, "inventory_location": "001"}],
    }
    receipt = post_invoice_commit(client, payload, document).json()
    attempts = 0

    def queue_once_recovered(*_args, **_kwargs):
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise RuntimeError("queue unavailable")
        return {"id": 99, "status": "queued"}

    monkeypatch.setattr("app.services.invoice_receiving._queue_stock_sync", queue_once_recovered)
    reversal = {"idempotency_key": "invoice-reversal-retry", "reason": "Receipt was posted in error", "sync_woocommerce": True}

    first = client.post(f"/api/receipts/invoice/{receipt['receipt_id']}/reversal/commit", json=reversal)
    retry = client.post(f"/api/receipts/invoice/{receipt['receipt_id']}/reversal/commit", json=reversal)

    assert first.status_code == retry.status_code == 200
    assert "queue unavailable" in first.json()["warnings"][0]
    assert retry.json()["woocommerce_sync"] == {"id": 99, "status": "queued"}
    assert attempts == 2
    assert client.get(f"/api/items/{item['id']}").json()["In Stock"] == 0
