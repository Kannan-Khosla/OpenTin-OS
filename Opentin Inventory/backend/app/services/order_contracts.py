"""Exact order response trees; historical money and opaque diagnostics stay private."""
import re

from app.services.catalogue_stock_contracts import PAGINATION, SAFE_DETAIL
from app.services.response_contracts import AllowedFields, ListOf, LiteralStrings, Nullable, OneOf, StringPattern, FixedStrings


TEXT = Nullable(str)
ID = Nullable(int)
ADDRESS = AllowedFields({key: TEXT for key in (
    'first_name', 'last_name', 'company', 'address_1', 'address_2', 'city',
    'state', 'postcode', 'country', 'email', 'phone',
)}, optional=frozenset({
    'first_name', 'last_name', 'company', 'address_1', 'address_2', 'city',
    'state', 'postcode', 'country', 'email', 'phone',
}))
NOTE = AllowedFields({
    'id': int, 'order_id': int, 'note': str, 'note_type': str, 'created_by': str,
    'created_at': str, 'updated_at': str,
})
TAG = AllowedFields({
    'id': int, 'name': str, 'color': str, 'created_by': str, 'created_at': str, 'updated_at': str,
})
TAGS = {'tags': ListOf(TAG), 'highlight_tag_id': ID, 'highlight_color': TEXT}
ORDER = AllowedFields({
    'id': int, 'woo_order_id': ID,
    **{key: TEXT for key in (
        'woo_order_number', 'woo_status', 'local_status', 'allocation_status', 'pick_status',
        'completion_status', 'auto_allocation_status', 'completed_at', 'closed_at', 'picked_at',
        'allocation_exception_reason', 'currency', 'customer_name', 'customer_email', 'customer_phone',
        'shipping_city', 'shipping_state', 'shipping_zip', 'shipping_via', 'company',
        'date_created', 'date_modified', 'availability_status', 'matched_status', 'last_synced_at',
    )},
    'order_source': str, 'ship_from': str, 'skus': ListOf(str), 'item_names': ListOf(str),
    **{key: float for key in ('total_quantity_ordered', 'total_quantity_allocated', 'total_quantity_picked', 'total_quantity_fulfilled')},
    **{key: bool for key in (
        'completed_without_picking', 'can_pick', 'can_complete', 'shows_in_open_orders',
        'shows_in_allocate', 'shows_in_pick_orders', 'shows_in_completed_orders',
    )},
    'line_count': int, **TAGS, 'note_count': int, 'latest_note': Nullable(NOTE),
})
LINE = AllowedFields({
    'id': int,
    **{key: ID for key in ('woo_line_item_id', 'woo_product_id', 'woo_variation_id', 'item_id', 'substituted_from_item_id')},
    **{key: TEXT for key in (
        'substituted_from_sku', 'substituted_from_name', 'substitution_reason', 'substituted_by',
        'substituted_at', 'sku', 'barcode', 'name', 'effective_sku', 'effective_barcode', 'effective_name',
        'stock_reduced_at', 'allocation_status', 'pick_status', 'allocation_exception_reason',
        'picking_status', 'fulfillment_status', 'matched_status', 'availability_status', 'sync_status',
    )},
    **{key: float for key in (
        'quantity_ordered', 'quantity_allocated', 'quantity_picked', 'quantity_fulfilled',
        'quantity_stock_reduced', 'remaining_to_allocate', 'remaining_to_pick', 'remaining_to_fulfill',
        'local_sellable', 'sellable_snapshot', 'shortage_quantity',
    )},
})
# These notes have only local operational producers (completion/reconciliation,
# substitution/recovery and caller-supplied reasons); OrderNote is also local.
DETAIL = AllowedFields({
    **ORDER.fields, 'customer_id': ID, 'billing_summary': Nullable(ADDRESS),
    'shipping_summary': Nullable(ADDRESS), 'payment_method': TEXT, 'payment_method_title': TEXT,
    'customer_note': TEXT, 'workflow_notes': TEXT, 'internal_notes': ListOf(NOTE), 'lines': ListOf(LINE),
})
# Finite prose from order actions and their delegated workflow/pick validators.
# Dynamic numeric slots below are order/line identifiers or stock units only.
MAPPING_ERRORS = frozenset({
    'woo_variation_mapping_incomplete: variation requires parent Product ID and Variation ID.',
    'woo_mapping_missing: item has no Woo Product ID.',
    'woo_mapping_conflict: variable parent containers cannot receive stock writeback.',
    'woo_mapping_missing: item mapping is inactive.',
    'woo_mapping_conflict: item has ambiguous active mappings.',
    'woo_mapping_conflict: Woo target is assigned to another or multiple active local items.',
    'woo_mapping_conflict: Woo identity fields are duplicated locally.',
    'woo_mapping_conflict: local absolute stock quantity is unavailable.',
})
MESSAGES = LiteralStrings(MAPPING_ERRORS | frozenset({
    'A different cancellation action is already pending for this order.',
    'A nonblank idempotency key is required for stock-changing requests.',
    'A nonblank idempotency key is required.',
    'A nonblank reason is required.',
    'A picked, fulfilled, or stock-reduced line cannot be removed.',
    'A picked, fulfilled, or stock-reduced line cannot be substituted.',
    'A reason is required when completing without picking.',
    'A recovery order must be fully picked before it can be completed.',
    'Added products must be inventory-tracked items.',
    'Allocated quantity exceeds the latest WooCommerce order quantity; allocation requires review.',
    'An operation with this idempotency key is still in progress.',
    'An order tag with this name already exists.',
    'Auto-allocation failed.',
    'Auto-allocation location changed before commit.',
    'Body and Idempotency-Key header values must match.',
    'Cancellation is blocked because local completion was already applied.',
    'Cancellation is blocked because the order has picked, fulfilled, or stock-reduced quantities.',
    'Completed order is prepared for picking. WooCommerce status was not changed.',
    'Completion without picking is blocked because the order now has picked, fulfilled, or stock-reduced quantities.',
    'Current inventory item was not found.',
    'Every inventory line must be fully allocated before stock can be recorded.',
    'Every inventory line must be matched to an active OpenTin item.',
    'Idempotency key must be 120 characters or fewer.',
    'Idempotency key was already used for a different order status action.',
    'Idempotency key was already used with a different request.',
    'Idempotency key was already used with a different scan request.',
    'Invalid completion mode.',
    'Inventory item was not found or is inactive.',
    'Live WooCommerce batch validation is unavailable. No local stock was changed; retry the batch.',
    'Local completion was already applied.',
    'Local order was not found.',
    'Matched item does not have enough sellable stock.',
    'Matched item has no sellable location stock.',
    'No picked inventory items were available for stock sync.',
    'Only a completed order with no picking history can be recorded as picked.',
    'Only a live processing WooCommerce order can be opened for operations.',
    'Only a live processing order can be substituted.',
    'Only a locally completed order can be recorded as picked.',
    'Only an order completed without picking can be prepared for recovery picking.',
    'Order cannot be fully auto-allocated.',
    'Order completed locally. Stock was already reduced during picking.',
    'Order completed without picking. Stock was not reduced.',
    'Order completion is blocked because cancellation is already pending.',
    'Order completion is blocked because picked, fulfilled, or stock-reduced quantities are only partial.',
    'Order is not linked to WooCommerce.',
    'Order line changed during substitution; refresh it and try again.',
    'Order line does not have enough remaining allocated location stock.',
    'Order line has no remaining allocated location stock.',
    'Order line inventory mapping changed while the pick was starting; refresh and retry.',
    'Order line is not attached to a database session.',
    'Order line is not linked to an inventory item and cannot be substituted.',
    'Order line is not matched to a local inventory item.',
    'Order line matches conflicting local items.',
    'Order line was already removed from the OpenTin order.',
    'Order line was not found.',
    'Order line was restored to its original product and reallocated where stock was available.',
    'Order line was substituted locally and reallocated where stock was available. WooCommerce line items were not changed.',
    'Order not found',
    'Order not found.',
    'Order was not found after picking.',
    'Order was not found.',
    'Picked completion requires at least one inventory line.',
    'Picked completion requires every inventory line to be fully picked.',
    'Product was added to the OpenTin order and allocated where stock was available. The WooCommerce order was not changed.',
    'Product was removed from the OpenTin order and its unpicked allocation was released. The WooCommerce order was not changed.',
    'Products can only be added to a live processing order.',
    'Products can only be removed from a live processing order.',
    'Recovery picking completion was already applied.',
    'Recovery picking is blocked because this order already has processed quantities.',
    'Recovery picking is blocked because this order has prior pick history.',
    'Recovery picking is no longer active for this order.',
    'Recovery picking requires the WooCommerce order to remain completed.',
    'Recovery picking requires the live WooCommerce order to still be completed.',
    'Replacement inventory item was not found or is inactive.',
    'Replacement item is already the effective item on this order line.',
    'Replacement must be an inventory-tracked item.',
    'Requested pick quantity exceeds remaining allocated location stock.',
    'Stock already reduced during picking; completion will only close the local order.',
    'Stock was recorded through a real OpenTin pick. The WooCommerce order remained completed.',
    'The durable WooCommerce stock-sync worker is disabled.',
    'The live WooCommerce order must still be completed.',
    'The local WooCommerce status must be completed.',
    'The order already has allocated, picked, fulfilled, or stock-reduced quantities.',
    'The order has no actionable inventory lines to pick.',
    'The order has prior fulfillment history and cannot be recorded again.',
    'The order has prior pick history and cannot be recorded again.',
    'The order line allocation could not be fully released; refresh it and try again.',
    'This order has not been fully picked. Completing it now will not reduce unpicked stock.',
    'This order has not been picked; picked completion is not allowed.',
    'This order is fully picked; completion without picking is not allowed.',
    'WooCommerce order could not be reconciled into the local operational store.',
    'WooCommerce reconciliation requires staff review.',
    'WooCommerce returned an invalid order response.',
    'WooCommerce returned an order without a status.',
    'WooCommerce returned an unexpected order identifier.',
    'WooCommerce stock writeback is not enabled.',
    'WooCommerce stock writeback is still in dry-run mode.',
    'conflict',
    'no_location_stock',
    'not_active_processing',
    'shortage',
    'unmatched',
    'woo_quantity_below_allocated',
}))

