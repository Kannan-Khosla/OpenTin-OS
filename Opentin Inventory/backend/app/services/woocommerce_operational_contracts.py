"""Exact public Woo operational DTOs, including caught provider-error variants."""
import re

from app.services.catalogue_stock_contracts import PAGINATION, VARIATION_ATTRIBUTE
from app.services.response_contracts import AllowedFields, ListOf, LiteralStrings, Nullable, OneOf, ProjectedValue, StringPattern

TEXT = Nullable(str)
ID = Nullable(int)
NUMBER = Nullable(float)
SAFE_ERROR = 'Inventory request could not be completed.'


def literal(*values):
    return LiteralStrings(frozenset(values))


REMAP_ERRORS = (
    'Woo record is already mapped to a different local item.',
    'Selected local item already has a different Woo identity.',
    'Selected local item already has a different active mapping.',
    'Woo identity fields are already assigned to another local item.',
    'Inactive local items cannot be remapped automatically.',
    'Variable parent containers cannot be mapped as stock-tracked simple items.',
    'A variation requires a valid parent Woo Product ID.',
    'Duplicate local SKU requires manual cleanup before remapping.',
)
SAFE_MESSAGE = 'This only changes local mapping metadata. It will not change WooCommerce or inventory quantities.'
PUBLIC_MESSAGES = frozenset({SAFE_ERROR, SAFE_MESSAGE,
    'WooCommerce credentials are not configured.',
    'Duplicate WooCommerce SKU; this product was not changed.',
    'Variable parent container is informational and will not become a stock item.',
    'Variable parent appears independently stock-managed; manual review is required.',
    'Variation is not currently purchasable.',
    'Missing SKU: no existing Woo identity was found, so no item was created.',
    'Woo variation ID is already attached to a different parent product.',
    'WooCommerce product and variation IDs are mapped to multiple local items.',
    'Duplicate active Woo mapping records exist for this target.',
    'Woo identity fields and explicit mapping record point to different local items.',
    'The matching local item is already mapped to a different WooCommerce product or variation.',
    'Duplicate local SKU; no item was changed.', 'Duplicate local SKU; stock writeback was blocked.',
    'WooCommerce store host does not match configured allowed host. Retry with allow_host_change=true to replace the allowed host.',
    'One or more order lines match conflicting local items.',
    'Order line could not be matched to a local inventory item.',
    'WooCommerce IDs, SKU, or Barcode match different local items.',
    *{f'Duplicate {label} matches multiple local items; allocation was blocked.' for label in ('WooCommerce identity','SKU','Barcode')},
    'Remote SKU belongs to a different local item; confirm the selected exception carefully.', *REMAP_ERRORS,
    'Live Woo stock check failed.', 'Live Woo order check failed.',
    'Proposed WooCommerce order status is not in the local status allowlist.',
    'Local order is not linked to a WooCommerce order.', 'Local item not found', 'Local order not found', 'Mapping not found',
    'WooCommerce access mode must be read_only or read_write.',
    'WooCommerce access changed to Read only.', 'WooCommerce access changed to Read & write.',
    'WooCommerce credentials were verified and saved securely in Opentin. Initial open-order sync was queued.',
    'Enter a full WooCommerce store URL, such as https://opentin.ca.',
    'The store URL cannot contain credentials, a query, or a fragment.', 'WooCommerce connections must use HTTPS.',
    'Enter both the WooCommerce consumer key and consumer secret.', 'WooCommerce keys must begin with ck_ and secrets with cs_.',
    'Enter a fresh consumer key and secret when changing the WooCommerce store host.',
    'WooCommerce store host cannot be changed while local orders exist. Use an isolated database for a different store so order history is never mixed.',
    'The backend integration configuration encryption key must be at least 32 bytes.',
    'Stored WooCommerce credentials cannot be decrypted with the configured backend encryption key.',
    'woo_variation_mapping_incomplete: variation requires parent Product ID and Variation ID.',
    'woo_mapping_missing: item has no Woo Product ID.',
    'woo_mapping_conflict: variable parent containers cannot receive stock writeback.',
    'woo_mapping_missing: item mapping is inactive.',
    'woo_mapping_conflict: item has ambiguous active mappings.',
    'woo_mapping_conflict: Woo target is assigned to another or multiple active local items.',
    'woo_mapping_conflict: Woo identity fields are duplicated locally.',
    'woo_mapping_conflict: local absolute stock quantity is unavailable.',
})
# Only finite status labels and numeric quantities may be interpolated into public diagnostics.
STATUS = r'(?:pending|processing|on-hold|completed|cancelled|refunded|failed|publish|draft|private|trash|unknown)'
QTY = r'[0-9]+(?:\.[0-9]+)?'
PUBLIC_PATTERN = (
    rf'(?:WooCommerce status is {STATUS}; local item will be inactive when created\.'
    rf'|WooCommerce status {STATUS} was not requested for this sync\.'
    rf'|WooCommerce status {STATUS} will be stored as a read-only local snapshot, not an open operational order\.'
    rf'|WooCommerce changed line [0-9]+ quantity from {QTY} to {QTY} after a local product substitution; the substitution was preserved but picking is blocked pending review\.'
    r'|WooCommerce changed line [0-9]+ product or variation after a local product substitution; the effective replacement was preserved but picking is blocked pending review\.'
    rf'|WooCommerce changed line [0-9]+ to another inventory item after {QTY} units were picked, fulfilled, or stock-reduced; the original item history was preserved and requires review\.'
    r'|WooCommerce changed line [0-9]+ to another inventory item, but its old allocation could not be fully released; the original item mapping was preserved for review\.'
    rf'|WooCommerce quantity decreased to {QTY} after {QTY} was already picked, fulfilled, or stock-reduced; history was preserved and requires review\.'
    rf'|WooCommerce quantity decreased to {QTY}, but {QTY} units remain allocated because the allocation could not be fully released\.'
    rf'|WooCommerce removed this line after {QTY} units were already picked, fulfilled, or stock-reduced; history was preserved and requires review\.'
    r')'
)
PUBLIC_MESSAGE = OneOf((LiteralStrings(PUBLIC_MESSAGES), StringPattern(PUBLIC_PATTERN)))


