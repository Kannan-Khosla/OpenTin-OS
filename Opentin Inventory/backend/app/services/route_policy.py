"""Exact route authorization and response contracts; specialists remain disabled."""
from dataclasses import dataclass, replace
from enum import StrEnum
from types import MappingProxyType

from fastapi import Depends, HTTPException, Request
from fastapi.routing import APIRoute, iter_route_contexts
from starlette.routing import Match

from app.core.config import Settings, get_settings
from app.services.auth import INVENTORY_CAPABILITY_KEYS, gateway_identity, require_authenticated_user
from app.services.private_service import CHECKOUT_OPERATIONS, READINESS_PATH, require_private_service
from app.services.response_contracts import OutputKind, OWN_USER_TREE, READINESS_TREE, valid_tree
from app.services.catalogue_stock_contracts import CONTRACTS, ERROR, BULK_ERROR
from app.services.catalogue_stock_contracts import REMAINING_CONTRACTS, REMAINING_ERROR
from app.services.woocommerce_operational_contracts import CONTRACTS as WOOCOMMERCE_OPERATIONAL_CONTRACTS, ERROR as WOOCOMMERCE_OPERATIONAL_ERROR
from app.services.user_state_contracts import CONTRACTS as USER_STATE_CONTRACTS, ERROR as USER_STATE_ERROR
from app.services.receiving_count_contracts import CONTRACTS as RECEIVING_CONTRACTS, ERROR_CONTRACTS
from app.services.order_contracts import CONTRACTS as ORDER_CONTRACTS, ERROR as ORDER_ERROR
from app.services.delivery_dashboard_contracts import CONTRACTS as DELIVERY_DASHBOARD_CONTRACTS, ERROR as DELIVERY_DASHBOARD_ERROR
from app.services.allocation_pick_fulfillment_contracts import CONTRACTS as ALLOCATION_PICK_FULFILLMENT_CONTRACTS, ERROR as ALLOCATION_PICK_FULFILLMENT_ERROR


class OutputProfile(StrEnum):
    ADMINISTRATION = "administration"
    ARTIFACT = "artifact"
    AUTHENTICATION = "authentication"
    CATALOG = "catalog"
    DELIVERY = "delivery"
    FINANCIAL = "financial"
    FINANCIAL_ARTIFACT = "financial-artifact"
    HEALTH = "health"
    IMPORT_HISTORY = "import-history"
    INTEGRATION = "integration"
    LOCATIONS = "locations"
    ORDERS = "orders"
    RECEIVING = "receiving"
    STOCK = "stock"
    USER_STATE = "user-state"
    WEBHOOK = "webhook"


@dataclass(frozen=True)
class RoutePolicy:
    required_capabilities: tuple[str, ...]
    output_profile: OutputProfile
    boundary: str = "browser"
    output_kind: OutputKind = OutputKind.JSON
    restricted_tree: object = None
    error_tree: object = None


# Each row is a method and exact effective template, including hidden aliases.
# No policy is inferred from URL prefixes, endpoint names, or HTTP verbs.
ROUTE_POLICIES: dict[tuple[str, str], RoutePolicy] = {}


def _declare(capabilities, profile, routes, boundary="browser", output_kind=OutputKind.JSON):
    for method, path in routes:
        key = (method, path)
        if key in ROUTE_POLICIES:
            raise RuntimeError(f"Duplicate Inventory policy: {key}")
        ROUTE_POLICIES[key] = RoutePolicy(capabilities, profile, boundary, output_kind)


_declare((), OutputProfile.HEALTH, [
    ('GET', '/health'),
    ('GET', '/ready'),
], boundary='public')

_declare((), OutputProfile.HEALTH, [('GET', READINESS_PATH)], boundary='service')
_declare((), OutputProfile.STOCK, list(CHECKOUT_OPERATIONS), boundary='service')

_declare(('inventoryAdmin',), OutputProfile.ADMINISTRATION, [
    ('GET', '/ready/details'),
    ('GET', '/api/reports/sharing/status'),
    ('GET', '/api/reports/google-sheets/configuration'),
    ('POST', '/api/reports/google-sheets/configuration'),
    ('POST', '/api/reports/google-sheets/oauth/start'),
    ('GET', '/api/reports/google-sheets/oauth/callback'),
])

_declare((), OutputProfile.AUTHENTICATION, [
    ('POST', '/api/auth/register'),
    ('POST', '/api/auth/login'),
], boundary='os-account')

_declare(('inventoryRead',), OutputProfile.AUTHENTICATION, [
    ('POST', '/api/auth/logout'),
    ('GET', '/api/auth/me'),
])