UNIT = r'[0-9]+(?:\.[0-9]+)?'
# Ordered slots from allocation_exception_reason; conflict codes are exclusive.
ALLOCATION_REASON_PATTERN = (
    r'(?:unmatched_line(?:, (?:woo_quantity_below_allocated|conflict_line))?(?:, shortage)?(?:, no_location_stock)?'
    r'|(?:woo_quantity_below_allocated|conflict_line)(?:, shortage)?(?:, no_location_stock)?'
    r'|shortage(?:, no_location_stock)?|no_location_stock|allocation_exception)'
)
# SKU is public free text (String(120)); missing/empty SKU uses the numeric ID.
MAPPING_PATTERN = r'Item [\s\S]{1,120} cannot sync stock to WooCommerce: (?:' + '|'.join(re.escape(value) for value in sorted(MAPPING_ERRORS)) + ')'
UNPICK_VALIDATION_PATTERN = (
    r'Order [^\r\n]+ (?:is not an active processing order and cannot be unpicked|is completed and cannot be unpicked|has fulfilled quantities and cannot be unpicked|has no reversible picked quantity)\.'
    r'|Pick line [0-9]+ (?:is missing its original item or location and cannot be reversed|exceeds the order line\x27s current picked quantity)\.'
)
# Commit each native item once; an opaque suffix must not repartition the list.
UNPICK_PATTERN = r'(?>(?:' + UNPICK_VALIDATION_PATTERN + r'|Order [0-9]+ was not found\.))'
CANCELLATION_PATTERN = (
    r'(?:OpenTin could not restore picked stock before closing this WooCommerce order\. |Cancellation could not restore picked stock\. )'
    + UNPICK_PATTERN + r'(?: ' + UNPICK_PATTERN + r')*'
)
# Preserve prior declared words and the current non-sent queue phase vocabulary.
PENDING_WRITEBACK_STATE = r'(?:queued|blocked|failed|dry_run|pending_approval|skipped|disabled|pending|approved|sending|cancelled)'
OPERATIONAL_PATTERN = (
    r'(?:Order tag [0-9]+ was not found\.'
    r'|Order line [0-9]+ (?:changed before auto-allocation commit|is no longer fully allocatable|changed before pick commit|is no longer valid for picking|has no matched item)\.'
    r'|Restored ' + UNIT + r' unit\(s\) to stock and allocation\.'
    r'|WooCommerce order is already (?:completed|cancelled)\.'
    r'|Order changed to (?:completed|cancelled) in WooCommerce\.(?: Restored ' + UNIT + r' picked unit\(s\) to OpenTin stock\.)?'
    r'|WooCommerce already marked this order (?:cancelled|refunded|failed)\. OpenTin removed it from Open Orders'
    r'(?:, restored ' + UNIT + r' picked unit\(s\))?(?:, and released ' + UNIT + r' allocated unit\(s\))?\.(?: Fulfilled stock history was preserved\.)?'
    r'|Local workflow was saved, but WooCommerce status is still processing\. Writeback status: ' + PENDING_WRITEBACK_STATE + r'\.'
    r'|Cancellation is pending in OpenTin because WooCommerce writeback status is ' + PENDING_WRITEBACK_STATE + r'\. Remaining allocation stays reserved until WooCommerce confirms cancellation\.'
    r'|WooCommerce order [0-9]+ is already (?:completed|cancelled); this action has no matching idempotent writeback record\.'
    r'|WooCommerce order [0-9]+ is (?:completed|cancelled|refunded|failed|pending|on-hold|unknown), not processing\. Only a live processing order can be changed here\.'
    r'|Local order was already completed using (?:completed|completed_without_picking); it cannot be replayed as (?:complete_picked|complete_without_picking)\.'
    r'|WooCommerce did not return order [0-9]+ during live validation\.'
    r'|' + ALLOCATION_REASON_PATTERN + r'|' + MAPPING_PATTERN + r'|' + CANCELLATION_PATTERN + r')'
)
OPERATIONAL_MESSAGE = OneOf((MESSAGES, StringPattern(OPERATIONAL_PATTERN)))
# Bulk actions may catch arbitrary provider/DB exceptions. Keep finite operational
# errors, replacing an opaque diagnostic list independently of its contents.
BULK_ERROR_TEXT = OneOf((OPERATIONAL_MESSAGE, StringPattern(
    r'(?:Order [0-9]+: )?(?:Order not found\.|Order [0-9]+ was not found\.)'
    r'|' + UNPICK_VALIDATION_PATTERN
)))
# Prefixes are generated locally with a numeric order ID; the suffix still must
# match the exact reviewed operational vocabulary.
BULK_PREFIXED_ERROR = StringPattern(r'Order [0-9]+: (?:' + '|'.join(re.escape(text) for text in sorted(MESSAGES.values)) + '|' + OPERATIONAL_PATTERN + ')')
ERRORS = OneOf((ListOf(OneOf((BULK_ERROR_TEXT, BULK_PREFIXED_ERROR))), FixedStrings(('Some orders could not be processed. Retry or request review.',))))
ERROR = AllowedFields({'detail': OneOf((SAFE_DETAIL, OPERATIONAL_MESSAGE))})

