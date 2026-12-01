"""Exact post-serialization catalogue and stock trees, independent of saved finance state."""
from app.services.response_contracts import AllowedFields, ListOf, LiteralStrings, Nullable, OneOf, ProjectedValue


PAGINATION = {
    "total": int, "page": int, "page_size": int, "total_pages": int,
    "returned_count": int, "has_previous": bool, "has_next": bool,
}
FACETS = AllowedFields({"categories": ListOf(str), "brands": ListOf(str)})
VARIATION_ATTRIBUTE = AllowedFields({"id": int, "name": str, "option": str}, frozenset({"id"}))

# InventoryItemRead uses these serialized aliases; item_summary below does not.
ITEM = AllowedFields({
    "Client": Nullable(str), "SKU": Nullable(str), "Description": Nullable(str), "Category": Nullable(str),
    "Unit of Measurement": Nullable(str), "Warehouse": Nullable(str), "Inventory Location": Nullable(str),
    "Default Location": Nullable(str), "In Stock": Nullable(float), "Allocated": Nullable(float),
    "Sellable": Nullable(float), "Under Par": Nullable(bool), "On Order": Nullable(float),
    "Barcode": Nullable(str), "Manufacturer": Nullable(str), "Manufacturer Website": Nullable(str),
    "Recommended Retail Price": Nullable(float), "Sales Price": Nullable(float), "Weight": Nullable(float),
    "Default Econ Order": Nullable(float), "Default Lead Time Days": Nullable(int), "Par Level": Nullable(float),
    "Assembly": Nullable(bool), "Serializable": Nullable(bool), "Track Lot": Nullable(bool),
    "Perishable": Nullable(bool), "Re-Order": Nullable(bool), "Storage Length": Nullable(float),
    "Storage Width": Nullable(float), "Storage Height": Nullable(float), "Storage Volume": Nullable(float),
    "Brand": Nullable(str), "Tags": Nullable(str), "id": int, "imageUrl": Nullable(str),
    "active": bool, "nonInventory": bool, "wooProductId": Nullable(int), "wooVariationId": Nullable(int),
    "wooProductType": Nullable(str), "wooName": Nullable(str), "wooParentName": Nullable(str),
    "wooVariationAttributes": Nullable(ListOf(VARIATION_ATTRIBUTE)),
    "wooPermalink": Nullable(str), "wooStatus": Nullable(str), "wooManageStock": Nullable(bool),
    "wooStockStatus": Nullable(str), "wooStockQuantitySnapshot": Nullable(float),
    "wooLastSyncedAt": Nullable(str), "wooSyncStatus": Nullable(str),
    "open_orders_count": int, "open_order_quantity": float,
})
# wooSyncError is an opaque upstream diagnostic; status and mapping identity remain public.
ITEM_LIST = AllowedFields({"items": ListOf(ITEM), **PAGINATION, "facets": FACETS})

ITEM_SUMMARY = AllowedFields({
    "id": int,
    **{key: Nullable(str) for key in (
        "client", "sku", "barcode", "product_name", "description", "category", "brand", "tags",
        "image_url", "unit_of_measurement", "manufacturer", "manufacturer_website", "warehouse",
        "inventory_location", "default_location", "woo_stock_status", "woo_sync_status", "created_at", "updated_at",
    )},
    **{key: Nullable(float) for key in (
        "sales_price", "recommended_retail_price", "in_stock", "allocated", "sellable", "on_order",
        "weight", "woo_stock_quantity_snapshot",
    )},
    "under_par": bool, "active": bool, "woo_product_id": Nullable(int), "woo_variation_id": Nullable(int),
})
SEARCH_ITEM = AllowedFields({**ITEM_SUMMARY.fields, "woo_mapping_summary": AllowedFields({
    "mapped": bool, "product_id": Nullable(int), "variation_id": Nullable(int), "sync_status": Nullable(str),
})})
SEARCH = AllowedFields({"items": ListOf(SEARCH_ITEM), "total": int})
LOCATION_STOCK = AllowedFields({
    "id": int,
    **{key: Nullable(str) for key in ("warehouse", "inventory_location", "location_code", "location_name")},
    "is_default_location": bool, "in_stock": float, "allocated": float, "sellable": float,
    "on_order": float, "par_level": Nullable(float), "under_par": bool, "active": bool, "updated_at": str,
})
ITEM_LOCATION = AllowedFields({
    **LOCATION_STOCK.fields, "item_id": int,
    **{key: Nullable(str) for key in ("sku", "barcode", "description", "brand", "category")},
    "item_active": Nullable(bool),
})
ITEM_DETAIL = AllowedFields({
    "item": ITEM_SUMMARY, "stock_by_location": ListOf(LOCATION_STOCK),
    "quick_stats": AllowedFields({
        "total_locations": int,
        **{key: Nullable(str) for key in ("last_received_at", "last_counted_at", "last_adjusted_at", "last_ordered_at")},
        "total_ordered_qty_last_30_days": float, "total_fulfilled_qty_last_30_days": float,
    }),
})
BULK_PREVIEW = AllowedFields({
    "affected_count": int, "fields_to_update": ListOf(str), "sample_items": ListOf(ITEM_SUMMARY),
    "warnings": ListOf(str), "can_commit": bool,
})
BULK_RESULT = AllowedFields({"updated_count": int, "fields_updated": ListOf(str), "warnings": ListOf(str)})