_declare(('inventoryRead',), OutputProfile.STOCK, [
    ('GET', '/api/dashboard'),
    ('GET', '/api/dashboard/summary'),
    ('GET', '/api/dashboard/activity'),
    ('GET', '/api/dashboard/warnings'),
    ('GET', '/api/allocations/exceptions'),
    ('GET', '/api/allocations'),
    ('GET', '/api/allocations/{allocation_id}'),
    ('GET', '/api/picks/orders/{order_id}/scanner'),
    ('GET', '/api/picks'),
    ('GET', '/api/picks/{pick_id}'),
    ('GET', '/api/fulfillments'),
    ('GET', '/api/fulfillments/{fulfillment_id}'),
    ('GET', '/api/inventory/locations'),
    ('GET', '/api/inventory/transfers'),
    ('GET', '/api/inventory/transfers/{transfer_id}'),
    ('GET', '/api/inventory/adjustments'),
    ('GET', '/api/inventory/adjustments/{adjustment_id}'),
    ('GET', '/api/inventory/summary/by-location'),
    ('GET', '/api/cycle-counts'),
    ('GET', '/api/cycle-counts/{cycle_count_id}'),
    ('GET', '/api/stock-movements'),
    ('GET', '/api/scanner/inventory/lookup'),
    ('GET', '/api/scanner/location/lookup'),
])

_declare(('inventoryFinanceRead',), OutputProfile.FINANCIAL, [
    ('GET', '/api/business-dashboard'),
    ('GET', '/api/business-dashboard/today'),
    ('GET', '/api/business-dashboard/open-orders'),
    ('GET', '/api/business-dashboard/woocommerce-open-orders'),
    ('GET', '/api/business-dashboard/subscriptions'),
    ('GET', '/api/business-dashboard/revenue-comparison'),
    ('GET', '/api/business-dashboard/order-map'),
    ('GET', '/api/insights/overview'),
    ('GET', '/api/insights/orders-revenue'),
    ('GET', '/api/insights/customer-metrics'),
    ('GET', '/api/insights/customer-segmentation'),
    ('GET', '/api/insights/product-sku'),
    ('GET', '/api/insights/subscriptions'),
    ('GET', '/api/insights/subscription-products'),
    ('GET', '/api/insights/inventory-forecasting'),
    ('GET', '/api/insights/coupons'),
    ('GET', '/api/insights/payment-health'),
    ('GET', '/api/insights/geography'),
    ('GET', '/api/insights/product-affinity'),
    ('GET', '/api/insights/reorder-forecast'),
    ('GET', '/api/reports'),
    ('POST', '/api/reports/runs/{report_key}'),
    ('POST', '/api/reports/jobs/{report_key}'),
    ('POST', '/api/reports/jobs/latest/{report_key}'),
    ('GET', '/api/reports/jobs/{job_id}'),
    ('GET', '/api/reports/runs/{run_id}'),
    ('GET', '/api/reports/received-inventory'),
    ('GET', '/api/reports/received-inventory/summary'),
    ('GET', '/api/reports/fulfillments'),
    ('GET', '/api/reports/fulfillments/summary'),
    ('GET', '/api/reports/sku-orders'),
    ('GET', '/api/reports/sku-orders/summary'),
    ('GET', '/api/reports/inventory-valuation'),
    ('GET', '/api/reports/inventory-valuation/summary'),
    ('GET', '/api/reports/low-stock'),
    ('GET', '/api/reports/low-stock/summary'),
    ('GET', '/api/reports/stock-movement-ledger'),
    ('GET', '/api/reports/stock-movement-ledger/summary'),
    ('GET', '/api/reports/item-activity'),
    ('GET', '/api/reports/item-activity/summary'),
    ('GET', '/api/reports/location-utilization'),
    ('GET', '/api/reports/location-utilization/summary'),
    ('GET', '/api/reports/margin-by-sku'),
    ('GET', '/api/reports/margin-by-sku/summary'),
    ('GET', '/api/reports/receiving-cost'),
    ('GET', '/api/reports/receiving-cost/summary'),
    ('GET', '/api/reports/adjustments'),
    ('GET', '/api/reports/adjustments/summary'),
])

_declare(('inventoryFinanceRead', 'inventoryExport'), OutputProfile.FINANCIAL_ARTIFACT, [
    ('GET', '/api/insights/{dashboard}/export'),
    ('GET', '/api/reports/runs/{run_id}/csv'),
    ('GET', '/api/reports/runs/{run_id}/pdf'),
    ('GET', '/api/reports/received-inventory/export'),
    ('GET', '/api/reports/fulfillments/export'),
    ('GET', '/api/reports/sku-orders/export'),
    ('GET', '/api/reports/inventory-valuation/export'),
    ('GET', '/api/reports/low-stock/export'),
    ('GET', '/api/reports/stock-movement-ledger/export'),
    ('GET', '/api/reports/item-activity/export'),
    ('GET', '/api/reports/location-utilization/export'),
    ('GET', '/api/reports/margin-by-sku/export'),
    ('GET', '/api/reports/receiving-cost/export'),
    ('GET', '/api/reports/adjustments/export'),
], output_kind=OutputKind.FILE)

