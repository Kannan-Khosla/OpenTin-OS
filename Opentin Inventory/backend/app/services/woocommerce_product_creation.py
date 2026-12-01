from datetime import datetime, timezone
from decimal import Decimal

from sqlalchemy.orm import Session

from app.core.config import Settings
from app.models.inventory import InventoryItem
from app.services.woocommerce_client import OPENTIN_ITEM_META_KEY, WooCommerceClient, WooCommerceClientError
from app.services.woocommerce_sync import attach_woo_mapping, ensure_mapping_record, normalize_remote_record


def create_or_link_woo_draft(db: Session, item: InventoryItem, settings: Settings) -> InventoryItem:
    if item.woo_product_id is not None:
        return item

    item.woo_sync_status = "draft_create_pending"
    item.woo_sync_error = None
    db.commit()

    try:
        client = WooCommerceClient(settings)
        client.validate_write_guard("create_draft_product", "POST", "/wp-json/wc/v3/products")
        matches = [product for product in client.list_products_by_sku(item.sku or "") if str(product.get("sku") or "").strip() == (item.sku or "").strip()]
        owned_matches = [product for product in matches if product_belongs_to_item(product, item.id)]
        if len(owned_matches) > 1:
            raise WooCommerceClientError("Multiple WooCommerce products claim this Inventory item.")
        if matches and not owned_matches:
            raise WooCommerceClientError("This SKU already exists in WooCommerce and must be reviewed before it can be mapped.")

        created = not owned_matches
        product = owned_matches[0] if owned_matches else client.guarded_write(
            "create_draft_product",
            "POST",
            "/wp-json/wc/v3/products",
            draft_product_payload(item),
        )
        validate_created_product(product, item)
        record = normalize_remote_record(product)
        attach_woo_mapping(item, record, datetime.now(timezone.utc))
        ensure_mapping_record(db, item, record, mapping_source="inventory_create")
        item.woo_sync_status = "draft_created" if created else "draft_linked"
        db.commit()
    except (WooCommerceClientError, ValueError) as error:
        db.rollback()
        item = db.get(InventoryItem, item.id)
        assert item is not None
        item.woo_sync_status = "draft_create_failed"
        item.woo_sync_error = error.message if isinstance(error, WooCommerceClientError) else str(error)
        db.commit()

    db.refresh(item)
    return item


def draft_product_payload(item: InventoryItem) -> dict:
    name = (item.woo_name or item.description or item.sku or "").strip()
    sku = (item.sku or "").strip()
    if not name or not sku:
        raise ValueError("A product name and SKU are required before creating a WooCommerce draft.")

    payload = {
        "name": name,
        "type": "simple",
        "status": "draft",
        "sku": sku,
        "manage_stock": True,
        "stock_quantity": 0,
        "stock_status": "outofstock",
        "meta_data": [{"key": OPENTIN_ITEM_META_KEY, "value": str(item.id)}],
    }
    regular_price = item.recommended_retail_price if item.recommended_retail_price is not None else item.sales_price
    if regular_price is not None:
        payload["regular_price"] = money_string(regular_price)
    if item.sales_price is not None and regular_price is not None and Decimal(item.sales_price) < Decimal(regular_price):
        payload["sale_price"] = money_string(item.sales_price)
    if item.barcode:
        payload["global_unique_id"] = item.barcode.strip()
    if item.weight is not None:
        payload["weight"] = format(Decimal(item.weight).normalize(), "f")
    return payload


def product_belongs_to_item(product: dict, item_id: int) -> bool:
    return any(
        meta.get("key") == OPENTIN_ITEM_META_KEY and str(meta.get("value") or "") == str(item_id)
        for meta in product.get("meta_data") or []
        if isinstance(meta, dict)
    )


def validate_created_product(product: dict, item: InventoryItem) -> None:
    if not isinstance(product.get("id"), int) or product["id"] <= 0:
        raise WooCommerceClientError("WooCommerce did not return a valid product ID.")
    if product.get("type") != "simple" or product.get("status") != "draft":
        raise WooCommerceClientError("WooCommerce did not create the product as a simple Draft product.")
    if str(product.get("sku") or "").strip() != (item.sku or "").strip():
        raise WooCommerceClientError("WooCommerce returned a different SKU than Inventory sent.")
    if not product_belongs_to_item(product, item.id):
        raise WooCommerceClientError("WooCommerce did not preserve the Inventory ownership marker.")


def money_string(value: Decimal) -> str:
    return f"{Decimal(value):.2f}"
