"""Receiving/count/scanner finance boundary using invented, fresh SQLite fixtures."""
from copy import deepcopy
from decimal import Decimal
from hashlib import sha256
from io import BytesIO
import json

from fastapi import Depends, HTTPException
from reportlab.pdfgen import canvas
from sqlalchemy import select
from sqlalchemy.orm import Session
import pytest

from app.api.route import SAFE_ERROR
from app.models.inventory import InventoryItem, InventoryItemLocation, InventoryAuditEvent
from app.models.receipts import ReceiptItem
from app.models.stock_mutations import StockMutationRequest
from tests.test_os_auth import os_client, assertion, inventory_capabilities
from tests.test_os_catalogue_stock_projection import request, private, persisted, COST, OLD_COST


@pytest.fixture
def stock(os_client):
    client = os_client
    loc = request(client, 'POST', '/api/locations', finance=True, json={
        'warehouse': 'Fixture Warehouse', 'code': 'A1', 'name': 'Invented shelf', 'isDefault': True})
    assert loc.status_code == 201, loc.text
    item = request(client, 'POST', '/api/items', finance=True, json={
        'SKU': 'B2B-A', 'Barcode': '731125000001', 'Description': 'Invented Mint',
        'Unit Cost': COST, 'Sales Price': 0, 'Recommended Retail Price': 21.95,
        'Warehouse': 'Fixture Warehouse', 'Inventory Location': 'A1'})
    assert item.status_code == 201, item.text
    item_id = item.json()['id']
    result = request(client, 'POST', f'/api/items/{item_id}/opening-balance', finance=True, json={
        'In Stock': 12, 'Allocated': 0, 'Warehouse': 'Fixture Warehouse', 'Inventory Location': 'A1',
        'idempotencyKey': 'b2b-opening'})
    assert result.status_code == 200, result.text
    return client, item_id


def direct(item_id, **line):
    return {'warehouse': 'Fixture Warehouse', 'lines': [{'item_id': item_id, 'inventory_location': 'A1',
        'quantity_received': 2, 'unit_cost': OLD_COST, **line}]}


def bulk(item_id, **line):
    return {'warehouse': 'Fixture Warehouse', 'lines': [{'item_id': item_id, 'inventory_location': 'A1',
        'quantity': 2, 'unit_cost': OLD_COST, **line}]}


def no_money(value):
    if isinstance(value, dict):
        assert not set(value) & {'unit_cost', 'previous_unit_cost', 'line_cost', 'line_value', 'variance_value',
            'total_cost', 'total_inventory_value', 'estimated_inventory_value', 'total_variance_value', 'inventory_value'}
        for child in value.values(): no_money(child)
    elif isinstance(value, list):
        for child in value: no_money(child)


def raw_expected(response, expected):
    assert response.content == json.dumps(expected, ensure_ascii=False, allow_nan=False, separators=(',', ':')).encode()


@pytest.mark.parametrize('kind', ['direct', 'bulk'])
def test_receiving_preview_and_nested_commit_errors_keep_quantities(stock, kind):
    client, item_id = stock
    payload = direct(item_id) if kind == 'direct' else bulk(item_id)
    before = persisted(client)
    preview = private(request(client, 'POST', f'/api/receipts/{kind}/preview', json=payload))
    no_money(preview)
    row = preview['preview_lines' if kind == 'direct' else 'lines'][0]
    assert row['quantity_received' if kind == 'direct' else 'quantity'] == 2
    assert row['new_item_in_stock' if kind == 'direct' else 'new_item_stock'] == 14
    payload['lines'][0]['inventory_location'] = ''
    invalid = private(request(client, 'POST', f'/api/receipts/{kind}/preview', json=payload))
    error = private(request(client, 'POST', f'/api/receipts/{kind}/commit', json={**payload, 'idempotency_key': 'invalid-' + kind}), 400)
    assert error == {'detail': invalid}
    no_money(error)
    assert row['warnings']
    assert persisted(client) == before