_declare(('inventoryRead',), OutputProfile.CATALOG, [
    ('GET', '/api/items/import/schema'),
    ('GET', '/api/items/import/profiles'),
    ('GET', '/api/items/import/previews/{preview_id}'),
    ('GET', '/api/items/import/previews/{preview_id}/rows'),
    ('GET', '/api/items/search'),
    ('GET', '/api/items/facets'),
    ('GET', '/api/items'),
    ('GET', '/api/items/data-quality'),
    ('GET', '/api/items/{item_id}'),
    ('GET', '/api/items/{item_id}/detail'),
    ('GET', '/api/items/{item_id}/activity'),
    ('GET', '/api/items/{item_id}/history'),
    ('GET', '/api/items/{item_id}/receipts'),
    ('GET', '/api/items/{item_id}/cycle-counts'),
    ('GET', '/api/items/{item_id}/adjustments'),
    ('GET', '/api/items/{item_id}/transfers'),
    ('GET', '/api/items/{item_id}/allocations'),
    ('GET', '/api/items/{item_id}/picks'),
    ('GET', '/api/items/{item_id}/fulfillments'),
    ('GET', '/api/items/{item_id}/orders'),
    ('GET', '/api/items/{item_id}/stock-movements'),
    ('GET', '/api/items/{item_id}/notes'),
    ('GET', '/api/items/{item_id}/locations'),
])

_declare(('inventoryRead', 'inventoryExport'), OutputProfile.ARTIFACT, [
    ('GET', '/api/inventory/export/by-location'),
    ('GET', '/api/items/import/templates/{outcome}'),
    ('GET', '/api/items/export'),
    ('GET', '/api/items/enrichment/export'),
    ('GET', '/api/allocations/exceptions/export'),
    ('GET', '/api/allocations/{allocation_id}/export'),
    ('GET', '/api/picks/{pick_id}/export'),
    ('GET', '/api/fulfillments/{fulfillment_id}/export'),
    ('GET', '/api/inventory/locations/export'),
    ('GET', '/api/locations/export'),
    ('GET', '/api/cycle-counts/{cycle_count_id}/export'),
    ('GET', '/api/stock-movements/export'),
    ('GET', '/api/orders/open/export'),
    ('GET', '/api/orders/completed/export'),
    ('GET', '/api/routes/{route_id}/export'),
], output_kind=OutputKind.FILE)

_declare(('inventoryCatalogWrite',), OutputProfile.CATALOG, [
    ('POST', '/api/items/import/profiles'),
    ('PATCH', '/api/items/import/profiles/{profile_id}'),
    ('DELETE', '/api/items/import/profiles/{profile_id}'),
    ('POST', '/api/items/import/previews'),
    ('PATCH', '/api/items/import/previews/{preview_id}/mapping'),
    ('PATCH', '/api/items/import/previews/{preview_id}/rows/{row_number}'),
    ('POST', '/api/items/import/previews/{preview_id}/revalidate'),
    ('POST', '/api/items/import/previews/{preview_id}/commit'),
    ('POST', '/api/items/import/previews/{preview_id}/cancel'),
    ('POST', '/api/items/bulk/preview'),
    ('POST', '/api/items/bulk/commit'),
    ('POST', '/api/items/enrichment/preview'),
    ('POST', '/api/items/enrichment/commit'),
    ('POST', '/api/items/import/preview'),
    ('POST', '/api/items/import/commit'),
    ('POST', '/api/items/{item_id}/notes'),
    ('PATCH', '/api/items/{item_id}/notes/{note_id}'),
    ('DELETE', '/api/items/{item_id}/notes/{note_id}'),
    ('POST', '/api/items'),
    ('PATCH', '/api/items/{item_id}'),
])

_declare(('inventoryAdmin', 'inventoryCatalogWrite'), OutputProfile.CATALOG, [
    ('POST', '/api/items/{item_id}/woocommerce-draft'),
])

_declare(('inventoryStockWrite',), OutputProfile.CATALOG, [
    ('POST', '/api/items/{item_id}/locations'),
    ('PATCH', '/api/items/{item_id}/locations/{item_location_id}'),
    ('POST', '/api/items/{item_id}/opening-balance'),
])

_declare(('inventoryStockWrite',), OutputProfile.STOCK, [
    ('POST', '/api/allocations/preview'),
    ('POST', '/api/allocations/commit'),
    ('POST', '/api/allocations/auto/commit'),
    ('POST', '/api/picks/preview'),
    ('POST', '/api/picks/commit'),
    ('POST', '/api/picks/orders/{order_id}/scan/preview'),
    ('POST', '/api/picks/orders/{order_id}/scan/commit'),
    ('POST', '/api/fulfillments/preview'),
    ('POST', '/api/fulfillments/commit'),
    ('POST', '/api/inventory/transfers'),
    ('POST', '/api/inventory/adjustments'),
    ('POST', '/api/cycle-counts/preview'),
    ('POST', '/api/cycle-counts/commit'),
    ('POST', '/api/scanner/receiving/scan/preview'),
    ('POST', '/api/scanner/receiving/scan/commit'),
    ('POST', '/api/scanner/cycle-count/preview'),
    ('POST', '/api/scanner/cycle-count/commit'),
    ('POST', '/api/scanner/transfers/preview'),
    ('POST', '/api/scanner/transfers/commit'),
    ('POST', '/api/scanner/adjustments/preview'),
    ('POST', '/api/scanner/adjustments/commit'),
])

