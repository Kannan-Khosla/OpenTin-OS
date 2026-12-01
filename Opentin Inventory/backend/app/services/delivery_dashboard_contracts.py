"""Closed operational delivery/dashboard outputs; saved finance/diagnostics stay private."""
from app.models.inventory import MovementType
from app.services.catalogue_stock_contracts import PAGINATION
from app.services.order_contracts import ADDRESS
from app.services.allocation_pick_fulfillment_contracts import LOCAL_STATUSES
from app.services.response_contracts import AllowedFields, FixedStrings, ListOf, LiteralStrings, Nullable, OneOf, StringPattern

TEXT = Nullable(str)
ID = Nullable(int)
NUMBER = Nullable(float)

def literal(*values):
    return LiteralStrings(frozenset(values))

MESSAGE = OneOf((literal(
    'Route not found', 'Route stop not found', 'Stop IDs must not contain duplicates.',
    'Reorder request must include every stop on the route exactly once.',
    'Order was selected more than once.', 'Order was not found.',
    'Historical reporting snapshots are not eligible for routing.',
    'Order has no fulfilled lines.', 'Order is already assigned to a non-cancelled route.',
    'Order has no shipping summary or customer info.', 'Order is partially fulfilled.',
    'Route contains invalid orders.', 'At least one valid route stop is required.',
    'Only draft routes can be finalized.',
    *{f'Order status {status} is not eligible for routing.' for status in LOCAL_STATUSES},
), StringPattern(r'Order [0-9]+ is no longer available for routing\.')))
ERROR = AllowedFields({'detail': MESSAGE})
DIAGNOSTICS = {'warnings': ListOf(MESSAGE), 'errors': ListOf(MESSAGE)}
ORDER_IDENTITY = {'order_id': int, 'woo_order_id': ID, **{key: TEXT for key in (
    'woo_order_number', 'local_status', 'customer_name', 'customer_email', 'customer_phone')},
    'shipping_summary': Nullable(ADDRESS)}
QUANTITIES = {'fulfilled_line_count': int, 'total_quantity_fulfilled': float}
CANDIDATE = AllowedFields({**ORDER_IDENTITY, **QUANTITIES, 'date_created': TEXT, 'date_modified': TEXT,
    'already_routed': bool, 'route_warning': Nullable(literal('Order is partially fulfilled.'))})
CANDIDATES = AllowedFields({'total_candidates': int, 'candidates': ListOf(CANDIDATE),
    **{key: value for key, value in PAGINATION.items() if key != 'total'}})
ROUTE_FIELDS = {'id': int, 'route_number': str, 'status': str, 'route_date': TEXT,
    **{key: TEXT for key in ('route_name', 'driver_name', 'vehicle_name', 'created_by', 'finalized_at', 'cancelled_at')},
    'total_stops': int, 'created_at': str}
ROUTE = AllowedFields(ROUTE_FIELDS)
STOP = AllowedFields({**ORDER_IDENTITY, 'id': int, 'stop_sequence': int,
    **{key: TEXT for key in ('delivery_notes', 'internal_notes', 'stop_status', 'address_1', 'address_2',
        'city', 'state', 'country', 'zip', 'geocode_status', 'geocode_provider')},
    'latitude': NUMBER, 'longitude': NUMBER, 'created_at': str, 'updated_at': str})
DETAIL = AllowedFields({**ROUTE_FIELDS, 'notes': TEXT, 'stops': ListOf(STOP)})
ROUTES = AllowedFields({'routes': ListOf(ROUTE), **PAGINATION})
PREVIEW_STOP = AllowedFields({**ORDER_IDENTITY, **QUANTITIES, 'stop_sequence': int,
    'status': literal('valid', 'invalid'), **DIAGNOSTICS})
PREVIEW = AllowedFields({'total_orders': int, 'valid_orders': int, 'invalid_orders': int,
    'warning_count': int, **DIAGNOSTICS, 'preview_route': AllowedFields({'route_date': str,
        'route_name': TEXT, 'driver_name': TEXT, 'vehicle_name': TEXT, 'estimated_stop_count': int,
        'stops': ListOf(PREVIEW_STOP)})})
COMMIT_FIELDS = {'route_id': ID, 'route_number': TEXT, 'route_date': TEXT,
    'route_name': TEXT, 'total_stops': int, **DIAGNOSTICS}