ORDER_LIST = AllowedFields({'orders': ListOf(ORDER), **PAGINATION,
    **{key: int for key in ('available_count', 'partial_count', 'unavailable_count', 'unknown_count')},
})
COMPLETED_ORDER = AllowedFields({
    'id': int, 'woo_order_id': ID,
    **{key: TEXT for key in ('woo_order_number', 'woo_status', 'local_status', 'customer_name', 'customer_email',
        'date_created', 'date_modified', 'completion_status', 'pick_status', 'completed_at', 'closed_at')},
    'line_count': int, 'fulfilled_line_count': int,
    **{key: float for key in ('total_quantity_ordered', 'total_quantity_allocated', 'total_quantity_picked',
        'total_quantity_fulfilled', 'total_quantity_stock_reduced', 'total_remaining_to_fulfill')},
    'completed_without_picking': bool, **TAGS, 'note_count': int, 'latest_note': Nullable(NOTE),
})
FLAGS = AllowedFields({key: bool for key in ('shows_in_open_orders', 'shows_in_allocate', 'shows_in_pick_orders',
    'shows_in_completed_orders', 'can_pick', 'can_complete', 'completed_without_picking')})
PLAN = AllowedFields({'order_line_id': int, 'item_id': int, 'inventory_item_location_id': int,
    'quantity': float, 'warehouse': TEXT, 'inventory_location': TEXT, 'sellable_before': float})