SUMMARY_GROUP = AllowedFields({
    "warehouse": str, "inventory_location": str, "item_count": int,
    "total_in_stock": float, "total_allocated": float, "total_sellable": float,
    "total_on_order": float, "under_par_count": int,
})
LOCATION_SUMMARY = AllowedFields({
    "groups": ListOf(SUMMARY_GROUP), "total_items": int, "total_in_stock": float,
    "total_allocated": float, "total_sellable": float, "total_on_order": float, "under_par_count": int,
})

ADJUSTMENT = AllowedFields({
    "id": int, "adjustment_number": str, "status": str, "adjustment_type": str, "reason": str,
    "total_lines": int, "total_quantity_change": float, "notes": Nullable(str),
    "created_by": Nullable(str), "created_at": str, "committed_at": Nullable(str),
})
ADJUSTMENT_LINE = AllowedFields({
    "id": int, "item_id": int, "inventory_item_location_id": int,
    **{key: Nullable(str) for key in ("sku", "barcode", "description", "warehouse", "inventory_location", "notes")},
    "old_quantity": float, "new_quantity": Nullable(float), "quantity_change": float,
})
ADJUSTMENT_DETAIL = AllowedFields({**ADJUSTMENT.fields, "lines": ListOf(ADJUSTMENT_LINE)})
TRANSFER = AllowedFields({
    "id": int, "transfer_number": str, "status": str, "total_lines": int, "total_quantity": float,
    **{key: Nullable(str) for key in (
        "from_warehouse", "from_inventory_location", "to_warehouse", "to_inventory_location",
        "notes", "created_by", "committed_at",
    )}, "created_at": str,
})
TRANSFER_LINE = AllowedFields({
    "id": int, "item_id": int, "quantity": float, "from_inventory_item_location_id": int,
    "to_inventory_item_location_id": Nullable(int),
    **{key: Nullable(str) for key in (
        "sku", "barcode", "description", "from_warehouse", "from_inventory_location",
        "to_warehouse", "to_inventory_location", "notes",
    )},
})
TRANSFER_DETAIL = AllowedFields({**TRANSFER.fields, "lines": ListOf(TRANSFER_LINE)})
MOVEMENT = AllowedFields({
    "id": int, "item_id": int, "inventory_item_location_id": Nullable(int),
    "movement_type": str, "quantity_delta": float, "reference_id": Nullable(int), "created_at": str,
    **{key: Nullable(float) for key in (
        "previous_in_stock", "new_in_stock", "previous_location_in_stock", "new_location_in_stock",
        "previous_item_in_stock", "new_item_in_stock",
    )},
    **{key: Nullable(str) for key in (
        "sku", "barcode", "warehouse", "inventory_location", "reference_type", "reference_number",
        "description", "reason", "notes", "created_by",
    )},
})

LOCATION = AllowedFields({
    "id": int, "warehouse": str, "code": str, "name": str,
    **{key: Nullable(str) for key in ("description", "zone", "aisle", "rack", "shelf", "bin")},
    "isDefault": bool, "isActive": bool, "createdAt": str, "updatedAt": str,
})
QUALITY = AllowedFields({
    "total_items": int, "complete_items": int, "items_needing_attention": int, "completion_percent": int,
    "issues": ListOf(AllowedFields({"key": str, "label": str, "description": str, "count": int, "severity": str})),
})
SCHEMA_FIELD = AllowedFields({
    "key": str, "label": str, "type": str, "outcomes": ListOf(str), "aliases": ListOf(str),
    "required_for": ListOf(str), "example": Nullable(str), "description": str, "nullable": bool,
    "editable": bool, "quantity_related": bool, "derived": bool, "max_length": Nullable(int),
})
IMPORT_SCHEMA = AllowedFields({
    "schema_version": str, "accepted_file_types": ListOf(str), "max_file_bytes": int, "preview_ttl_hours": int,
    "protected_inventory_fields": ListOf(str), "outcomes": ListOf(AllowedFields({
        "key": str, "label": str, "description": str, "changes": str, "does_not_change": str,
        "fields": ListOf(SCHEMA_FIELD), "required_fields": ListOf(str),
    })),
})