# Only the actual caught-error variant can carry opaque database exception text.
COMMIT = OneOf((
    AllowedFields({**COMMIT_FIELDS, 'status': literal('draft','rejected','finalized','cancelled')}),
    AllowedFields({**COMMIT_FIELDS, 'status': literal('error'),
        'errors': OneOf((ListOf(MESSAGE), FixedStrings(('Inventory request could not be completed.',))))}),
))
MAP_STOP = AllowedFields({'stop_id': int, 'stop_sequence': int, 'label': str, 'address': str,
    'latitude': NUMBER, 'longitude': NUMBER, 'geocode_status': TEXT})
MAP = AllowedFields({'route': ROUTE, 'stops': ListOf(MAP_STOP), 'missing_coordinates_count': int,
    'provider_config_public': AllowedFields({'provider': str, 'configured': bool})})
PROVIDER = AllowedFields({'status': literal('disabled', 'preview'), 'provider': str,
    'message': literal('No geocoding provider configured. Manual coordinates can be entered.',
        'No optimization provider configured.',
        'Provider abstraction is configured; no external call was made by preview.',
        'Provider integration is not enabled for live calls in this MVP.'),
    'stops': ListOf(MAP_STOP), 'warnings': ListOf(MESSAGE)})
PLAN_STOP = AllowedFields({'stop_sequence': int, 'order_id': int, 'woo_order_id': ID,
    **{key: TEXT for key in ('woo_order_number','local_status','customer_name','customer_phone','postal_area')}, 'address': str})
LINK = AllowedFields({'part_number': int, 'label': OneOf((literal('Return to starting location'), StringPattern(r'Stops [0-9]+–[0-9]+'))),
    'url': StringPattern(r'https://www\.google\.com/maps/dir/\?api=1&origin=[A-Za-z0-9_.~%+\-]*&destination=[A-Za-z0-9_.~%+\-]*&travelmode=driving(?:&waypoints=[A-Za-z0-9_.~%+\-]*)?'), 'stop_sequence_from': ID, 'stop_sequence_to': ID, 'stop_count': int, 'returns_to_start': bool})
PLAN_WARNING = StringPattern(r'(?:[0-9]+ open order\(s\) were excluded because their delivery address is incomplete\.'
    r'|Only [0-9]+ driver route\(s\) were created because there are [0-9]+ routable open order\(s\)\.'
    r'|Driver [0-9]+ is split into [0-9]+ Google Maps parts so every link works reliably on iPhone and Android\.)')
PLAN = AllowedFields({'start_address': str, **{key: int for key in ('requested_driver_count','effective_driver_count',
    'total_open_orders','routable_order_count','excluded_order_count')}, 'return_to_start': bool,
    'assignment_method': literal('balanced_by_postal_area'), 'drivers': ListOf(AllowedFields({'driver_number': int,
        'driver_label': StringPattern(r'Driver [0-9]+'), 'stop_count': int, 'stops': ListOf(PLAN_STOP), 'google_maps_links': ListOf(LINK)})),
    'excluded_orders': ListOf(AllowedFields({'order_id': int, 'woo_order_number': TEXT, 'customer_name': TEXT,
        'reason': literal('A street address plus city or postal code is required.')})), 'warnings': ListOf(PLAN_WARNING)})

HEALTH = AllowedFields({key: int for key in ('total_items','active_items','low_stock_count','reorder_count',
    'under_par_count','negative_sellable_count','allocated_greater_than_stock_count','missing_sku_count',
    'missing_default_location_count','missing_unit_cost_count','missing_sales_price_count','woo_synced_items_count',
    'woo_unmatched_items_count','transfers_this_week','receiving_this_week','adjustment_count_this_week')})
ORDER_CARDS = AllowedFields({key: int for key in ('open_orders_count','orders_with_unmatched_lines_count',
    'allocated_orders_count','partially_allocated_orders_count','picked_orders_count','partially_picked_orders_count',
    'fulfilled_orders_count','partially_fulfilled_orders_count','completed_orders_count','orders_needing_attention_count')})
ROUTE_CARDS = AllowedFields({key: int for key in ('route_candidates_count','draft_routes_count','finalized_routes_count',
    'in_progress_routes_count','completed_routes_count','cancelled_routes_count')})