_declare(('inventoryAdmin',), OutputProfile.INTEGRATION, [
    ('POST', '/api/integrations/woocommerce/access-mode'),
    ('POST', '/api/integrations/woocommerce/configuration'),
    ('POST', '/api/integrations/woocommerce/writeback/stock/preview'),
    ('POST', '/api/integrations/woocommerce/writeback/stock/sync'),
    ('POST', '/api/integrations/woocommerce/writeback/stock/jobs/{job_id}/resume'),
    ('POST', '/api/integrations/woocommerce/writeback/stock/jobs/{job_id}/cancel'),
    ('POST', '/api/integrations/woocommerce/writeback/order-status/preview'),
    ('POST', '/api/integrations/woocommerce/writeback/queue'),
    ('POST', '/api/integrations/woocommerce/writeback/queue/{queue_id}/approve'),
    ('POST', '/api/integrations/woocommerce/writeback/queue/{queue_id}/send'),
    ('POST', '/api/integrations/woocommerce/writeback/queue/{queue_id}/revalidate'),
    ('POST', '/api/integrations/woocommerce/writeback/queue/{queue_id}/cancel'),
    ('POST', '/api/integrations/woocommerce/writeback/{queue_id}/approve'),
    ('POST', '/api/integrations/woocommerce/writeback/{queue_id}/send'),
    ('POST', '/api/integrations/woocommerce/writeback/{queue_id}/cancel'),
])

_declare(('inventoryRead',), OutputProfile.INTEGRATION, [
    ('GET', '/api/integrations/woocommerce/status'),
    ('GET', '/api/integrations/woocommerce/orders/fetch-jobs'),
    ('GET', '/api/integrations/woocommerce/webhooks/events'),
    ('GET', '/api/integrations/woocommerce/sync-runs'),
    ('GET', '/api/integrations/woocommerce/sync-runs/{sync_run_id}'),
    ('GET', '/api/integrations/woocommerce/remap/candidates'),
    ('GET', '/api/integrations/woocommerce/remap/mappings'),
    ('GET', '/api/integrations/woocommerce/writeback/stock/jobs'),
    ('GET', '/api/integrations/woocommerce/writeback/stock/jobs/{job_id}'),
    ('GET', '/api/integrations/woocommerce/writeback/queue'),
    ('GET', '/api/integrations/woocommerce/writeback/status'),
    ('GET', '/api/integrations/woocommerce/writeback/logs'),
    ('GET', '/api/integrations/woocommerce/writeback/queue/{queue_id}'),
])

_declare(('inventoryCatalogWrite',), OutputProfile.INTEGRATION, [
    ('POST', '/api/integrations/woocommerce/products/preview'),
    ('POST', '/api/integrations/woocommerce/products/commit'),
    ('POST', '/api/integrations/woocommerce/remap/preview'),
    ('POST', '/api/integrations/woocommerce/remap/commit'),
    ('POST', '/api/integrations/woocommerce/remap/deactivate'),
])

_declare(('inventoryStockWrite',), OutputProfile.INTEGRATION, [
    ('POST', '/api/integrations/woocommerce/orders/preview'),
    ('POST', '/api/integrations/woocommerce/orders/commit'),
    ('POST', '/api/integrations/woocommerce/orders/quick-sync'),
    ('POST', '/api/integrations/woocommerce/orders/fetch-now'),
    ('POST', '/api/integrations/woocommerce/orders/history-import'),
])

_declare((), OutputProfile.WEBHOOK, [
    ('POST', '/api/integrations/woocommerce/webhooks/orders'),
], boundary='webhook')

_declare(('inventoryRead',), OutputProfile.IMPORT_HISTORY, [
    ('GET', '/api/import-jobs'),
    ('GET', '/api/import-jobs/{job_id}'),
    ('GET', '/api/import-jobs/{job_id}/changes'),
])

_declare(('inventoryRead', 'inventoryExport'), OutputProfile.FINANCIAL_ARTIFACT, [
    ('GET', '/api/import-jobs/{job_id}/source-file'),
    ('GET', '/api/import-jobs/{job_id}/failed-rows'),
    ('GET', '/api/receipts/{receipt_id}/pdf'),
    ('GET', '/api/receipts/{receipt_id}/export'),
], output_kind=OutputKind.FILE)

_declare(('inventoryCatalogWrite',), OutputProfile.IMPORT_HISTORY, [
    ('POST', '/api/import-jobs/{job_id}/rollback'),
])

_declare(('inventoryRead',), OutputProfile.LOCATIONS, [
    ('GET', '/api/locations'),
    ('GET', '/api/locations/{location_id}'),
])

_declare(('inventoryCatalogWrite',), OutputProfile.LOCATIONS, [
    ('POST', '/api/locations/import/preview'),
    ('POST', '/api/locations/import/commit'),
    ('POST', '/api/locations'),
    ('PATCH', '/api/locations/{location_id}'),
    ('DELETE', '/api/locations/{location_id}'),
])