REASON_FIELDS = {'order_line_id': int, 'sku': TEXT, 'barcode': TEXT, 'reason': str}
# message can originate in line.sync_error, an opaque saved diagnostic. Reason
# codes/identity remain useful without copying that prose into the evaluation.
REASON = AllowedFields(REASON_FIELDS)
SHORTAGE = AllowedFields({**REASON_FIELDS, 'shortage_quantity': float, 'available_quantity': float})
EVALUATION = AllowedFields({
    'order_id': int, 'can_fully_allocate': bool, 'can_partially_allocate': bool,
    'unmatched_lines': ListOf(REASON), 'conflict_lines': ListOf(REASON),
    'shortage_lines': ListOf(SHORTAGE), 'unavailable_lines': ListOf(REASON),
    'allocation_plan': ListOf(PLAN), 'warnings': FixedStrings(()),
})
PREVIEW_BASE = {'order_id': int, 'status': str, 'message': Nullable(OPERATIONAL_MESSAGE),
    'warnings': ListOf(OPERATIONAL_MESSAGE), 'errors': ERRORS}
ALLOCATION_PREVIEW = AllowedFields({**PREVIEW_BASE, 'workflow': Nullable(EVALUATION)})
COMPLETION_PREVIEW = AllowedFields({**PREVIEW_BASE, 'workflow': AllowedFields({'order': DETAIL, 'flags': FLAGS})})
ACTION_BASE = {'status': str, 'order_id': int, 'message': OPERATIONAL_MESSAGE}
SYNC = {'woo_sync_status': TEXT, 'woo_writeback_queue_id': ID}
COMPLETION = AllowedFields({**ACTION_BASE, 'released_quantity': float, 'queue_woo_status_update': bool, **SYNC})
EDIT_BASE = {**ACTION_BASE, 'order_line_id': int, 'released_quantity': float,
    'allocation_status': TEXT, 'pick_status': TEXT, 'woo_stock_sync_status': TEXT}