def public_message(value):
    if value in PUBLIC_MESSAGES or re.fullmatch(PUBLIC_PATTERN, value):
        return value
    if value and all(part + '.' in REMAP_ERRORS for part in value.rstrip('.').split('. ')):
        return value
    if value.startswith('Live Woo stock check failed: '):
        return 'Live Woo stock check failed.'
    if value.startswith('Live Woo order check failed: '):
        return 'Live Woo order check failed.'
    if value.startswith('duplicate_sku_conflict: multiple local items use SKU ') and value.endswith('; writeback was blocked.'):
        return 'Duplicate local SKU; stock writeback was blocked.'
    if value.startswith("WooCommerce store host '") and value.endswith("'. Retry with allow_host_change=true to replace the allowed host."):
        return 'WooCommerce store host does not match configured allowed host. Retry with allow_host_change=true to replace the allowed host.'
    if value.startswith('Duplicate local SKU: ') and value.endswith('. No item was changed.'):
        return 'Duplicate local SKU; no item was changed.'
    return SAFE_ERROR


# Remap may concatenate several finite errors into the existing 409 detail.
JOINED_REMAP = StringPattern(r'(?:' + '|'.join(re.escape(value) for value in REMAP_ERRORS) + r')(?: (?:' + '|'.join(re.escape(value) for value in REMAP_ERRORS) + r'))*')
MESSAGE = ProjectedValue(str, OneOf((PUBLIC_MESSAGE, JOINED_REMAP)), public_message)
DIAGNOSTICS = {'warnings': ListOf(MESSAGE), 'errors': ListOf(MESSAGE)}
ERROR = AllowedFields({'detail': MESSAGE})
ACCESS = AllowedFields({'access_mode': literal('read_only','read_write'), 'changed_by': str, 'changed_at': str, 'message': MESSAGE})
CONFIGURATION = AllowedFields({'connected': bool, 'base_url': str, 'base_url_host': str,
    'consumer_key_present': bool, 'consumer_secret_present': bool, 'message': MESSAGE})

PRODUCT_MAPPING = AllowedFields({'item_id': int, 'woo_product_id': ID, 'woo_variation_id': ID, 'explicit_mapping_ids': ListOf(int)})
PRODUCT_PROPOSED = AllowedFields({'sku': str, 'description': str, 'mapping_type': str})
PRODUCT_ROW = AllowedFields({'remote_type': str, **{key: TEXT for key in ('product_name','parent_product_name','sku','barcode','description','category','brand','stock_status')},
    **{key: ID for key in ('woo_product_id','woo_variation_id','local_item_id')},
    'variation_attributes': ListOf(VARIATION_ATTRIBUTE), 'price': NUMBER, 'regular_price': NUMBER, 'stock_quantity_snapshot': NUMBER,
    'current_mapping': Nullable(PRODUCT_MAPPING), 'proposed_item': Nullable(PRODUCT_PROPOSED),
    'action': str, 'status': str, **DIAGNOSTICS})