_declare(('inventoryStockWrite',), OutputProfile.RECEIVING, [
    ('POST', '/api/receipts/direct/preview'),
    ('POST', '/api/receipts/direct/commit'),
    ('POST', '/api/receipts/bulk/preview'),
    ('POST', '/api/receipts/bulk/commit'),
    ('POST', '/api/receipts/invoice/preview'),
    ('POST', '/api/receipts/invoice/commit'),
    ('POST', '/api/receipts/invoice/{receipt_id}/reversal/preview'),
    ('POST', '/api/receipts/invoice/{receipt_id}/reversal/commit'),
])

_declare(('inventoryRead',), OutputProfile.RECEIVING, [
    ('GET', '/api/receipts'),
    ('GET', '/api/receipts/{receipt_id}'),
    ('GET', '/api/receipts/{receipt_id}/detail'),
])

_declare(('inventoryRead',), OutputProfile.ORDERS, [
    ('GET', '/api/orders/open'),
    ('GET', '/api/orders/allocate'),
    ('GET', '/api/orders/pick'),
    ('GET', '/api/orders/completed'),
    ('GET', '/api/orders/history'),
    ('GET', '/api/orders/tags'),
    ('GET', '/api/orders/{order_id}/notes'),
    ('GET', '/api/orders/{order_id}/workflow'),
    ('GET', '/api/orders/{order_id}'),
])

_declare(('inventoryStockWrite',), OutputProfile.ORDERS, [
    ('POST', '/api/orders/tags'),
    ('POST', '/api/orders/{order_id}/notes'),
    ('PUT', '/api/orders/{order_id}/tags'),
    ('POST', '/api/orders/bulk/complete'),
    ('POST', '/api/orders/completed/bulk/record-picked'),
    ('POST', '/api/orders/bulk/unpick'),
    ('POST', '/api/orders/{order_id}/auto-allocate/preview'),
    ('POST', '/api/orders/{order_id}/auto-allocate/commit'),
    ('POST', '/api/orders/{order_id}/complete/preview'),
    ('POST', '/api/orders/{order_id}/complete/commit'),
    ('POST', '/api/orders/woocommerce/{woo_order_id}/reconcile'),
    ('POST', '/api/orders/{order_id}/lines/{order_line_id}/substitute'),
    ('POST', '/api/orders/{order_id}/lines'),
    ('POST', '/api/orders/{order_id}/lines/{order_line_id}/remove'),
    ('POST', '/api/orders/{order_id}/prepare-picking'),
])

_declare(('inventoryAdmin', 'inventoryStockWrite'), OutputProfile.ORDERS, [
    ('POST', '/api/orders/woocommerce/{woo_order_id}/status'),
])

_declare(('inventoryAdmin', 'inventoryFinanceRead', 'inventoryExport'), OutputProfile.FINANCIAL_ARTIFACT, [
    ('POST', '/api/reports/runs/{run_id}/google-sheets'),
    ('POST', '/api/reports/runs/{run_id}/email'),
])

_declare(('inventoryStockWrite',), OutputProfile.DELIVERY, [
    ('POST', '/api/routes/open-orders/plan'),
    ('POST', '/api/routes/preview'),
    ('POST', '/api/routes/commit'),
    ('PATCH', '/api/routes/{route_id}'),
    ('POST', '/api/routes/{route_id}/stops/reorder'),
    ('PATCH', '/api/routes/{route_id}/stops/{stop_id}'),
    ('POST', '/api/routes/{route_id}/geocode/preview'),
    ('POST', '/api/routes/{route_id}/geocode/commit'),
    ('POST', '/api/routes/{route_id}/optimize/preview'),
    ('POST', '/api/routes/{route_id}/optimize/commit'),
    ('POST', '/api/routes/{route_id}/finalize'),
    ('POST', '/api/routes/{route_id}/cancel'),
])

_declare(('inventoryRead',), OutputProfile.DELIVERY, [
    ('GET', '/api/routes/candidates'),
    ('GET', '/api/routes'),
    ('GET', '/api/routes/{route_id}'),
    ('GET', '/api/routes/{route_id}/map'),
])

_declare(('inventoryRead',), OutputProfile.USER_STATE, [
    ('GET', '/api/ui/saved-views'),
    ('POST', '/api/ui/saved-views'),
    ('PATCH', '/api/ui/saved-views/{view_id}'),
    ('DELETE', '/api/ui/saved-views/{view_id}'),
])

# Starlette documentation routes really accept HEAD; FastAPI API GETs do not.
DOCUMENTATION_ROUTE_KEYS = frozenset(
    (method, path) for path in ("/openapi.json", "/docs", "/docs/oauth2-redirect", "/redoc")
    for method in ("GET", "HEAD")
)
_declare(("inventoryAdmin",), OutputProfile.ADMINISTRATION, sorted(DOCUMENTATION_ROUTE_KEYS))