# Only source-reviewed static operational text is allowed. Unknown diagnostics stay generic.
SAFE_DETAIL = LiteralStrings(frozenset({
    "Item not found", "Item not found.", "Item location not found", "Location not found",
    "Transfer not found", "Adjustment not found", "Inventory location not found.", "Inventory location is inactive.",
    "Transfer or adjust this location to zero before deactivating it.",
    "Create the item first, then use its explicit opening-balance endpoint for In Stock or Allocated quantities.",
    "In Stock and Allocated can only change through audited stock workflows.",
    "WooCommerce draft product creation is disabled.", "Financial catalogue sorting requires finance access.",
    "At least one adjustment line is required.", "At least one transfer line is required.",
    "Adjustment line item/location is invalid.", "Transfer line item/location is invalid.",
    "Stock adjustment reason is required.", "Adjustment type is invalid.",
    "Inventory location is inactive and cannot be changed.", "Inventory location no longer exists.",
    "Inventory location mapping is ambiguous.", "Physical inventory location is inactive and cannot be changed.",
    "Location In Stock cannot be negative.", "Location Allocated cannot be negative.",
    "Location Allocated cannot exceed In Stock.", "Location Sellable cannot be negative.",
    "Item In Stock cannot be negative.", "Item Allocated cannot be negative.",
    "Item Allocated cannot exceed In Stock.", "Item Sellable cannot be negative.",
    "Transfer quantity must be greater than zero.", "Transfer source location does not belong to the item.",
    "Location code already exists for this warehouse.", "Inventory location not found",
    "Move or clear in-stock, allocated, and on-order quantities before deactivating this location.",
    "Idempotency key was already used with a different request.",
    "An operation with this idempotency key is still in progress.",
}))
ERROR = AllowedFields({"detail": SAFE_DETAIL})
BULK_ERROR = AllowedFields({"detail": OneOf((SAFE_DETAIL, BULK_PREVIEW))})

# These are bindings for the single route-policy table, not another resolver.
CONTRACTS = {
    ("GET", "/api/items"): ITEM_LIST,
    ("GET", "/api/items/{item_id}"): ITEM,
    ("POST", "/api/items"): ITEM,
    ("PATCH", "/api/items/{item_id}"): ITEM,
    ("POST", "/api/items/{item_id}/woocommerce-draft"): ITEM,
    ("GET", "/api/items/search"): SEARCH,
    ("GET", "/api/items/{item_id}/detail"): ITEM_DETAIL,
    ("POST", "/api/items/bulk/preview"): BULK_PREVIEW,
    ("POST", "/api/items/bulk/commit"): BULK_RESULT,
    ("GET", "/api/items/facets"): FACETS,
    ("GET", "/api/items/data-quality"): QUALITY,
    ("GET", "/api/items/import/schema"): IMPORT_SCHEMA,
    ("GET", "/api/items/{item_id}/locations"): AllowedFields({"locations": ListOf(ITEM_LOCATION), "total": int}),
    ("POST", "/api/items/{item_id}/locations"): ITEM_LOCATION,
    ("PATCH", "/api/items/{item_id}/locations/{item_location_id}"): ITEM_LOCATION,
    ("GET", "/api/inventory/locations"): AllowedFields({"rows": ListOf(ITEM_LOCATION), **PAGINATION}),
    ("GET", "/api/inventory/summary/by-location"): LOCATION_SUMMARY,
    ("POST", "/api/inventory/adjustments"): ADJUSTMENT_DETAIL,
    ("GET", "/api/inventory/adjustments"): AllowedFields({"adjustments": ListOf(ADJUSTMENT), **PAGINATION}),
    ("GET", "/api/inventory/adjustments/{adjustment_id}"): ADJUSTMENT_DETAIL,
    ("POST", "/api/inventory/transfers"): TRANSFER_DETAIL,
    ("GET", "/api/inventory/transfers"): AllowedFields({"transfers": ListOf(TRANSFER), **PAGINATION}),
    ("GET", "/api/inventory/transfers/{transfer_id}"): TRANSFER_DETAIL,
    ("GET", "/api/stock-movements"): AllowedFields({"movements": ListOf(MOVEMENT), **PAGINATION}),
    ("GET", "/api/locations"): AllowedFields({"locations": ListOf(LOCATION), "total": int}),
    ("GET", "/api/locations/{location_id}"): LOCATION,
    ("POST", "/api/locations"): LOCATION,
    ("PATCH", "/api/locations/{location_id}"): LOCATION,
    ("DELETE", "/api/locations/{location_id}"): LOCATION,
}


