"""Closed quantity workflow trees; saved money and caught diagnostics stay private."""
import re

from app.services.catalogue_stock_contracts import PAGINATION
from app.services.order_contracts import ALLOCATION_HISTORY, PICK_HISTORY, FULFILLMENT_HISTORY
from app.services.response_contracts import AllowedFields, FixedStrings, ListOf, LiteralStrings, Nullable, OneOf, StringPattern


TEXT = Nullable(str)
ID = Nullable(int)
# Local workflow writers plus the standard Woo statuses retained by reconciliation.
# Unknown provider-selected statuses do not become trusted generated explanations.
LOCAL_STATUSES = (
    'open', 'allocated', 'partially_allocated', 'partially_picked', 'picked',
    'completed', 'closed', 'fulfilled', 'partially_fulfilled', 'archived',
    'cancelled', 'canceled', 'failed', 'refunded', 'pending', 'on-hold',
    'processing', 'synced', 'cancellation_pending', 'unknown',
)
MATCH_STATUSES = ('matched', 'unmatched', 'conflict', 'removed', 'unknown')
MESSAGES = LiteralStrings(frozenset({
    'A nonblank idempotency key is required for stock-changing requests.',
    'Idempotency key must be 120 characters or fewer.',
    'Idempotency key was already used with a different request.',
    'Idempotency key was already used with a different scan request.',
    'An operation with this idempotency key is still in progress.',
    'Allocation not found', 'Pick not found', 'Fulfillment not found', 'Order not found',
    'Only one allocation item-group selector may be provided',
    'No order lines are eligible for allocation.',
    'No order lines are eligible for picking.',
    'No order lines are eligible for fulfillment.',
    'Order line has no matched local item.',
    'Order line is not attached to a database session.',
    'Non-inventory items are not allocated.',
    'Order line is already fully allocated.',
    'Matched item has no sellable inventory.',
    'Requested allocation quantity must be greater than zero.',
    'Requested allocation quantity exceeds remaining order quantity.',
    'Requested allocation quantity exceeds current item sellable quantity.',
    'Allocation quantity must be greater than zero.',
    'Auto-allocation location changed before commit.',
    'Order line has no allocated quantity to pick.',
    'Order line picked quantity exceeds allocated quantity.',
    'Order line is already fully picked.',
    'Order line has no remaining allocated location stock.',
    'Requested pick quantity exceeds remaining allocated location stock.',
    'Requested pick quantity must be greater than zero.',
    'Requested pick quantity exceeds allocated quantity.',
    'Requested pick quantity exceeds remaining quantity to pick.',
    'Order line does not have enough remaining allocated location stock.',
    'Order line inventory mapping changed while the pick was starting; refresh and retry.',
    'Pick quantity must be greater than zero.',
    'Pick location does not belong to the item.',
    'Pick quantity exceeds location In Stock.',
    'Pick quantity exceeds location Allocated.',
    'Scan value is required.', 'Quantity must be greater than zero.',
    'Scanned SKU/barcode is not in this order.',
    'Scan matches multiple order lines; choose the item line manually.',
    'Matched order line is not linked to a local item.',
    'This item is already fully picked.',
    'Scanned quantity exceeds remaining quantity to pick.',
    'Scanned quantity exceeds remaining allocated location stock.',
    'Line has no allocated quantity.',
    'Fulfillment no longer reduces stock. Pick the order first or use direct completion without stock reduction.',
    'Order line has no picked quantity to fulfill.',
    'Order line fulfilled quantity exceeds picked quantity.',
    'Order line is already fully fulfilled.',
    'Requested fulfillment quantity must be greater than zero.',
    'Requested fulfillment quantity exceeds remaining quantity to fulfill.',
    'Stock already reduced during picking; fulfillment will not reduce stock again.',
    'Stock already reduced during picking.',
    'Inventory location is inactive and cannot be changed.',
    'Inventory location no longer exists.',
    'Inventory location mapping is ambiguous.',
    'Physical inventory location is inactive and cannot be changed.',
    *{f'{scope} {quantity} cannot be negative.' for scope in ('Location', 'Item') for quantity in ('In Stock', 'Allocated', 'Sellable')},
    *{f'{scope} Allocated cannot exceed In Stock.' for scope in ('Location', 'Item')},
    *{f'Order status {status} is not eligible{suffix}.' for status in LOCAL_STATUSES
      for suffix in ('', ' for allocation', ' for picking', ' for fulfillment')},
    *{f'{prefix} {status}.' for status in MATCH_STATUSES
      for prefix in ('Order line matched status is', 'Line match status is')},
}))
# Numeric slots are local order-line IDs; the text slot is a public SKU (String(120)).
LINE_PATTERN = (
    r'Order line [0-9]+ (?:cannot be fully (?:allocated|picked|fulfilled)'
    r'|changed before (?:allocation|auto-allocation|pick|fulfillment) commit'
    r'|is no longer valid for (?:allocation|picking|fulfillment)'
    r'|is no longer fully allocatable|has no matched item)\.'
)
LOCATION_PATTERN = r'Item [\s\S]{1,120} does not have enough sellable stock in one location\.'
MESSAGE_PATTERN = '(?:' + LINE_PATTERN + '|' + LOCATION_PATTERN + ')'
MESSAGE = OneOf((MESSAGES, StringPattern(MESSAGE_PATTERN)))
# FIFO catches errors per order and prefixes its public order number or local ID.
FIFO_MESSAGE = OneOf((MESSAGE, StringPattern(r'Order [\s\S]{1,120}: (?:'
    + '|'.join(re.escape(value) for value in sorted(MESSAGES.values)) + '|' + MESSAGE_PATTERN + ')')))