def _require(capabilities, routes):
    # Extend the same exact policy rows, retaining every independent A capability.
    for key in routes:
        policy = ROUTE_POLICIES[key]
        ROUTE_POLICIES[key] = replace(policy, required_capabilities=tuple(dict.fromkeys((*policy.required_capabilities, *capabilities))))


_require(("inventoryFinanceRead",), [
    ('GET', '/api/reports/sharing/status'),
    ('GET', '/api/reports/google-sheets/configuration'),
    ('POST', '/api/reports/google-sheets/configuration'),
    ('POST', '/api/reports/google-sheets/oauth/start'),
    ('GET', '/api/reports/google-sheets/oauth/callback'),
    ('GET', '/api/items/{item_id}/activity'),
    ('GET', '/api/items/{item_id}/history'),
    ('GET', '/api/items/{item_id}/receipts'),
    ('GET', '/api/items/{item_id}/cycle-counts'),
    ('GET', '/api/items/{item_id}/adjustments'),
    ('GET', '/api/items/{item_id}/transfers'),
    ('GET', '/api/items/{item_id}/allocations'),
    ('GET', '/api/items/{item_id}/picks'),
    ('GET', '/api/items/{item_id}/fulfillments'),
    ('GET', '/api/items/{item_id}/orders'),
    ('GET', '/api/items/{item_id}/stock-movements'),
    ('GET', '/api/items/import/profiles'),
    ('POST', '/api/items/import/profiles'),
    ('PATCH', '/api/items/import/profiles/{profile_id}'),
    ('DELETE', '/api/items/import/profiles/{profile_id}'),
    ('GET', '/api/items/import/previews/{preview_id}'),
    ('GET', '/api/items/import/previews/{preview_id}/rows'),
    ('POST', '/api/items/import/previews'),
    ('PATCH', '/api/items/import/previews/{preview_id}/mapping'),
    ('PATCH', '/api/items/import/previews/{preview_id}/rows/{row_number}'),
    ('POST', '/api/items/import/previews/{preview_id}/revalidate'),
    ('POST', '/api/items/import/previews/{preview_id}/commit'),
    ('POST', '/api/items/import/previews/{preview_id}/cancel'),
    ('POST', '/api/items/enrichment/preview'),
    ('POST', '/api/items/enrichment/commit'),
    ('POST', '/api/items/import/preview'),
    ('POST', '/api/items/import/commit'),
    ('POST', '/api/import-jobs/{job_id}/rollback'),
    ('POST', '/api/receipts/invoice/{receipt_id}/reversal/preview'),
    ('POST', '/api/receipts/invoice/{receipt_id}/reversal/commit'),
])

_require(("inventoryFinanceRead", "inventoryExport"), [
    ('POST', '/api/reports/runs/{report_key}'),
    ('POST', '/api/reports/jobs/{report_key}'),
    ('POST', '/api/reports/jobs/latest/{report_key}'),
    ('GET', '/api/reports/jobs/{job_id}'),
    ('GET', '/api/reports/runs/{run_id}'),
    ('GET', '/api/import-jobs'),
    ('GET', '/api/import-jobs/{job_id}'),
    ('GET', '/api/import-jobs/{job_id}/changes'),
    ('GET', '/api/import-jobs/{job_id}/source-file'),
    ('GET', '/api/import-jobs/{job_id}/failed-rows'),
    ('GET', '/api/items/import/templates/{outcome}'),
    ('GET', '/api/items/export'),
    ('GET', '/api/items/enrichment/export'),
    ('GET', '/api/inventory/export/by-location'),
    ('GET', '/api/inventory/locations/export'),
    ('GET', '/api/cycle-counts/{cycle_count_id}/export'),
    ('GET', '/api/receipts/{receipt_id}/pdf'),
    ('GET', '/api/receipts/{receipt_id}/export'),
    ('GET', '/api/allocations/exceptions/export'),
    ('GET', '/api/allocations/{allocation_id}/export'),
    ('GET', '/api/picks/{pick_id}/export'),
    ('GET', '/api/fulfillments/{fulfillment_id}/export'),
    ('GET', '/api/orders/open/export'),
    ('GET', '/api/orders/completed/export'),
    ('GET', '/api/routes/{route_id}/export'),
])

