"""Closed public preferences for the real Items screen; stored global views remain untouched."""
from app.services.catalogue_stock_contracts import DELETED
from app.services.response_contracts import AllowedFields, ListOf, LiteralStrings, Nullable, OneOf, ProjectedValue, project_tree

PUBLIC_COLUMNS = frozenset({
    'SKU / Barcode', 'Product Title', 'Client', 'SKU', 'Description', 'Category', 'Unit of Measurement',
    'Warehouse', 'Inventory Location', 'Default Location', 'In Stock', 'Allocated', 'Sellable', 'Under Par',
    'On Order', 'Barcode', 'Manufacturer', 'Manufacturer Website', 'Recommended Retail Price', 'Sales Price',
    'Weight', 'Default Econ Order', 'Default Lead Time Days', 'Par Level', 'Assembly', 'Serializable',
    'Track Lot', 'Perishable', 'Re-Order', 'Storage Length', 'Storage Width', 'Storage Height', 'Storage Volume',
    'Brand', 'Tags',
})
PUBLIC_SORT_KEYS = frozenset({'sku', 'barcode', 'description', 'brand', 'category', 'in_stock',
    'allocated', 'sellable', 'sales_price', 'updated_at'})
FILTER_VOCABULARY = {
    'status': frozenset({'', 'active', 'inactive', 'all'}),
    'stockStatus': frozenset({'', 'in_stock', 'out_of_stock', 'under_par', 'negative_sellable'}),
    'dataQuality': frozenset({'', 'missing_title', 'missing_barcode', 'missing_brand', 'missing_category',
        'missing_image', 'duplicate_sku', 'duplicate_barcode', 'unmapped', 'receiving', 'missing_location'}),
    'sortBy': PUBLIC_SORT_KEYS | {''}, 'sortDir': frozenset({'', 'asc', 'desc'}),
}
FILTER_INPUT_FIELDS = {**{key: Nullable(str) for key in ('search', 'category', 'brand', *FILTER_VOCABULARY)},
    'includeNonInventory': Nullable(bool), 'editable': Nullable(bool), 'page': Nullable(int), 'pageSize': Nullable(int)}
FILTER_INPUT = AllowedFields(FILTER_INPUT_FIELDS, frozenset(FILTER_INPUT_FIELDS))
FILTER_OUTPUT = AllowedFields({**FILTER_INPUT_FIELDS,
    **{key: Nullable(LiteralStrings(values)) for key, values in FILTER_VOCABULARY.items()}}, frozenset(FILTER_INPUT_FIELDS))


def public_filters(value):
    if value is None:
        return None
    return {key: child for key, child in value.items()
            if key not in FILTER_VOCABULARY or child is None or child in FILTER_VOCABULARY[key]}


def public_columns(value):
    return None if value is None else [column for column in value if column in PUBLIC_COLUMNS]


SORT_INPUT = AllowedFields({'key': str, 'direction': str}, frozenset({'key', 'direction'}))
SORT_OUTPUT = AllowedFields({'key': LiteralStrings(PUBLIC_SORT_KEYS),
    'direction': LiteralStrings(frozenset({'asc', 'desc'}))}, frozenset({'key', 'direction'}))


def public_sort(value):
    if isinstance(value, list):
        return [entry for entry in (public_sort(row) for row in value) if entry is not None]
    if value is None or ('key' in value and value['key'] not in PUBLIC_SORT_KEYS):
        return None
    return {key: child for key, child in value.items() if key != 'direction' or child in {'asc', 'desc'}}


VIEW = AllowedFields({'id': int, 'view_key': str, 'name': str, 'page': str,
    'filters': ProjectedValue(Nullable(FILTER_INPUT), Nullable(FILTER_OUTPUT), public_filters),
    'columns': ProjectedValue(Nullable(ListOf(str)), Nullable(ListOf(LiteralStrings(PUBLIC_COLUMNS))), public_columns),
    'sort': ProjectedValue(Nullable(OneOf((SORT_INPUT, ListOf(SORT_INPUT)))),
        Nullable(OneOf((SORT_OUTPUT, ListOf(SORT_OUTPUT)))), public_sort),
    'is_default': bool, 'created_by': Nullable(str), 'created_at': str, 'updated_at': str})


def validate_preferences(filters, columns, sort):
    for name, value in (('filters', filters), ('columns', columns), ('sort', sort)):
        project_tree(value, VIEW.fields[name].input_tree)


ERROR = AllowedFields({'detail': LiteralStrings(frozenset({'Saved view not found', 'Invalid saved view preferences.'}))})
CONTRACTS = {
    ('GET', '/api/ui/saved-views'): AllowedFields({'views': ListOf(VIEW), 'total': int}),
    ('POST', '/api/ui/saved-views'): VIEW,
    ('PATCH', '/api/ui/saved-views/{view_id}'): VIEW,
    ('DELETE', '/api/ui/saved-views/{view_id}'): DELETED,
}