@pytest.mark.parametrize('kind', ['direct', 'bulk'])
def test_finance_created_receipt_replays_details_and_cost_persistence(stock, kind):
    client, item_id = stock
    payload = {**(direct(item_id) if kind == 'direct' else bulk(item_id)), 'idempotency_key': 'receipt-' + kind,
        'notes': 'Invented delivery', 'reference_number': 'FIXTURE-REF'}
    path = f'/api/receipts/{kind}/commit'
    ordinary = request(client, 'POST', path, finance=True, json=payload)
    assert ordinary.status_code == 200, ordinary.text
    receipt_id = ordinary.json().get('receipt_id', ordinary.json().get('id'))
    before = persisted(client)
    projected = private(request(client, 'POST', path, json=payload))
    no_money(projected)
    assert projected.get('receipt_id', projected.get('id')) == receipt_id
    assert request(client, 'POST', path, finance=True, json=payload).content == ordinary.content
    for suffix in ['', '/detail']:
        route = f'/api/receipts/{receipt_id}{suffix}'
        full = request(client, 'GET', route, finance=True)
        expected = full.json()
        for line in expected['lines']: line.pop('unit_cost')
        response = request(client, 'GET', route)
        assert private(response) == expected
        raw_expected(response, expected)
        assert request(client, 'GET', route, finance=True).content == full.content
    listing = private(request(client, 'GET', '/api/receipts?page_size=1'))
    assert listing['total'] == listing['returned_count'] == 1
    assert listing['receipts'][0]['notes'] == 'Invented delivery'
    assert persisted(client) == before
    with Session(client.test_engine) as db:
        assert db.get(InventoryItem, item_id).unit_cost == Decimal(str(OLD_COST))
        assert db.get(InventoryItem, item_id).in_stock == 14
        assert db.scalar(select(ReceiptItem.unit_cost)) == Decimal(str(OLD_COST))
        assert db.scalar(select(InventoryAuditEvent.id).where(InventoryAuditEvent.event_type == 'receiving_unit_cost_update'))


def test_cycle_count_preview_error_commit_replay_list_detail_preserve_units(stock):
    client, item_id = stock
    payload = {'idempotency_key': 'count', 'warehouse': 'Fixture Warehouse', 'inventory_location': 'A1',
        'notes': 'Invented count', 'lines': [{'item_id': item_id, 'counted_quantity': 10}]}
    preview = private(request(client, 'POST', '/api/cycle-counts/preview', json=payload))
    no_money(preview)
    assert preview['preview_lines'][0]['variance_quantity'] == -2
    bad = {**payload, 'idempotency_key': 'bad-count', 'lines': [{'item_id': item_id, 'counted_quantity': -1}]}
    failed_preview = private(request(client, 'POST', '/api/cycle-counts/preview', json=bad))
    assert private(request(client, 'POST', '/api/cycle-counts/commit', json=bad), 400) == {'detail': failed_preview}
    full = request(client, 'POST', '/api/cycle-counts/commit', finance=True, json=payload)
    assert full.status_code == 200, full.text
    before = persisted(client)
    result = private(request(client, 'POST', '/api/cycle-counts/commit', json=payload))
    no_money(result)
    assert result['total_negative_variance'] == -2 and result['created_movements'] == 1
    count_id = result['cycle_count_id']
    detail = private(request(client, 'GET', f'/api/cycle-counts/{count_id}'))
    no_money(detail)
    assert detail['lines'][0]['system_quantity'] == 12 and detail['lines'][0]['counted_quantity'] == 10
    assert private(request(client, 'GET', '/api/cycle-counts'))['total'] == 1
    assert request(client, 'POST', '/api/cycle-counts/commit', finance=True, json=payload).content == full.content
    assert persisted(client) == before


@pytest.mark.parametrize('path', ['/api/scanner/inventory/lookup?scan_input=B2B-A', '/api/scanner/location/lookup?scan_input=A1',
    '/api/scanner/inventory/lookup?scan_input=missing', '/api/scanner/location/lookup?scan_input=missing'])
def test_scanner_lookup_variants(stock, path):
    client, _ = stock
    result = private(request(client, 'GET', path))
    no_money(result)
    if 'missing' not in path:
        assert result['matched'] is True
        if 'item' in result: assert result['item']['sales_price'] == 0
    else: assert result['matched'] is False