_require(("inventoryFinanceRead", "inventoryExport"), [
    ('GET', '/api/integrations/woocommerce/status'),
    ('POST', '/api/integrations/woocommerce/orders/fetch-now'),
    ('POST', '/api/integrations/woocommerce/orders/history-import'),
    ('POST', '/api/integrations/woocommerce/writeback/stock/sync'),
    ('GET', '/api/integrations/woocommerce/orders/fetch-jobs'),
    ('GET', '/api/integrations/woocommerce/webhooks/events'),
    ('GET', '/api/integrations/woocommerce/sync-runs'),
    ('GET', '/api/integrations/woocommerce/sync-runs/{sync_run_id}'),
    ('GET', '/api/integrations/woocommerce/writeback/stock/jobs'),
    ('GET', '/api/integrations/woocommerce/writeback/stock/jobs/{job_id}'),
    ('POST', '/api/integrations/woocommerce/writeback/stock/jobs/{job_id}/resume'),
    ('POST', '/api/integrations/woocommerce/writeback/stock/jobs/{job_id}/cancel'),
    ('GET', '/api/integrations/woocommerce/writeback/queue'),
    ('GET', '/api/integrations/woocommerce/writeback/status'),
    ('GET', '/api/integrations/woocommerce/writeback/logs'),
    ('GET', '/api/integrations/woocommerce/writeback/queue/{queue_id}'),
    ('POST', '/api/integrations/woocommerce/writeback/queue'),
    ('POST', '/api/integrations/woocommerce/writeback/queue/{queue_id}/approve'),
    ('POST', '/api/integrations/woocommerce/writeback/queue/{queue_id}/send'),
    ('POST', '/api/integrations/woocommerce/writeback/queue/{queue_id}/revalidate'),
    ('POST', '/api/integrations/woocommerce/writeback/queue/{queue_id}/cancel'),
    ('POST', '/api/integrations/woocommerce/writeback/{queue_id}/approve'),
    ('POST', '/api/integrations/woocommerce/writeback/{queue_id}/send'),
    ('POST', '/api/integrations/woocommerce/writeback/{queue_id}/cancel'),
])

# Each subsequent slice must declare its operational trees before endpoint entry.
for key, tree in [(('GET', '/api/auth/me'), OWN_USER_TREE), (('GET', '/ready/details'), READINESS_TREE)]:
    ROUTE_POLICIES[key] = replace(ROUTE_POLICIES[key], restricted_tree=tree, error_tree=tree if key[1] == '/ready/details' else None)
for key in [('POST', '/api/auth/logout'), ('DELETE', '/api/items/import/profiles/{profile_id}')]:
    ROUTE_POLICIES[key] = replace(ROUTE_POLICIES[key], output_kind=OutputKind.EMPTY)
key = ('GET', '/api/reports/google-sheets/oauth/callback')
ROUTE_POLICIES[key] = replace(ROUTE_POLICIES[key], output_kind=OutputKind.REDIRECT)
for key, tree in CONTRACTS.items():
    ROUTE_POLICIES[key] = replace(ROUTE_POLICIES[key], restricted_tree=tree,
                                error_tree=BULK_ERROR if key == ('POST', '/api/items/bulk/commit') else ERROR)

for key, tree in RECEIVING_CONTRACTS.items():
    ROUTE_POLICIES[key] = replace(ROUTE_POLICIES[key], restricted_tree=tree, error_tree=ERROR_CONTRACTS[key])

for key, tree in ORDER_CONTRACTS.items():
    ROUTE_POLICIES[key] = replace(ROUTE_POLICIES[key], restricted_tree=tree, error_tree=ORDER_ERROR)

for key, tree in ALLOCATION_PICK_FULFILLMENT_CONTRACTS.items():
    ROUTE_POLICIES[key] = replace(ROUTE_POLICIES[key], restricted_tree=tree, error_tree=ALLOCATION_PICK_FULFILLMENT_ERROR)


for key, tree in DELIVERY_DASHBOARD_CONTRACTS.items():
    ROUTE_POLICIES[key] = replace(ROUTE_POLICIES[key], restricted_tree=tree, error_tree=DELIVERY_DASHBOARD_ERROR)

for contracts, error in ((REMAINING_CONTRACTS, REMAINING_ERROR),
                         (WOOCOMMERCE_OPERATIONAL_CONTRACTS, WOOCOMMERCE_OPERATIONAL_ERROR),
                         (USER_STATE_CONTRACTS, USER_STATE_ERROR)):
    for key, tree in contracts.items():
        ROUTE_POLICIES[key] = replace(ROUTE_POLICIES[key], restricted_tree=tree, error_tree=error)


def uncovered_routes(app) -> set[tuple[str, str]]:
    return {(method, context.path) for context in iter_route_contexts(app.routes)
            for method in (context.methods or ())} - ROUTE_POLICIES.keys()


def matched_route_policy(request: Request) -> RoutePolicy:
    # FastAPI retains original APIRoutes across includes. Match only contexts for
    # the route it selected, so another overlapping endpoint cannot grant access.
    selected = request.scope.get("route")
    contexts = [context for context in iter_route_contexts(request.app.routes)
                if context.original_route is selected
                and context.matches(request.scope)[0] == Match.FULL]
    if len(contexts) != 1:
        raise HTTPException(status_code=403, detail="Inventory route is not authorized.")
    policy = ROUTE_POLICIES.get((request.method, contexts[0].path))
    if policy is None:
        raise HTTPException(status_code=403, detail="Inventory route is not authorized.")
    request.state.inventory_route_policy = policy
    request.state.inventory_route_template = contexts[0].path
    return policy