LINE_EDIT = AllowedFields({**EDIT_BASE, 'inventory_item_id': ID})
SUBSTITUTION = AllowedFields({**EDIT_BASE, 'substituted_from_item_id': int, 'replacement_inventory_item_id': int})
RECOVERY = AllowedFields({**ACTION_BASE, 'allocation_status': TEXT, 'pick_status': TEXT})
WOO_STATUS = AllowedFields({'status': str, 'target_status': str, 'woo_order_id': int, 'local_order_id': int,
    'local_status': TEXT, 'released_quantity': float, 'message': OPERATIONAL_MESSAGE, **SYNC})
BULK = AllowedFields({
    'status': str, 'requested_count': int, 'succeeded_count': int, 'failed_count': int,
    'total_quantity_restored': float, 'created_stock_movements': int, 'created_audit_events': int,
    'results': ListOf(AllowedFields({'order_id': int, 'status': str, 'message': OPERATIONAL_MESSAGE, **SYNC})),
    'errors': ERRORS,
})
RECORDED_FIELDS = {'order_id': int, 'pick_id': ID, 'pick_number': TEXT, 'total_quantity_picked': float,
    'created_stock_movements': int, 'created_audit_events': int, 'woo_stock_sync_status': TEXT,
    'woo_stock_sync_job_id': ID, 'replayed': bool}