@pytest.mark.parametrize('workflow', ['receiving/scan', 'cycle-count', 'transfers', 'adjustments'])
def test_scanner_preview_commit_and_error_variants(stock, workflow):
    client, item_id = stock
    payload = {'scan_input': 'B2B-A', 'warehouse': 'Fixture Warehouse', 'inventory_location': 'A1',
        'quantity': 2, 'unit_cost': OLD_COST, 'counted_quantity': 10, 'reason': 'Invented correction',
        'quantity_change': 1, 'from_warehouse': 'Fixture Warehouse', 'from_inventory_location': 'A1',
        'to_warehouse': 'Fixture Warehouse', 'to_inventory_location': 'B1', 'idempotency_key': workflow}
    prefix = '/api/scanner/' + workflow
    preview = private(request(client, 'POST', prefix + '/preview', json=payload))
    no_money(preview)
    if workflow == 'receiving/scan': assert preview['line_number'] == 1 and 'lines' not in preview
    else: assert preview['can_commit'] is True and preview['item']['sales_price'] == 0
    bad = {**payload, 'scan_input': 'missing', 'idempotency_key': 'bad-' + workflow}
    invalid = private(request(client, 'POST', prefix + '/preview', json=bad))
    error = private(request(client, 'POST', prefix + '/commit', json=bad), 400)
    no_money(error)
    if workflow != 'receiving/scan':
        assert error['detail'] == {'can_commit': False, 'errors': ['No matching item was found.']}
    if workflow == 'receiving/scan': assert error['detail']['lines'][0] == invalid
    result = private(request(client, 'POST', prefix + '/commit', json=payload))
    no_money(result)
    assert result.get('status') in {'committed', 'posted'}


@pytest.mark.parametrize('kind', ['direct', 'bulk', 'scanner'])
@pytest.mark.parametrize('invalid', [False, True])
def test_saved_cost_equality_never_changes_preview_or_nested_error_bytes(stock, kind, invalid):
    client, item_id = stock
    if kind == 'direct':
        payload = direct(item_id, unit_cost=43.21)
        prefix = '/api/receipts/direct'
    elif kind == 'bulk':
        payload = bulk(item_id, unit_cost=43.21)
        prefix = '/api/receipts/bulk'
    else:
        payload = {'scan_input': 'B2B-A', 'quantity': 2, 'unit_cost': 43.21,
            'warehouse': 'Fixture Warehouse', 'inventory_location': 'A1'}
        prefix = '/api/scanner/receiving/scan'
    if invalid:
        (payload if kind == 'scanner' else payload['lines'][0])['inventory_location'] = ''
    previews, errors, ordinary = [], [], []
    for saved in [43.21, COST, None, 0]:
        with Session(client.test_engine) as db:
            db.get(InventoryItem, item_id).unit_cost = None if saved is None else Decimal(str(saved))
            db.commit()
        before = persisted(client)
        response = request(client, 'POST', prefix + '/preview', json=payload)
        private(response)
        previews.append(response.content)
        ordinary.append(request(client, 'POST', prefix + '/preview', finance=True, json=payload).content)
        if invalid:
            response = request(client, 'POST', prefix + '/commit', json={**payload, 'idempotency_key': 'oracle-invalid'})
            private(response, 400)
            errors.append(response.content)
        assert persisted(client) == before
    assert len(set(ordinary)) > 1  # The private boundary does not alter the ordinary service.
    assert len(set(previews)) == 1
    if invalid: assert len(set(errors)) == 1


def uploaded_pdf():
    buffer = BytesIO()
    pdf = canvas.Canvas(buffer)
    for index, row in enumerate([
        'Supplier: Invented Fixture Supplier', 'Invoice #: IN99900123', 'Date: 2026-11-01',
        '2.00 0 123-456 731125000001 Invented Mint EA 38.46 38.46 76.92',
    ]):
        pdf.drawString(40, 760 - index * 18, row)
    pdf.save()
    return buffer.getvalue()


def invoice_input(client, document, item_id):
    response = request(client, 'POST', '/api/receipts/invoice/preview', data={
        'warehouse': 'Fixture Warehouse', 'inventory_location': 'A1'},
        files={'file': ('fixture.pdf', document, 'application/pdf')})
    preview = private(response)
    line = preview['lines'][0]
    return preview, {
        'idempotency_key': 'invoice-fixture', 'supplier': preview['supplier'], 'invoice_number': preview['invoice_number'],
        'invoice_date': preview['invoice_date'], 'document_sha256': sha256(document).hexdigest(),
        'warehouse': 'Fixture Warehouse', 'sync_woocommerce': False, 'lines': [{
            'source_line_number': 1, 'item_id': item_id, 'upc': line['upc'],
            'invoice_description': line['invoice_description'], 'uom': line['uom'],
            'shipped_quantity': line['shipped_quantity'], 'pack_multiplier': line['pack_multiplier'],
            'quantity_pieces': line['quantity_pieces'], 'net_price': line['net_price'], 'unit_cost': line['unit_cost'],
            'inventory_location': 'A1', 'human_verified': True,
        }],
    }