def _authorize(request: Request, settings: Settings, policy: RoutePolicy) -> None:
    if not isinstance(policy.output_profile, OutputProfile) or not isinstance(policy.output_kind, OutputKind):
        raise HTTPException(status_code=403, detail="Inventory response contract is not authorized.")
    if policy.boundary == 'service':
        require_private_service(request)
        request.state.inventory_response_context = (policy, True)
        return
    if policy.boundary in {"public", "webhook", "os-account"}:
        request.state.inventory_response_context = (policy, True)
        return
    claims = gateway_identity(request, settings)
    finance = claims["inventoryCapabilities"]["inventoryFinanceRead"]
    request.state.inventory_response_context = (policy, finance)
    if not all(claims["inventoryCapabilities"][key] for key in policy.required_capabilities):
        raise HTTPException(status_code=403, detail="Your staff account does not have access to this operation.")
    if ((policy.restricted_tree is not None and not valid_tree(policy.restricted_tree))
            or (policy.error_tree is not None and not valid_tree(policy.error_tree))):
        raise HTTPException(status_code=403, detail="Inventory response contract is not authorized.")
    if not finance and (policy.output_kind == OutputKind.REDIRECT or policy.output_kind == OutputKind.JSON and policy.restricted_tree is None):
        raise HTTPException(status_code=403, detail="Inventory response contract is not authorized.")
    if (not finance and request.method == "GET" and request.state.inventory_route_template == "/api/items"
            and "unit_cost" in request.query_params.getlist("sort_by")):
        raise HTTPException(status_code=403, detail="Financial catalogue sorting requires finance access.")


def authorize_inventory_route(request: Request, settings: Settings = Depends(get_settings)) -> None:
    if getattr(request.state, 'private_service_context', None) is not None:
        _authorize(request, settings, matched_route_policy(request))
        return
    if getattr(request.app.state, "inventory_os_mode", False) and not settings.opentin_os_mode:
        raise HTTPException(status_code=403, detail="Inventory response boundary is not authorized.")
    if settings.opentin_os_mode:
        expected = getattr(request.app.state, "inventory_route_class", None)
        if expected is None or not isinstance(request.scope.get("route"), expected):
            raise HTTPException(status_code=403, detail="Inventory response boundary is not authorized.")
        _authorize(request, settings, matched_route_policy(request))


def bind_inventory_native_boundaries(app):
    keys = {key for key, policy in ROUTE_POLICIES.items() if policy.boundary in {"public", "webhook", "os-account", "service"}} | DOCUMENTATION_ROUTE_KEYS
    endpoints = {}
    for context in iter_route_contexts(app.routes):
        for method in context.methods or ():
            key = (method, context.path)
            if key in keys:
                if key in endpoints:
                    raise RuntimeError(f"Duplicate Inventory native boundary: {key}")
                endpoints[key] = context.endpoint
    if endpoints.keys() != keys:
        raise RuntimeError("Missing Inventory native boundary.")
    return MappingProxyType(endpoints)


def _has_enforcement_chain(request, context, method):
    key = (method, context.path)
    policy = ROUTE_POLICIES.get(key)
    if policy is None:
        return False
    if context.dependency_overrides_provider is not request.app:
        return False
    required = [authorize_inventory_route]
    if policy.boundary in {"browser", "webhook"}:
        required.append(require_authenticated_user)
    if policy.boundary == 'service':
        required.append(require_private_service)
    if any(guard in request.app.dependency_overrides for guard in required):
        return False
    # Canonical outer declarations are the registration contract; parameter and
    # nested injection do not qualify as registration guards.
    if not all(any(dependency.dependency is guard for dependency in context.dependencies) for guard in required):
        return False
    if policy.boundary in {"public", "webhook", "os-account", "service"} or key in DOCUMENTATION_ROUTE_KEYS:
        return getattr(request.app.state, "inventory_native_boundaries", {}).get(key) is context.endpoint
    return True


def protect_inventory_boundaries(request: Request, settings: Settings) -> None:
    """Cover non-APIRoute handlers and misses; APIRoutes authorize after selection."""
    partial_api = False
    denied = HTTPException(status_code=403, detail="Inventory route is not authorized.")
    for context in iter_route_contexts(request.app.routes):
        match, _ = context.matches(request.scope)
        if match == Match.FULL:
            key = (request.method, context.path)
            policy = ROUTE_POLICIES.get(key)
            if isinstance(context.original_route, APIRoute):
                expected = getattr(request.app.state, "inventory_route_class", None)
                if expected is None or not isinstance(context.original_route, expected):
                    raise denied
                if not _has_enforcement_chain(request, context, request.method):
                    raise denied
                return
            if partial_api and context.original_route is getattr(request.app.state, "inventory_method_miss_fallback", None):
                break
            if key not in DOCUMENTATION_ROUTE_KEYS or policy is None or getattr(request.app.state, "inventory_native_boundaries", {}).get(key) is not context.endpoint:
                raise denied
            _authorize(request, settings, policy)
            return
        if match == Match.PARTIAL and isinstance(context.original_route, APIRoute):
            partial_api = partial_api or any(_has_enforcement_chain(request, context, method) for method in context.methods or ())
    if partial_api:
        # Preserve FastAPI's actual 405 behavior for authenticated callers only.
        gateway_identity(request, settings)
        return
    raise denied