NEUTRAL = FixedStrings(('Some orders could not be processed. Retry or request review.',))
MESSAGES_LIST = OneOf((ListOf(MESSAGE), NEUTRAL))
ERROR = AllowedFields({'detail': MESSAGE})
DIAGNOSTICS = {'warnings': MESSAGES_LIST, 'errors': MESSAGES_LIST}
IDENTITY = {'order_id': int, 'order_line_id': int, 'item_id': ID,
    'inventory_item_location_id': ID, 'sku': TEXT, 'barcode': TEXT, 'description': TEXT}
LOCATION = {'warehouse': TEXT, 'inventory_location': TEXT}

ALLOCATION_PREVIEW_LINE = AllowedFields({**IDENTITY,
    **{key: float for key in ('quantity_ordered', 'quantity_previously_allocated', 'remaining_to_allocate',
        'in_stock', 'allocated', 'sellable', 'recommended_allocate_quantity', 'shortage_quantity')},
    'allocation_status': str, **DIAGNOSTICS,
})
PICK_PREVIEW_LINE = AllowedFields({**IDENTITY, **LOCATION,
    **{key: float for key in ('quantity_ordered', 'quantity_allocated', 'quantity_previously_picked',
        'remaining_to_pick', 'recommended_pick_quantity', 'quantity_picked_after')},
    'pick_status': str, **DIAGNOSTICS,
})
FULFILLMENT_PREVIEW_LINE = AllowedFields({**IDENTITY, **LOCATION,
    **{key: float for key in ('quantity_ordered', 'quantity_allocated', 'quantity_picked',
        'quantity_previously_fulfilled', 'remaining_to_fulfill', 'recommended_fulfill_quantity',
        'in_stock', 'allocated', 'sellable')}, 'fulfillment_status': str, **DIAGNOSTICS,
})
PREVIEW_ORDER = {'order_id': int, 'woo_order_id': ID, 'woo_order_number': TEXT,
    'local_status': TEXT, 'line_count': int, 'partial_lines': int, 'skipped_lines': int,
    'conflict_lines': int, 'recommended_status': str, **DIAGNOSTICS}
PREVIEW = {'total_orders': int, 'total_lines': int, 'partial_lines': int,
    'skipped_lines': int, 'conflict_lines': int, **DIAGNOSTICS}
ALLOCATION_PREVIEW_ORDER = AllowedFields({**PREVIEW_ORDER, 'allocatable_lines': int, 'lines': ListOf(ALLOCATION_PREVIEW_LINE)})
PICK_PREVIEW_ORDER = AllowedFields({**PREVIEW_ORDER, 'pickable_lines': int, 'lines': ListOf(PICK_PREVIEW_LINE)})
FULFILLMENT_PREVIEW_ORDER = AllowedFields({**PREVIEW_ORDER, 'fulfillable_lines': int, 'lines': ListOf(FULFILLMENT_PREVIEW_LINE)})
ALLOCATION_PREVIEW = AllowedFields({**PREVIEW, 'allocatable_lines': int,
    'total_quantity_to_allocate': float, 'total_shortage_quantity': float, 'preview_orders': ListOf(ALLOCATION_PREVIEW_ORDER)})