def invoice_commit(client, payload, document, finance=False):
    return request(client, 'POST', '/api/receipts/invoice/commit', finance=finance,
        data={'payload': json.dumps(payload)}, files={'file': ('fixture.pdf', document, 'application/pdf')})


def test_current_upload_amounts_are_stateless_and_invoice_commit_errors_replays_are_separate(stock):
    client, item_id = stock
    document = uploaded_pdf()
    before = persisted(client)
    preview, payload = invoice_input(client, document, item_id)
    assert preview['lines'][0]['unit_cost'] == preview['lines'][0]['net_price'] == 38.46
    assert preview['lines'][0]['extended_price'] == 76.92
    assert preview['lines'][0]['item'] == {'id': item_id, 'sku': 'B2B-A', 'barcode': '731125000001',
        'description': 'Invented Mint', 'old_item_stock': 12.0, 'new_item_stock': 14.0,
        'old_location_stock': 12.0, 'new_location_stock': 14.0}
    assert preview['counts'] == {'ready': 1, 'review': 0, 'unmatched': 0, 'excluded': 0}
    assert 'id' not in preview and 'preview_id' not in preview
    assert persisted(client) == before
    bad = deepcopy(payload); bad['lines'][0]['inventory_location'] = ' '
    error = private(invoice_commit(client, bad, document), 400)
    no_money(error)
    assert error['detail']['lines'][0]['errors'] == ['Inventory Location is required.']
    assert private(invoice_commit(client, {**payload, 'lines': [{'private': COST}]}, document), 422) == {'detail': SAFE_ERROR}
    full = invoice_commit(client, payload, document, finance=True)
    assert full.status_code == 200, full.text
    before = persisted(client)
    projected = private(invoice_commit(client, payload, document))
    no_money(projected)
    assert projected['receipt_id'] == projected['id']
    assert invoice_commit(client, payload, document, finance=True).content == full.content
    receipt_id = projected['receipt_id']
    for suffix in ['', '/detail']:
        no_money(private(request(client, 'GET', f'/api/receipts/{receipt_id}{suffix}')))
    duplicate, _ = invoice_input(client, document, item_id)
    assert duplicate['duplicate'] is True and len(duplicate['duplicate_receipts']) == 1
    assert set(duplicate['duplicate_receipts'][0]) == {'id', 'receipt_number', 'status', 'received_at'}
    assert persisted(client) == before
    with Session(client.test_engine) as db:
        proof = db.scalar(select(StockMutationRequest).where(StockMutationRequest.operation == 'invoice_receipt'))
        assert proof.response_payload['lines'][0]['unit_cost'] == 38.46
        assert db.scalar(select(ReceiptItem.previous_unit_cost)) == Decimal(str(COST))
        assert db.get(InventoryItem, item_id).unit_cost == Decimal('38.46')


@pytest.mark.parametrize('sync_success', [False, True])
def test_invoice_sync_result_never_releases_opaque_provider_diagnostics(stock, monkeypatch, sync_success):
    client, item_id = stock
    document = uploaded_pdf(); _, payload = invoice_input(client, document, item_id)
    payload['sync_woocommerce'] = True
    job = {'id': 99, 'status': 'pending', 'force': True, 'requested_by': 'Fixture', 'environment': 'test',
        'allowed_host': 'never-contact.invalid', 'chunk_size': 10, 'total_items': 1, 'processed_items': 0,
        'sent_count': 0, 'dry_run_count': 0, 'failed_count': 0, 'skipped_unmapped_count': 0, 'unchanged_count': 0,
        'progress_percent': 0, 'errors': [f'Private cost {COST}'], 'last_error': str(OLD_COST),
        'started_at': None, 'completed_at': None, 'created_at': '2026-11-01', 'updated_at': '2026-11-01',
        'unknown': {'cost': COST}}
    def local_queue(*args, **kwargs):
        if not sync_success: raise ValueError(f'Private cost {COST}')
        return deepcopy(job)
    monkeypatch.setattr('app.services.invoice_receiving._queue_stock_sync', local_queue)
    full = invoice_commit(client, payload, document, finance=True)
    assert full.status_code == 200, full.text
    assert str(COST) in full.text
    before = persisted(client)
    result = private(invoice_commit(client, payload, document))
    no_money(result)
    assert 'warnings' not in result
    assert result['woocommerce_sync_requested'] is True
    if sync_success:
        sync = result['woocommerce_sync']; assert sync['id'] == 99 and sync['progress_percent'] == 0
        assert not {'errors', 'last_error', 'allowed_host', 'environment', 'unknown'} & sync.keys()
    else: assert result['woocommerce_sync'] is None
    assert persisted(client) == before