PRODUCT_COUNTS = {key: int for key in ('total_remote_records','matched_count','skipped_count','conflict_count','error_count','unchanged_count','unmatched_local_count')}
PRODUCT_PAGING = {'page': ID, 'next_page': ID, 'has_more': bool, 'unmatched_local_skus': ListOf(str)}
PRODUCT_PREVIEW = AllowedFields({'configured': bool, **PRODUCT_COUNTS, 'create_count': int, 'update_count': int,
    **PRODUCT_PAGING, **DIAGNOSTICS, 'preview_rows': ListOf(PRODUCT_ROW),
    **{key: int for key in ('simple_products_examined','variable_parents_examined','purchasable_variations_examined','new_simple_count','new_variation_count',
        'skipped_parent_count','missing_sku_count','duplicate_sku_conflict_count','duplicate_mapping_conflict_count','unmapped_count','invalid_count')}})
PRODUCT_COMMIT = AllowedFields({'sync_run_id': ID, 'status': str, **PRODUCT_COUNTS,
    'created_count': int, 'updated_count': int, **PRODUCT_PAGING, **DIAGNOSTICS})
ORDER_LINE = AllowedFields({**{key: ID for key in ('woo_line_item_id','woo_product_id','woo_variation_id','item_id')},
    **{key: TEXT for key in ('sku','barcode','name')}, 'quantity_ordered': float, 'matched_status': str,
    'availability_status': str, 'sellable_snapshot': float, 'shortage_quantity': float, **DIAGNOSTICS})
ORDER = AllowedFields({'woo_order_id': int, 'local_order_id': ID,
    **{key: TEXT for key in ('woo_order_number','woo_status','customer_name','customer_email','currency','date_created','date_modified')},
    'action': str, 'local_status': str, 'matched_status': str, 'availability_status': str, 'line_count': int,
    **DIAGNOSTICS, 'lines': ListOf(ORDER_LINE)})
ORDER_COUNTS = {key: int for key in ('total_remote_records','matched_count','skipped_count','conflict_count','error_count','available_count','partial_count',
    'unavailable_count','unknown_count','auto_allocated_count','allocation_exception_count','unmatched_line_count','conflict_line_count','pick_ready_count')}
ORDER_PREVIEW = AllowedFields({'configured': bool, **ORDER_COUNTS, 'create_count': int, 'update_count': int,
    **DIAGNOSTICS, 'preview_orders': ListOf(ORDER)})
ORDER_COMMIT = AllowedFields({'sync_run_id': ID, 'status': str, **ORDER_COUNTS, 'created_count': int, 'updated_count': int, **DIAGNOSTICS})

REMAP_ITEM = AllowedFields({'item_id': int, **{key: TEXT for key in ('sku','barcode','description','brand','category')},
    'woo_product_id': ID, 'woo_variation_id': ID})
REMOTE_FIELDS = {'woo_product_id': int, 'woo_variation_id': ID, **{key: TEXT for key in ('woo_sku','woo_name','parent_product_name','mapping_status')},
    'variation_attributes': ListOf(VARIATION_ATTRIBUTE), 'woo_stock_snapshot': NUMBER, 'reason': str}
REMOTE_RAW = AllowedFields(REMOTE_FIELDS)


def public_remote(value):
    # The sync-error producer has no mapping_status; product-backed manual review has one.
    if value['reason'] == 'manual_review' and value['mapping_status'] is None:
        value['woo_name'] = None
    return value


REMOTE = ProjectedValue(REMOTE_RAW, REMOTE_RAW, public_remote)
MAPPING_FIELDS = {'id': int, 'item_id': int, 'woo_product_id': int, 'woo_variation_id': ID,
    'woo_sku': TEXT, 'woo_name': TEXT, 'mapping_source': str, 'confidence': NUMBER,
    'active': bool, 'note': TEXT, 'created_at': str, 'updated_at': str}
MAPPING_RAW = AllowedFields(MAPPING_FIELDS)


def public_mapping(value):
    # Remap copies remote error prose into this name and stores no source discriminator.
    if value['mapping_source'] == 'remap':
        value['woo_name'] = None
    return value


MAPPING = ProjectedValue(MAPPING_RAW, MAPPING_RAW, public_mapping)
CANDIDATES = AllowedFields({'candidates': ListOf(AllowedFields({'remote': REMOTE, 'current_mapping': Nullable(MAPPING),
    'suggested_items': ListOf(REMAP_ITEM)})), **PAGINATION})