PICK_PREVIEW = AllowedFields({**PREVIEW, 'pickable_lines': int,
    'total_quantity_to_pick': float, 'preview_orders': ListOf(PICK_PREVIEW_ORDER)})
FULFILLMENT_PREVIEW = AllowedFields({**PREVIEW, 'fulfillable_lines': int,
    'total_quantity_to_fulfill': float, 'preview_orders': ListOf(FULFILLMENT_PREVIEW_ORDER)})
COMMIT = {'status': str, 'total_orders': int, 'total_lines': int, 'partial_lines': int,
    'skipped_lines': int, 'created_audit_events': int, **DIAGNOSTICS}
ALLOCATION_COMMIT = AllowedFields({**COMMIT, 'allocation_id': ID, 'allocation_number': TEXT,
    'allocated_lines': int, 'total_quantity_allocated': float, 'total_shortage_quantity': float})
PICK_COMMIT = AllowedFields({**COMMIT, 'pick_id': ID, 'pick_number': TEXT,
    'picked_lines': int, 'total_quantity_picked': float, 'created_stock_movements': int})
FULFILLMENT_COMMIT = AllowedFields({**COMMIT, 'fulfillment_id': ID, 'fulfillment_number': TEXT,
    'fulfilled_lines': int, 'total_quantity_fulfilled': float, 'created_stock_movements': int})

LINE_READ = {**IDENTITY, 'item_id': int, **LOCATION, 'id': int, 'status': str,
    'notes': TEXT, 'created_at': str, 'updated_at': str}
ALLOCATION_LINE = AllowedFields({**LINE_READ,
    **{key: float for key in ('quantity_ordered', 'quantity_previously_allocated', 'quantity_to_allocate',
        'quantity_allocated_after', 'in_stock_before', 'allocated_before', 'sellable_before',
        'allocated_after', 'sellable_after', 'shortage_quantity')},
    'auto_allocated': bool, 'allocation_source': TEXT,
})
PICK_LINE = AllowedFields({**LINE_READ,
    **{key: float for key in ('quantity_ordered', 'quantity_allocated', 'quantity_previously_picked',
        'quantity_to_pick', 'quantity_picked_after', 'remaining_to_pick', 'quantity_stock_reduced')},
    'stock_movement_id': ID, 'stock_reduced_at': TEXT, 'idempotency_key': TEXT,
})
FULFILLMENT_LINE = AllowedFields({**LINE_READ,
    **{key: float for key in ('quantity_ordered', 'quantity_allocated', 'quantity_picked',
        'quantity_previously_fulfilled', 'quantity_to_fulfill', 'quantity_fulfilled_after',
        'remaining_to_fulfill', 'in_stock_before', 'allocated_before', 'sellable_before',
        'in_stock_after', 'allocated_after', 'sellable_after')},
})
ALLOCATION_DETAIL = AllowedFields({**ALLOCATION_HISTORY.fields, 'notes': TEXT,
    'lines': ListOf(ALLOCATION_LINE), 'audit_event_ids': ListOf(int)})
PICK_DETAIL = AllowedFields({**PICK_HISTORY.fields, 'notes': TEXT,
    'lines': ListOf(PICK_LINE), 'audit_event_ids': ListOf(int)})
FULFILLMENT_DETAIL = AllowedFields({**FULFILLMENT_HISTORY.fields, 'notes': TEXT,
    'lines': ListOf(FULFILLMENT_LINE), 'stock_movement_ids': ListOf(int), 'audit_event_ids': ListOf(int)})

EXCEPTION_REASON = LiteralStrings(frozenset({
    'conflicting_item_match', 'removed_order_line', 'unmatched_item', 'fully_allocated',
    'out_of_stock', 'insufficient_stock', 'available_to_allocate',
    # Removed Woo lines can retain this locally written blocking reconciliation code.
    'woo_quantity_below_allocated',
}))
EXCEPTION_QUANTITIES = {key: float for key in ('quantity_ordered', 'quantity_allocated',
    'quantity_unallocated', 'quantity_picked', 'quantity_available')}