@pytest.mark.parametrize('kind', ['direct', 'bulk'])
def test_omitted_receipt_cost_still_uses_private_saved_default(stock, kind):
    client, item_id = stock
    payload = {**(direct(item_id, unit_cost=None) if kind == 'direct' else bulk(item_id, unit_cost=None)),
        'idempotency_key': 'fallback-' + kind}
    no_money(private(request(client, 'POST', f'/api/receipts/{kind}/commit', json=payload)))
    with Session(client.test_engine) as db:
        assert db.get(InventoryItem, item_id).unit_cost == Decimal(str(COST))
        assert db.scalar(select(ReceiptItem.unit_cost)) == Decimal(str(COST))
        assert db.get(InventoryItem, item_id).in_stock == 14


def test_current_pdf_nested_objects_drop_unknown_keys_and_require_real_types(stock, monkeypatch):
    client, item_id = stock
    from app.api.routes import receipts as routes
    original = routes.preview_invoice_pdf
    def injected(*args, **kwargs):
        result = original(*args, **kwargs)
        result['counts']['unexpected'] = {'saved_cost': COST}
        result['lines'][0]['item']['previous_unit_cost'] = COST
        result['lines'][0]['unexpected'] = {'prior': OLD_COST}
        return result
    monkeypatch.setattr(routes, 'preview_invoice_pdf', injected)
    preview, _ = invoice_input(client, uploaded_pdf(), item_id)
    assert 'unexpected' not in json.dumps(preview) and 'previous_unit_cost' not in json.dumps(preview)
    def malformed(*args, **kwargs):
        result = original(*args, **kwargs); result['counts']['ready'] = {'cost': COST}; return result
    monkeypatch.setattr(routes, 'preview_invoice_pdf', malformed)
    response = request(client, 'POST', '/api/receipts/invoice/preview', data={
        'warehouse': 'Fixture Warehouse', 'inventory_location': 'A1'}, files={'file': ('fixture.pdf', uploaded_pdf(), 'application/pdf')})
    assert private(response, 500) == {'detail': SAFE_ERROR}


def test_unknown_invoice_reason_cannot_become_saved_cost_comparison_hint(stock, monkeypatch):
    client, item_id = stock
    from app.api.routes import receipts as routes
    original = routes.preview_invoice_pdf
    def injected(*args, **kwargs):
        result = original(*args, **kwargs); result['lines'][0]['reasons'] = [f'Saved cost equals {COST}']; return result
    monkeypatch.setattr(routes, 'preview_invoice_pdf', injected)
    result = request(client, 'POST', '/api/receipts/invoice/preview', data={
        'warehouse': 'Fixture Warehouse', 'inventory_location': 'A1'}, files={'file': ('fixture.pdf', uploaded_pdf(), 'application/pdf')})
    assert private(result, 500) == {'detail': SAFE_ERROR}


@pytest.mark.parametrize('workflow', ['cycle-count', 'transfers', 'adjustments'])
def test_malformed_scanner_match_cannot_fall_back_to_short_not_found_shape(stock, workflow):
    from app.api.route import InventoryAPIRoute
    from app.services.route_policy import authorize_inventory_route
    from app.services.auth import require_authenticated_user
    client, _ = stock
    value = {'can_commit': True, 'item': {'id': {'private': COST}}, 'errors': []}
    path = f'/api/scanner/{workflow}/preview'
    route = InventoryAPIRoute(path, lambda: deepcopy(value), methods=['POST'],
        dependencies=[Depends(authorize_inventory_route), Depends(require_authenticated_user)], dependency_overrides_provider=client.app)
    client.app.router.routes.insert(0, route)
    try:
        assert private(request(client, 'POST', path), 500) == {'detail': SAFE_ERROR}
    finally:
        client.app.router.routes.remove(route)