# Code-discriminated variants keep public descriptions/names without trusting sync diagnostics.
SAMPLE = {'id': int, 'label': str}
WARNING_SPECS = (
    ('items_missing_sku','error','Items missing SKU','Items without SKUs cannot be matched reliably.','#/items'),
    ('items_negative_sellable','error','Items with negative sellable','Sellable below zero usually means allocation exceeds stock.','#/items'),
    ('items_allocated_gt_stock','error','Items allocated greater than stock','Allocated quantity should not exceed local stock.','#/items'),
    ('items_under_par','warning','Items under par','Items at or below par level may need review.','#/items'),
    ('items_missing_default_location','warning','Items missing default location','Missing locations slow receiving, counts, and picking.','#/items'),
    ('items_missing_unit_cost','warning','Items missing unit cost','Missing costs reduce report accuracy.','#/items'),
    ('items_missing_sales_price','info','Items missing sales price','Missing sales prices reduce margin reporting.','#/items'),
    ('orders_unmatched_lines','error','Orders with unmatched lines','Unmatched lines cannot be allocated or picked cleanly.','#/orders'),
    ('orders_impossible_quantities','error','Orders with impossible quantities','Picked, allocated, or fulfilled quantities exceed expected limits.','#/orders'),
    ('woo_sync_errors','warning','Recent Woo sync errors','Recent read-only sync runs produced row-level errors.','#/settings'),
    ('import_failed_rows','warning','Import jobs with failed rows','Some CSV imports have rows that need correction.','#/items'),
)
WARNING = OneOf(tuple(AllowedFields({'code': literal(code), 'severity': literal(severity),
    'title': literal(title), 'description': literal(description), 'link_target': literal(link), 'count': int,
    'sample_records': ListOf(AllowedFields(SAMPLE if code=='woo_sync_errors' else {**SAMPLE,
        'detail': StringPattern(r'[0-9]+ failed row\(s\)') if code=='import_failed_rows' else TEXT}))})
    for code,severity,title,description,link in WARNING_SPECS))
ACTIVITY_BASE = {'subtitle': TEXT, 'created_at': TEXT, 'entity_id': int}
ACTIVITY = OneOf(tuple(AllowedFields({**ACTIVITY_BASE, 'id': StringPattern(prefix+r'-[0-9]+'),
    'type': literal(kind), 'entity_type': literal(kind), 'severity': literal(severity),
    'title': literal(*('Stock movement: '+value.value for value in MovementType)) if prefix=='stock'
        else StringPattern(title+r'[\s\S]+')})
    for prefix,kind,severity,title in [('stock','stock_movement','info',''), ('receipt','receipt','success','Receipt '),
        ('cycle','cycle_count','info','Cycle count '), ('allocation','allocation','success','Allocation '),
        ('pick','pick','success','Pick '), ('fulfillment','fulfillment','success','Fulfillment '), ('route','route','info','Route ')]))
DASHBOARD = AllowedFields({'generated_at': str, 'inventory_health': HEALTH, 'order_operations': ORDER_CARDS,
    'routes': ROUTE_CARDS, 'warnings': ListOf(WARNING), 'activity': ListOf(ACTIVITY)})
CONTRACTS = {
    **{('GET','/api/dashboard'+suffix): DASHBOARD for suffix in ('','/summary')},
    ('GET','/api/dashboard/activity'): ListOf(ACTIVITY), ('GET','/api/dashboard/warnings'): ListOf(WARNING),
    ('GET','/api/routes'): ROUTES, ('GET','/api/routes/candidates'): CANDIDATES,
    ('GET','/api/routes/{route_id}'): DETAIL, ('GET','/api/routes/{route_id}/map'): MAP,
    ('POST','/api/routes/open-orders/plan'): PLAN, ('POST','/api/routes/preview'): PREVIEW,
    ('POST','/api/routes/commit'): COMMIT, ('PATCH','/api/routes/{route_id}'): DETAIL,
    ('POST','/api/routes/{route_id}/stops/reorder'): DETAIL, ('PATCH','/api/routes/{route_id}/stops/{stop_id}'): DETAIL,
    **{('POST','/api/routes/{route_id}/'+action): PROVIDER for action in ('geocode/preview','geocode/commit','optimize/preview','optimize/commit')},
    **{('POST','/api/routes/{route_id}/'+action): COMMIT for action in ('finalize','cancel')},
}