MAPPINGS = AllowedFields({'mappings': ListOf(MAPPING), **PAGINATION})
REMAP_PREVIEW = AllowedFields({'remote': REMOTE, 'item': REMAP_ITEM, 'current_mapping': Nullable(MAPPING),
    'proposed_mapping': AllowedFields({'item_id': int, 'woo_product_id': int, 'woo_variation_id': ID, 'mapping_source': literal('remap')}),
    **DIAGNOSTICS, 'safe_message': literal(SAFE_MESSAGE)})
ALLOCATION_FIELDS = {'status': str, **{key: int for key in ('attempted_orders','allocated_orders','partially_allocated_orders','exception_orders')},
    'total_quantity_allocated': float, 'allocation_ids': ListOf(int), 'errors': ListOf(MESSAGE)}
REMAP_COMMIT = AllowedFields({'status': str, 'mapping': MAPPING, 'warnings': ListOf(MESSAGE), 'safe_message': literal(SAFE_MESSAGE),
    'reprocessed_order_lines': int, 'allocation_summary': AllowedFields(ALLOCATION_FIELDS, frozenset(ALLOCATION_FIELDS))})
WRITEBACK_FIELDS = {'operation_type': str, 'entity_type': str, 'entity_id': int,
    **{key: ID for key in ('woo_entity_id','woo_product_id','woo_variation_id','woo_order_id')},
    'environment': str, 'dry_run': bool, 'warnings': ListOf(MESSAGE)}
STOCK_PAYLOAD = AllowedFields({'method': literal('PATCH'), 'path': str,
    'body': AllowedFields({'manage_stock': bool, 'stock_quantity': float, 'stock_status': str})})
STOCK_PREVIEW = AllowedFields({'item_id': int, 'sku': TEXT, 'description': TEXT, 'woo_product_id': ID, 'woo_variation_id': ID,
    **{key: NUMBER for key in ('current_local_stock','current_local_allocated','current_local_sellable','woo_stock_snapshot','live_woo_stock','proposed_woo_stock')},
    **{key: TEXT for key in ('woo_stock_status','live_woo_stock_status','proposed_stock_status')}, 'method': literal('PATCH'), 'path': str})
ORDER_PAYLOAD = AllowedFields({'method': literal('PUT'), 'path': str, 'body': AllowedFields({'status': str})})
ORDER_STATUS_PREVIEW = AllowedFields({'order_id': int, 'woo_order_id': ID,
    **{key: TEXT for key in ('woo_order_number','customer_name','current_local_status','current_woo_status','live_woo_status')},
    'proposed_status': str, 'method': literal('PUT'), 'path': str})
STOCK_WRITEBACK = AllowedFields({**WRITEBACK_FIELDS, 'payload_json': STOCK_PAYLOAD, 'preview_json': STOCK_PREVIEW})
ORDER_WRITEBACK = AllowedFields({**WRITEBACK_FIELDS, 'payload_json': ORDER_PAYLOAD, 'preview_json': ORDER_STATUS_PREVIEW})
CONTRACTS = {
    ('POST','/api/integrations/woocommerce/access-mode'): ACCESS,
    ('POST','/api/integrations/woocommerce/configuration'): CONFIGURATION,
    ('POST','/api/integrations/woocommerce/products/preview'): PRODUCT_PREVIEW,
    ('POST','/api/integrations/woocommerce/products/commit'): PRODUCT_COMMIT,
    ('POST','/api/integrations/woocommerce/orders/preview'): ORDER_PREVIEW,
    ('POST','/api/integrations/woocommerce/orders/commit'): ORDER_COMMIT,
    ('POST','/api/integrations/woocommerce/orders/quick-sync'): ORDER_COMMIT,
    ('GET','/api/integrations/woocommerce/remap/candidates'): CANDIDATES,
    ('GET','/api/integrations/woocommerce/remap/mappings'): MAPPINGS,
    ('POST','/api/integrations/woocommerce/remap/preview'): REMAP_PREVIEW,
    ('POST','/api/integrations/woocommerce/remap/commit'): REMAP_COMMIT,
    ('POST','/api/integrations/woocommerce/remap/deactivate'): MAPPING,
    ('POST','/api/integrations/woocommerce/writeback/stock/preview'): STOCK_WRITEBACK,
    ('POST','/api/integrations/woocommerce/writeback/order-status/preview'): ORDER_WRITEBACK,
}