def test_receiving_saved_proof_unknown_nested_fields_stay_internal(stock):
    client, item_id = stock
    payload = {**bulk(item_id), 'idempotency_key': 'saved-proof'}
    full = request(client, 'POST', '/api/receipts/bulk/commit', finance=True, json=payload)
    assert full.status_code == 200
    with Session(client.test_engine) as db:
        mutation = db.scalar(select(StockMutationRequest).where(StockMutationRequest.operation == 'bulk_receipt'))
        proof = deepcopy(mutation.response_payload)
        proof['lines'][0]['previous_unit_cost'] = COST
        proof['lines'][0]['cost_history'] = {'previous': COST, 'current': OLD_COST}
        proof['private_totals'] = {'amount': COST}
        mutation.response_payload = proof; db.commit()
    ordinary = request(client, 'POST', '/api/receipts/bulk/commit', finance=True, json=payload)
    before = persisted(client)
    projected = private(request(client, 'POST', '/api/receipts/bulk/commit', json=payload))
    no_money(projected)
    assert 'private_totals' not in projected and 'cost_history' not in projected['lines'][0]
    assert request(client, 'POST', '/api/receipts/bulk/commit', finance=True, json=payload).content == ordinary.content
    assert persisted(client) == before


@pytest.mark.parametrize('workflow', ['receiving/scan', 'cycle-count', 'transfers', 'adjustments'])
def test_scanner_finance_created_idempotent_replays_keep_saved_proof(stock, workflow):
    client, _ = stock
    payload = {'scan_input': 'B2B-A', 'warehouse': 'Fixture Warehouse', 'inventory_location': 'A1',
        'quantity': 2, 'unit_cost': OLD_COST, 'counted_quantity': 10, 'reason': 'Invented correction',
        'quantity_change': 1, 'from_warehouse': 'Fixture Warehouse', 'from_inventory_location': 'A1',
        'to_warehouse': 'Fixture Warehouse', 'to_inventory_location': 'B1', 'idempotency_key': 'replay-' + workflow}
    path = f'/api/scanner/{workflow}/commit'
    ordinary = request(client, 'POST', path, finance=True, json=payload)
    assert ordinary.status_code == 200, ordinary.text
    before = persisted(client)
    projected = private(request(client, 'POST', path, json=payload))
    no_money(projected)
    assert projected['status'] == ordinary.json()['status']
    assert request(client, 'POST', path, finance=True, json=payload).content == ordinary.content
    assert persisted(client) == before


def test_operational_validation_allocated_units_and_known_errors_remain_useful(stock):
    client, item_id = stock
    with Session(client.test_engine) as db:
        row = db.scalar(select(InventoryItemLocation).where(InventoryItemLocation.inventory_item_id == item_id))
        row.allocated = Decimal('3'); row.sellable = row.in_stock - row.allocated; db.commit()
    payload = {'warehouse': 'Fixture Warehouse', 'inventory_location': 'A1',
        'lines': [{'item_id': item_id, 'counted_quantity': 2}]}
    preview = private(request(client, 'POST', '/api/cycle-counts/preview', json=payload))
    assert preview['invalid_lines'] == 1
    assert '3.000 units allocated' in preview['errors'][0]
    scanner = private(request(client, 'POST', '/api/scanner/cycle-count/preview', json={
        'scan_input': 'B2B-A', 'warehouse': 'Fixture Warehouse', 'inventory_location': 'A1', 'counted_quantity': 2, 'reason': 'Fixture'}))
    assert scanner['can_commit'] is False and '3.000 units allocated' in scanner['errors'][0]
    for path, message in [('/api/receipts/9999', 'Receipt not found'), ('/api/receipts/9999/detail', 'Receipt not found'),
        ('/api/cycle-counts/9999', 'Cycle count not found')]:
        assert private(request(client, 'GET', path), 404) == {'detail': message}
    bad = direct(item_id, unit_cost=None)
    with Session(client.test_engine) as db:
        db.get(InventoryItem, item_id).unit_cost = 0; db.commit()
    missing = private(request(client, 'POST', '/api/receipts/direct/preview', json=bad))
    assert missing['invalid_lines'] == 1
    assert missing['preview_lines'][0]['errors'] == ['Unit Cost is missing. Enter the current cost before receiving this item.']