EXCEPTION_IDENTITY = {'item_id': ID, 'sku': TEXT, 'barcode': TEXT, 'description': TEXT,
    **LOCATION, **EXCEPTION_QUANTITIES, 'exception_reason': EXCEPTION_REASON}
EXCEPTION_LINE = AllowedFields({**EXCEPTION_IDENTITY, 'order_id': int, 'order_line_id': int,
    'woo_order_id': ID, 'woo_order_number': TEXT, 'ordered_at': TEXT,
    'customer_name': TEXT, 'allocation_status': str})
EXCEPTION_GROUP = AllowedFields({**EXCEPTION_IDENTITY, 'key': str, 'unmatched_line_id': ID,
    'representative_order_line_id': int, 'affected_order_count': int})
EXCEPTIONS = AllowedFields({
    'lines': ListOf(EXCEPTION_LINE), 'item_groups': ListOf(EXCEPTION_GROUP),
    **{key: int for key in ('total_orders', 'total_lines', 'total_item_groups', 'lines_with_available_stock',
        'lines_out_of_stock', 'page', 'page_size', 'total_pages', 'returned_count', 'returned_item_groups')},
    'total_quantity_unallocated': float, 'warehouses': ListOf(str),
    'view': LiteralStrings(frozenset({'orders', 'items'})), 'has_previous': bool, 'has_next': bool,
})
FIFO = AllowedFields({'status': str,
    **{key: int for key in ('attempted_orders', 'allocated_orders', 'partially_allocated_orders', 'exception_orders')},
    'total_quantity_allocated': float, 'allocation_ids': ListOf(int),
    'errors': OneOf((ListOf(FIFO_MESSAGE), NEUTRAL)),
})
SCANNER_LINE = AllowedFields({key: value for key, value in {
    **IDENTITY, **LOCATION, 'ordered_quantity': float, 'allocated_quantity': float,
    'picked_quantity': float, 'remaining_to_pick': float, 'status': str, 'warnings': MESSAGES_LIST,
}.items() if key != 'order_id'})
SCANNER = AllowedFields({'order_id': int, 'woo_order_id': ID, 'woo_order_number': TEXT,
    'customer_name': TEXT, 'customer_email': TEXT, 'local_status': TEXT,
    'line_count': int, 'complete_lines': int, 'total_allocated_quantity': float,
    'total_picked_quantity': float, 'lines': ListOf(SCANNER_LINE)})
SCAN = AllowedFields({'status': str, 'matched_line': Nullable(SCANNER_LINE),
    'proposed_picked_quantity': Nullable(float), **DIAGNOSTICS, 'commit': Nullable(PICK_COMMIT)})

CONTRACTS = {
    ('GET', '/api/allocations'): AllowedFields({'allocations': ListOf(ALLOCATION_HISTORY), **PAGINATION}),
    ('GET', '/api/allocations/exceptions'): EXCEPTIONS,
    ('GET', '/api/allocations/{allocation_id}'): ALLOCATION_DETAIL,
    ('POST', '/api/allocations/auto/commit'): FIFO,
    ('POST', '/api/allocations/commit'): ALLOCATION_COMMIT,
    ('POST', '/api/allocations/preview'): ALLOCATION_PREVIEW,
    ('GET', '/api/picks'): AllowedFields({'picks': ListOf(PICK_HISTORY), **PAGINATION}),
    ('GET', '/api/picks/orders/{order_id}/scanner'): SCANNER,
    ('GET', '/api/picks/{pick_id}'): PICK_DETAIL,
    ('POST', '/api/picks/commit'): PICK_COMMIT,
    ('POST', '/api/picks/orders/{order_id}/scan/commit'): SCAN,
    ('POST', '/api/picks/orders/{order_id}/scan/preview'): SCAN,
    ('POST', '/api/picks/preview'): PICK_PREVIEW,
    ('GET', '/api/fulfillments'): AllowedFields({'fulfillments': ListOf(FULFILLMENT_HISTORY), **PAGINATION}),
    ('GET', '/api/fulfillments/{fulfillment_id}'): FULFILLMENT_DETAIL,
    ('POST', '/api/fulfillments/commit'): FULFILLMENT_COMMIT,
    ('POST', '/api/fulfillments/preview'): FULFILLMENT_PREVIEW,
}