NOTE = AllowedFields({"id": int, "inventory_item_id": int, "note": str, "note_type": str,
    "created_by": Nullable(str), "created_at": str, "updated_at": str})
DELETED = AllowedFields({"deleted": bool, "id": int})
OPENING_BALANCE = AllowedFields({"status": LiteralStrings(frozenset({"completed"})), "item_id": int,
    "in_stock": float, "allocated": float, "sellable": float})
LOCATION_CSV_TEXT = ("Warehouse", "Location Code", "Location Name", "Description", "Zone", "Aisle", "Rack", "Shelf", "Bin")
LOCATION_RAW_ROW = AllowedFields({**{key: str for key in LOCATION_CSV_TEXT}, "Default": str, "Active": str})
LOCATION_PARSED_ROW = AllowedFields({**{key: str for key in LOCATION_CSV_TEXT}, "Default": bool, "Active": bool})
LOCATION_IMPORT_MESSAGES = frozenset({
    "Warehouse is required for location import.", "Location Code is required for location import.",
    "Location Name is required for location import.", "Default: invalid boolean value.",
    "Active: invalid boolean value.", "Extra column ignored.", "Inventory request could not be completed.",
})


def location_import_message(value):
    if value in LOCATION_IMPORT_MESSAGES:
        return value
    for prefix in ("Default: invalid boolean value ", "Active: invalid boolean value ", "Extra column ignored: "):
        if value.startswith(prefix):
            return prefix.rstrip(": ") + "."
    return "Inventory request could not be completed."


LOCATION_IMPORT_MESSAGE = ProjectedValue(str, LiteralStrings(LOCATION_IMPORT_MESSAGES), location_import_message)
LOCATION_IMPORT_ERROR = AllowedFields({"row_number": Nullable(int), "warehouse": Nullable(str), "code": Nullable(str),
    "error_message": LOCATION_IMPORT_MESSAGE, "raw_row": Nullable(LOCATION_RAW_ROW)})
LOCATION_IMPORT_DIAGNOSTICS = {"warnings": ListOf(LOCATION_IMPORT_MESSAGE), "errors": ListOf(LOCATION_IMPORT_ERROR)}
LOCATION_IMPORT_PREVIEW = AllowedFields({**{key: int for key in ("total_rows", "valid_rows", "invalid_rows", "create_count", "update_count", "skipped_count")},
    **LOCATION_IMPORT_DIAGNOSTICS, "preview_rows": ListOf(AllowedFields({"row_number": int,
        "action": LiteralStrings(frozenset({"create", "update"})), "warehouse": Nullable(str), "code": Nullable(str),
        "name": Nullable(str), "warnings": ListOf(LOCATION_IMPORT_MESSAGE), "row": LOCATION_PARSED_ROW}))})
LOCATION_IMPORT_COMMIT = AllowedFields({**{key: int for key in ("import_job_id", "total_rows", "created_count", "updated_count", "skipped_count", "failed_count")}, **LOCATION_IMPORT_DIAGNOSTICS})
REMAINING_DETAIL = LiteralStrings(SAFE_DETAIL.values | frozenset({"Note is required", "Item note not found",
    "A nonblank idempotency key is required for stock-changing requests.",
    "Opening balance requires 0 <= Allocated <= In Stock.",
    "Opening balance is only allowed before any operational stock or movement history exists.",
    "CSV file is empty.", "CSV file must be UTF-8 encoded."}))
REMAINING_ERROR = AllowedFields({"detail": OneOf((REMAINING_DETAIL, AllowedFields({
    "message": LiteralStrings(frozenset({"CSV header is missing required canonical location columns."})),
    "missing_columns": ListOf(LiteralStrings(frozenset((*LOCATION_CSV_TEXT, "Default", "Active")))),
})))})
REMAINING_CONTRACTS = {
    ("GET", "/api/items/{item_id}/notes"): AllowedFields({"notes": ListOf(NOTE), "total": int}),
    ("POST", "/api/items/{item_id}/notes"): NOTE,
    ("PATCH", "/api/items/{item_id}/notes/{note_id}"): NOTE,
    ("DELETE", "/api/items/{item_id}/notes/{note_id}"): DELETED,
    ("POST", "/api/items/{item_id}/opening-balance"): OPENING_BALANCE,
    ("POST", "/api/locations/import/preview"): LOCATION_IMPORT_PREVIEW,
    ("POST", "/api/locations/import/commit"): LOCATION_IMPORT_COMMIT,
}