def test_b2b_route_contracts_match_registration_while_reversals_and_pending_b3_deny_before_handler(stock):
    from fastapi.routing import iter_route_contexts
    from app.api.route import InventoryAPIRoute
    from app.services.auth import require_authenticated_user
    from app.services.route_policy import ROUTE_POLICIES, authorize_inventory_route, DOCUMENTATION_ROUTE_KEYS
    from app.services.receiving_count_contracts import CONTRACTS
    from app.services.response_contracts import valid_tree
    client, _ = stock
    expected = {
        *{('POST', '/api/receipts/' + family + '/' + action) for family in ['direct', 'bulk', 'invoice'] for action in ['preview', 'commit']},
        ('GET', '/api/receipts'), ('GET', '/api/receipts/{receipt_id}'), ('GET', '/api/receipts/{receipt_id}/detail'),
        ('GET', '/api/cycle-counts'), ('GET', '/api/cycle-counts/{cycle_count_id}'),
        ('POST', '/api/cycle-counts/preview'), ('POST', '/api/cycle-counts/commit'),
        ('GET', '/api/scanner/inventory/lookup'), ('GET', '/api/scanner/location/lookup'),
        *{('POST', '/api/scanner/' + family + '/' + action) for family in ['receiving/scan', 'cycle-count', 'transfers', 'adjustments'] for action in ['preview', 'commit']},
    }
    assert set(CONTRACTS) == expected and len(expected) == 23
    actual = {(method, context.path) for context in iter_route_contexts(client.app.routes) for method in context.methods or ()}
    assert expected <= actual and len(DOCUMENTATION_ROUTE_KEYS) == 8
    for key in expected:
        assert valid_tree(ROUTE_POLICIES[key].restricted_tree) and valid_tree(ROUTE_POLICIES[key].error_tree)
    denied = [('POST', '/api/receipts/invoice/{receipt_id}/reversal/preview'),
        ('POST', '/api/receipts/invoice/{receipt_id}/reversal/commit')]
    calls = []
    for method, template in denied:
        route = InventoryAPIRoute(template, lambda: calls.append(True) or {'private': COST}, methods=[method],
            dependencies=[Depends(authorize_inventory_route), Depends(require_authenticated_user)], dependency_overrides_provider=client.app)
        client.app.router.routes.insert(0, route)
        try: private(request(client, method, template.replace('{receipt_id}', '1').replace('{view_id}', '1')), 403)
        finally: client.app.router.routes.remove(route)
    assert calls == []
    for action in ['preview', 'commit']:
        assert set(ROUTE_POLICIES[('POST', f'/api/receipts/invoice/{{receipt_id}}/reversal/{action}')].required_capabilities) >= {'inventoryStockWrite', 'inventoryFinanceRead'}
    for role in ['cashier', 'warehouse', 'bookkeeper']:
        assert request(client, 'GET', '/api/receipts', role=role).status_code == 401


def test_stock_capability_denial_precedes_receiving_service(stock, monkeypatch):
    client, item_id = stock
    calls = []
    monkeypatch.setattr('app.api.routes.receipts.build_direct_receipt_preview', lambda *a, **k: calls.append(True))
    path = '/api/receipts/direct/preview'
    response = client.post(path, json=direct(item_id), headers={'X-OpenTin-Identity': assertion(path, 'POST',
        inventoryCapabilities=inventory_capabilities(inventoryFinanceRead=False, inventoryStockWrite=False))})
    assert private(response, 403) == {'detail': SAFE_ERROR}
    assert calls == []


@pytest.mark.parametrize('error', [False, True])
def test_finance_and_standalone_keep_exact_ordinary_serialized_bytes(stock, monkeypatch, error):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from app.api.route import InventoryAPIRoute
    from app.services.auth import require_authenticated_user
    from app.services.route_policy import authorize_inventory_route
    client, _ = stock
    path = '/api/receipts/bulk/preview'
    body = {'ordinary_amount': COST, 'lines': [{'unit_cost': OLD_COST, 'unexpected': {'prior': COST}}]}
    def ordinary():
        if error: raise HTTPException(409, body)
        return deepcopy(body)
    route = InventoryAPIRoute(path, ordinary, methods=['POST'],
        dependencies=[Depends(authorize_inventory_route), Depends(require_authenticated_user)], dependency_overrides_provider=client.app)
    client.app.router.routes.insert(0, route)
    try:
        full = request(client, 'POST', path, finance=True)
        assert full.status_code == (409 if error else 200)
        raw_expected(full, {'detail': body} if error else body)
        # Independent standalone route has no OS response context or private projection.
        local = FastAPI(); local.router.routes.append(InventoryAPIRoute(path, ordinary, methods=['POST']))
        with TestClient(local) as standalone:
            assert standalone.post(path).content == full.content
    finally: client.app.router.routes.remove(route)