RECORDED_RESULT = OneOf((
    AllowedFields({**RECORDED_FIELDS, 'status': LiteralStrings(frozenset({'completed', 'pending_stock_sync'})), 'message': OPERATIONAL_MESSAGE}),
    # Rejections may contain arbitrary caught exception text. The finite error
    # list above preserves reviewed operational explanations without this copy.
    AllowedFields({**RECORDED_FIELDS, 'status': LiteralStrings(frozenset({'rejected'}))}),
))
RECORDED = AllowedFields({'status': str, 'requested_count': int, 'succeeded_count': int, 'failed_count': int,
    'total_quantity_picked': float, 'created_stock_movements': int, 'created_audit_events': int,
    'results': ListOf(RECORDED_RESULT), 'errors': ERRORS})

# Order history uses the summary DTOs, not generic financial item-activity prose.
HISTORY_BASE = {'id': int, 'status': str, 'order_id': ID, 'woo_order_id': ID, 'woo_order_number': TEXT,
    'total_lines': int, 'created_by': TEXT, 'created_at': str, 'posted_at': TEXT}
ALLOCATION_HISTORY = AllowedFields({**HISTORY_BASE, 'allocation_number': str, 'allocation_type': str,
    'total_quantity_allocated': float, 'auto_allocated': bool, 'allocation_source': TEXT})
PICK_HISTORY = AllowedFields({**HISTORY_BASE, 'pick_number': str, 'pick_type': str, 'total_quantity_picked': float})
FULFILLMENT_HISTORY = AllowedFields({**HISTORY_BASE, 'fulfillment_number': str, 'fulfillment_type': str, 'total_quantity_fulfilled': float})
HISTORY = AllowedFields({
    'allocations': ListOf(ALLOCATION_HISTORY), 'picks': ListOf(PICK_HISTORY), 'fulfillments': ListOf(FULFILLMENT_HISTORY),
    **PAGINATION, 'pagination': AllowedFields({key: AllowedFields(PAGINATION) for key in ('allocations', 'picks', 'fulfillments')}),
})

CONTRACTS = {
    **{('GET', '/api/orders/' + queue): ORDER_LIST for queue in ('open', 'allocate', 'pick')},
    ('GET', '/api/orders/completed'): AllowedFields({'orders': ListOf(COMPLETED_ORDER), **PAGINATION}),
    ('GET', '/api/orders/history'): HISTORY,
    ('GET', '/api/orders/tags'): AllowedFields({'tags': ListOf(TAG), 'total': int}),
    ('POST', '/api/orders/tags'): TAG,
    ('PUT', '/api/orders/{order_id}/tags'): AllowedFields(TAGS),
    ('GET', '/api/orders/{order_id}/notes'): AllowedFields({'notes': ListOf(NOTE), 'total': int}),
    ('POST', '/api/orders/{order_id}/notes'): NOTE,
    ('GET', '/api/orders/{order_id}'): DETAIL,
    ('GET', '/api/orders/{order_id}/workflow'): AllowedFields({'order': DETAIL, 'workflow': FLAGS, 'allocation_evaluation': EVALUATION}),
    ('POST', '/api/orders/{order_id}/auto-allocate/preview'): ALLOCATION_PREVIEW,
    ('POST', '/api/orders/{order_id}/auto-allocate/commit'): ALLOCATION_PREVIEW,
    ('POST', '/api/orders/{order_id}/complete/preview'): COMPLETION_PREVIEW,
    ('POST', '/api/orders/{order_id}/complete/commit'): COMPLETION,
    ('POST', '/api/orders/{order_id}/lines'): LINE_EDIT,
    ('POST', '/api/orders/{order_id}/lines/{order_line_id}/remove'): LINE_EDIT,
    ('POST', '/api/orders/{order_id}/lines/{order_line_id}/substitute'): SUBSTITUTION,
    ('POST', '/api/orders/{order_id}/prepare-picking'): RECOVERY,
    ('POST', '/api/orders/woocommerce/{woo_order_id}/status'): WOO_STATUS,
    ('POST', '/api/orders/woocommerce/{woo_order_id}/reconcile'): AllowedFields({'status': LiteralStrings(frozenset({'reconciled'})),
        'woo_order_id': int, 'local_order_id': int, 'order': DETAIL}),
    ('POST', '/api/orders/bulk/complete'): BULK,
    ('POST', '/api/orders/bulk/unpick'): BULK,
    ('POST', '/api/orders/completed/bulk/record-picked'): RECORDED,
}