def test_current_pdf_match_and_structured_invoice_error_bytes_ignore_saved_cost(stock):
    client, item_id = stock
    document = uploaded_pdf()
    previews, failures = [], []
    for cost in [38.46, COST, None, 0]:
        with Session(client.test_engine) as db:
            db.get(InventoryItem, item_id).unit_cost = None if cost is None else Decimal(str(cost)); db.commit()
        before = persisted(client)
        response = request(client, 'POST', '/api/receipts/invoice/preview', data={
            'warehouse': 'Fixture Warehouse', 'inventory_location': 'A1'}, files={'file': ('fixture.pdf', document, 'application/pdf')})
        private(response); previews.append(response.content)
        _, payload = invoice_input(client, document, item_id)
        payload['lines'][0]['inventory_location'] = ' '
        error = invoice_commit(client, payload, document)
        private(error, 400); failures.append(error.content)
        assert persisted(client) == before
    assert len(set(previews)) == len(set(failures)) == 1


def test_typed_text_and_variant_nodes_reject_unknown_text_wrong_types_and_mutation():
    from app.services.response_contracts import AllowedFields, FixedStrings, ListOf, StringPattern, project_tree, valid_tree
    neutral = FixedStrings(('Fixed help.',))
    original = ['private arbitrary saved warning 9182.73']
    projected = project_tree(original, neutral)
    assert projected == ['Fixed help.'] and original == ['private arbitrary saved warning 9182.73']
    projected.append('Changed'); assert project_tree([], neutral) == ['Fixed help.']
    for wrong in [None, {'cost': COST}, [False], [{'private': COST}]]:
        with pytest.raises(ValueError): project_tree(wrong, neutral)
    assert not valid_tree(FixedStrings(['not immutable']))
    assert not valid_tree(StringPattern('['))
    assert not valid_tree(AllowedFields({'quantity': float}, absent=frozenset({'quantity'})))
    from app.services.receiving_count_contracts import MESSAGE, INVOICE_REASON
    for text in [f'private {COST}', 'Line 1: Inventory Location is required.\nprivate 9182.73',
        'Counted Quantity cannot be below the secret units allocated at this location. Resolve the affected orders first.']:
        with pytest.raises(ValueError): project_tree(text, MESSAGE)
    assert project_tree('Case converted to 10 individual pieces; verify the pack size.', INVOICE_REASON).startswith('Case')
    assert project_tree('Unit of measure was not labeled; EA was inferred from the description.', INVOICE_REASON).endswith('description.')
    tree = AllowedFields({'lines': ListOf(AllowedFields({'quantity': float}))})
    with pytest.raises(ValueError): project_tree({'lines': [{}]}, tree)


@pytest.mark.parametrize('phase', ['initial_400', 'revalidation_409'])
def test_scanner_count_preserves_current_service_validation(stock, monkeypatch, phase):
    from app.models.inventory import InventoryLocation

    client, _ = stock
    payload = {
        'scan_input': 'B2B-A', 'warehouse': 'Fixture Warehouse',
        'inventory_location': 'NONEXISTENT-FIXTURE', 'counted_quantity': 0,
        'idempotency_key': 'quality-invalid-count-location',
    }
    if phase == 'revalidation_409':
        payload.update(inventory_location='A1', counted_quantity=10, reason='Fixture count')
        from app.services import cycle_counts
        original_lock = cycle_counts.lock_inventory_stock

        def deactivate_fixture_location(db, item_ids):
            original_lock(db, item_ids)
            location = db.scalar(select(InventoryLocation).where(InventoryLocation.location_code == 'A1'))
            location.active = False
            db.flush()

        monkeypatch.setattr(cycle_counts, 'lock_inventory_stock', deactivate_fixture_location)
    path = '/api/scanner/cycle-count/commit'
    preview = private(request(client, 'POST', '/api/scanner/cycle-count/preview', json=payload))
    assert preview['can_commit'] is True
    before = persisted(client)
    ordinary = request(client, 'POST', path, finance=True, json=payload)
    restricted = request(client, 'POST', path, json=payload)
    status = 400 if phase == 'initial_400' else 409
    assert ordinary.status_code == status
    assert persisted(client) == before
    full = ordinary.json()
    assert full['detail']['errors'] == [
        'Inventory Location must exist and be active for the selected warehouse.'
    ]
    assert full['detail']['preview_lines'][0]['unit_cost'] == COST
    expected = deepcopy(full)
    expected['detail'].pop('total_variance_value')
    for line in expected['detail']['preview_lines']:
        line.pop('unit_cost')
        line.pop('variance_value')
    assert private(restricted, status) == expected
    raw_expected(restricted, expected)
    no_money(restricted.json())
    if phase == 'revalidation_409':
        assert full['detail']['total_variance_value'] == -2 * COST
        assert str(-2 * COST).encode() not in restricted.content
    assert request(client, 'POST', path, finance=True, json=payload).content == ordinary.content
    assert persisted(client) == before
