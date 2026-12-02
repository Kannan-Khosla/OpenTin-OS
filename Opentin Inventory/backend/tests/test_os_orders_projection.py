"""Order representation privacy through signed API requests and disposable fixtures."""
from copy import deepcopy
from datetime import datetime, timezone
from decimal import Decimal
import json

import pytest
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.orders import Order, OrderItem
from app.models.inventory import InventoryItem
from app.models.woocommerce import WooWritebackQueue
from app.api.route import SAFE_ERROR
from tests.test_os_auth import assertion, inventory_capabilities, os_client  # noqa: F401
from tests.test_os_catalogue_stock_projection import catalogue, persisted, private  # noqa: F401

REVENUE = 7643.21
LINE_PRICE = 6543.12
TAX = 5432.19


def request(client, method, path, *, finance=False, role='owner', caps=None, **kwargs):
    headers = {'Accept-Encoding': 'identity', 'X-OpenTin-Identity': assertion(path.split('?', 1)[0], method,
        role=role, inventoryCapabilities=caps or inventory_capabilities(inventoryFinanceRead=finance))}
    if 'idempotency_key' in kwargs.get('json', {}):
        headers['Idempotency-Key'] = kwargs['json']['idempotency_key']
    return client.request(method, path, headers=headers, **kwargs)


@pytest.fixture
def orders(catalogue):
    client, items, location = catalogue
    now = datetime(2026, 7, 1, tzinfo=timezone.utc)
    with Session(client.test_engine) as db:
        from app.models.inventory import InventoryItem
        for item_id, product_id in zip(items, [101, 102]):
            db.get(InventoryItem, item_id).woo_product_id = product_id
        order = Order(woo_order_id=501, woo_order_number='SYNTHETIC-501', woo_status='processing',
            local_status='open', customer_name='Invented Recipient', customer_email='fixture@example.invalid',
            customer_phone='555-0101', billing_summary={'first_name': 'Invented', 'total': REVENUE},
            shipping_summary={'address_1': '1 Fixture Lane', 'city': 'Calgary', 'unknown': {'cost': TAX}},
            subtotal=REVENUE, discount_total=TAX, shipping_total=TAX, tax_total=TAX, total=REVENUE,
            date_created=now, date_modified=now, payment_method='cod', payment_method_title='Cash on delivery',
            raw_woo_payload={'customer_note': 'Leave at the invented side door.', 'total': REVENUE})
        order.items=[OrderItem(inventory_item_id=items[0], woo_order_item_id=9001, woo_product_id=101,
            line_number=1, sku='B2-A', barcode='FIXTURE-BAR', name='Invented product',
            quantity_ordered=2, ordered_qty=2, matched_status='matched', unit_price=LINE_PRICE,
            line_total=REVENUE, line_tax=TAX, local_invoice_unit_price=LINE_PRICE,
            sync_error=f'opaque upstream amount {REVENUE}')]
        db.add(order); db.commit()
        return client, order.id, order.items[0].id, items, location


def test_signed_order_detail_keeps_contacts_units_and_hides_historical_amounts(orders):
    client, order_id, line_id, _, _ = orders
    path = f'/api/orders/{order_id}'
    ordinary = request(client, 'GET', path, finance=True)
    assert ordinary.status_code == 200, ordinary.text
    before = persisted(client)
    result = private(request(client, 'GET', path))
    assert result['id'] == order_id and result['lines'][0]['id'] == line_id
    assert result['lines'][0]['quantity_ordered'] == 2
    assert result['billing_summary'] == {'first_name': 'Invented'}
    assert result['shipping_summary'] == {'address_1': '1 Fixture Lane', 'city': 'Calgary'}
    assert result['customer_note'] == 'Leave at the invented side door.'
    for amount in (REVENUE, LINE_PRICE, TAX):
        assert str(amount) not in json.dumps(result)
    assert 'total' not in result and 'unit_price' not in result['lines'][0]
    assert request(client, 'GET', path, finance=True).content == ordinary.content
    assert persisted(client) == before


def no_money(response):
    for amount in (REVENUE, LINE_PRICE, TAX):
        assert str(amount).encode() not in response.content
    return private(response)


def exact(response, expected):
    # Compare the complete JSON bytes with object-key order normalized; the
    # restricted tree deliberately declares its own stable field ordering.
    encode = lambda value: json.dumps(value, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(',', ':')).encode()
    assert encode(json.loads(response.content)) == encode(expected)


@pytest.mark.parametrize('queue', ['open', 'allocate', 'pick', 'completed'])
def test_queues_public_counts_and_completed_fulfilled_money(orders, queue):
    client, order_id, _, _, _ = orders
    with Session(client.test_engine) as db:
        order = db.get(Order, order_id)
        if queue == 'completed':
            order.local_status = order.woo_status = order.completion_status = 'completed'
            order.items[0].quantity_fulfilled = 1
        elif queue == 'pick':
            order.items[0].quantity_allocated = 2
        db.commit()
    path = '/api/orders/' + queue
    full = request(client, 'GET', path, finance=True)
    expected = full.json()
    assert expected['total'] == 1
    for row in expected['orders']:
        row.pop('total')
        if queue == 'completed': row.pop('total_fulfilled_value')
    before = persisted(client)
    response = request(client, 'GET', path)
    assert no_money(response) == expected
    exact(response, expected)
    assert request(client, 'GET', path).content == response.content
    assert request(client, 'GET', path, finance=True).content == full.content
    assert persisted(client) == before


def test_workflow_allocation_plan_and_completion_are_distinct_typed_variants(orders):
    client, order_id, line_id, items, location = orders
    path = f'/api/orders/{order_id}'
    before = persisted(client)
    workflow = no_money(request(client, 'GET', path + '/workflow'))
    assert workflow['workflow']['shows_in_open_orders']
    assert workflow['allocation_evaluation']['allocation_plan'] == [{
        'order_line_id': line_id, 'item_id': items[0], 'inventory_item_location_id': location,
        'quantity': 2.0, 'warehouse': 'Fixture Warehouse', 'inventory_location': 'A1', 'sellable_before': 12.0,
    }]
    allocation = no_money(request(client, 'POST', path + '/auto-allocate/preview'))
    assert allocation['status'] == 'allocatable' and allocation['workflow'] == workflow['allocation_evaluation']
    completion = no_money(request(client, 'POST', path + '/complete/preview', json={'completion_mode': 'complete'}))
    assert completion['workflow']['order'] == workflow['order']
    assert completion['workflow']['flags'] == workflow['workflow']
    assert persisted(client) == before
    committed = no_money(request(client, 'POST', path + '/auto-allocate/commit'))
    assert committed['status'] == 'allocated'
    again = no_money(request(client, 'POST', path + '/auto-allocate/commit'))
    assert again['status'] == 'not_required'


def test_local_notes_tags_and_finance_created_note_replay(orders):
    client, order_id, *_ = orders
    note_path = f'/api/orders/{order_id}/notes'
    payload = {'note': 'Invented operational handoff.', 'idempotency_key': 'fixture-note'}
    full = request(client, 'POST', note_path, finance=True, json=payload)
    assert full.status_code == 201, full.text
    before = persisted(client)
    response = request(client, 'POST', note_path, json=payload)
    assert private(response, 201) == full.json(); exact(response, full.json())
    assert persisted(client) == before
    notes = no_money(request(client, 'GET', note_path))
    assert notes['notes'] == [full.json()] and notes['total'] == 1
    tag_response = request(client, 'POST', '/api/orders/tags', json={'name': 'Fixture', 'color': '#123456'})
    tag = private(tag_response, 201)
    assert no_money(request(client, 'GET', '/api/orders/tags')) == {'tags': [tag], 'total': 1}
    assigned = no_money(request(client, 'PUT', f'/api/orders/{order_id}/tags', json={'tag_ids': [tag['id']], 'highlight_tag_id': tag['id']}))
    assert assigned == {'tags': [tag], 'highlight_tag_id': tag['id'], 'highlight_color': tag['color']}
    detail = no_money(request(client, 'GET', f'/api/orders/{order_id}'))
    assert detail['latest_note'] == full.json() and detail['internal_notes'] == [full.json()]
    assert detail['tags'] == [tag]


@pytest.mark.parametrize('action', ['add', 'remove', 'substitute'])
def test_line_actions_finance_created_proofs_replay_without_mutating_saved_state(orders, action):
    client, order_id, line_id, items, _ = orders
    payload = {'idempotency_key': 'fixture-' + action, 'reason': 'Invented operational adjustment.'}
    if action == 'add':
        path = f'/api/orders/{order_id}/lines'; payload.update(inventory_item_id=items[1], quantity=1)
    else:
        path = f'/api/orders/{order_id}/lines/{line_id}/' + action
        if action == 'substitute': payload['replacement_inventory_item_id'] = items[1]
    full = request(client, 'POST', path, finance=True, json=payload)
    assert full.status_code == 200, full.text
    before = persisted(client)
    response = request(client, 'POST', path, json=payload)
    expected = full.json(); expected.pop('woo_stock_sync_error')
    assert no_money(response) == expected; exact(response, expected)
    assert request(client, 'POST', path, finance=True, json=payload).content == full.content
    assert persisted(client) == before


@pytest.mark.parametrize('bulk', [False, True])
def test_completion_success_and_bulk_finite_failures(orders, bulk):
    client, order_id, *_ = orders
    path = '/api/orders/bulk/complete' if bulk else f'/api/orders/{order_id}/complete/commit'
    payload = {'order_ids': [order_id, 999], 'reason': 'Invented closure.'} if bulk else {'completion_mode': 'complete', 'reason': 'Invented closure.', 'queue_woo_status_update': False}
    response = request(client, 'POST', path, json=payload)
    result = no_money(response)
    assert result['status'] == ('partial' if bulk else 'completed_without_picking')
    if bulk:
        assert result['failed_count'] == result['succeeded_count'] == 1
        assert result['errors'] == ['Order 999: Order not found.']
    else: assert result['released_quantity'] == 0


def test_unpick_saved_rejection_and_success_history_sections(orders):
    client, order_id, *_ = orders
    path = '/api/orders/bulk/unpick'
    rejected = {'order_ids': [999], 'idempotency_key': 'unpick-missing'}
    full = request(client, 'POST', path, finance=True, json=rejected)
    before = persisted(client)
    result = no_money(request(client, 'POST', path, json=rejected))
    assert result == full.json() and result['errors'] == ['Order 999 was not found.']
    assert persisted(client) == before
    # Dedicated lifecycle APIs are still finance-only until B3b; use a signed
    # finance actor to create real allocation/pick/fulfillment history fixtures.
    assert request(client, 'POST', f'/api/orders/{order_id}/auto-allocate/commit', finance=True).status_code == 200
    picked = request(client, 'POST', '/api/picks/commit', finance=True, json={'order_ids': [order_id], 'idempotency_key': 'fixture-pick'})
    assert picked.status_code == 200, picked.text
    history = no_money(request(client, 'GET', '/api/orders/history'))
    assert history['total'] == 2 and history['allocations'][0]['total_quantity_allocated'] == 2
    assert history['picks'][0]['total_quantity_picked'] == 2 and history['fulfillments'] == []
    payload = {'order_ids': [order_id], 'idempotency_key': 'unpick-success'}
    full = request(client, 'POST', path, finance=True, json=payload)
    before = persisted(client)
    result = no_money(request(client, 'POST', path, json=payload))
    expected = full.json()
    for row in expected['results']: row.pop('woo_sync_error')
    assert result == expected and result['total_quantity_restored'] == 2
    assert persisted(client) == before


class BoundedWoo:
    def __init__(self, remote):
        self.remote = deepcopy(remote); self.reads = []; self.writes = []

    def get_order(self, order_id):
        self.reads.append(order_id)
        assert order_id == self.remote['id']
        return deepcopy(self.remote)

    def get_orders(self, order_ids):
        self.reads.append(list(order_ids))
        return [deepcopy(self.remote)]

    def guarded_write(self, *args):
        self.writes.append(args)
        pytest.fail('Integrations are disabled; provider writes must not execute.')


def fake_woo(orders, monkeypatch, status='processing'):
    from tests.test_woocommerce_order_sync_api import woo_order
    client, order_id, _, items, _ = orders
    with Session(client.test_engine) as db:
        from app.models.inventory import InventoryItem
        db.get(InventoryItem, items[0]).woo_product_id = 101
        db.commit()
    remote = woo_order(status=status, total=str(REVENUE), total_tax=str(TAX),
        line_items=[{**woo_order()['line_items'][0], 'sku': 'B2-A', 'quantity': 2, 'total': str(REVENUE), 'total_tax': str(TAX)}])
    fake = BoundedWoo(remote)
    monkeypatch.setattr('app.api.routes.orders.WooCommerceClient', lambda settings: fake)
    return fake


def test_reconciliation_finance_created_full_proof_restricted_current_replay(orders, monkeypatch):
    client, order_id, *_ = orders
    fake = fake_woo(orders, monkeypatch)
    path = '/api/orders/woocommerce/501/reconcile'; payload = {'idempotency_key': 'fixture-reconcile'}
    full = request(client, 'POST', path, finance=True, json=payload)
    assert full.status_code == 200, full.text
    assert full.json()['order']['total'] == REVENUE
    before = persisted(client); read_count = len(fake.reads)
    response = request(client, 'POST', path, json=payload)
    result = no_money(response)
    assert result['order']['id'] == order_id and result['status'] == 'reconciled'
    assert len(fake.reads) == read_count and fake.writes == []
    assert request(client, 'POST', path, finance=True, json=payload).content == full.content
    assert persisted(client) == before


@pytest.mark.parametrize('action', ['prepare-picking', 'record-picked'])
def test_completed_recovery_and_record_picked_keep_operational_notes(orders, monkeypatch, action):
    client, order_id, *_ = orders
    fake = fake_woo(orders, monkeypatch, 'completed')
    with Session(client.test_engine) as db:
        order = db.get(Order, order_id)
        order.woo_status = order.local_status = 'completed'; order.completion_status = 'completed_without_picking'
        order.completed_without_picking = True
        db.commit()
    path = f'/api/orders/{order_id}/prepare-picking' if action == 'prepare-picking' else '/api/orders/completed/bulk/record-picked'
    payload = {'reason': 'Invented historical stock correction.', 'idempotency_key': action, 'order_ids': [order_id]}
    response = request(client, 'POST', path, finance=True, json=payload)
    assert response.status_code == 200, response.text
    before = persisted(client)
    restricted = request(client, 'POST', path, json=payload)
    result = no_money(restricted)
    assert result['status'] == ('prepared' if action == 'prepare-picking' else 'pending_stock_sync')
    assert persisted(client) == before
    if action == 'record-picked':
        assert result['total_quantity_picked'] == 2
        notes = no_money(request(client, 'GET', f'/api/orders/{order_id}/notes'))['notes']
        assert notes[0]['note_type'] == 'system' and payload['reason'] in notes[0]['note']
    assert fake.writes == []


@pytest.mark.parametrize('suffix,payload,status,message', [
    ('/complete/preview', {'completion_mode': 'bad'}, 400, 'Invalid completion mode.'),
    ('/complete/commit', {'completion_mode': 'complete_picked'}, 400, 'Picked completion requires every inventory line to be fully picked.'),
    ('/lines', {'inventory_item_id': 999, 'quantity': 1, 'idempotency_key': 'missing-item'}, 409, 'Inventory item was not found or is inactive.'),
    ('/lines/999/remove', {'idempotency_key': 'missing-line'}, 409, 'Order line was not found.'),
])
def test_actual_finite_operational_errors_preserve_status_and_prose(orders, suffix, payload, status, message):
    client, order_id, *_ = orders
    response = request(client, 'POST', f'/api/orders/{order_id}' + suffix, json=payload)
    assert private(response, status) == {'detail': message}


def test_addresses_partial_null_empty_unknown_and_invalid_declared_field(orders):
    client, order_id, *_ = orders
    for address in (None, {}, {'phone': None, 'email': 'fixture@example.invalid', 'amount': REVENUE}):
        with Session(client.test_engine) as db:
            db.get(Order, order_id).billing_summary = address; db.commit()
        expected = None if address is None else {k: v for k, v in address.items() if k != 'amount'}
        assert no_money(request(client, 'GET', f'/api/orders/{order_id}'))['billing_summary'] == expected
    with Session(client.test_engine) as db:
        db.get(Order, order_id).billing_summary = {'city': {'amount': REVENUE}}; db.commit()
    response = request(client, 'GET', f'/api/orders/{order_id}')
    assert private(response, 500) == {'detail': SAFE_ERROR}


def test_delegated_line_mapping_error_is_preserved(orders):
    from app.models.inventory import InventoryItem
    client, order_id, _, items, _ = orders
    with Session(client.test_engine) as db:
        db.get(InventoryItem, items[1]).woo_product_id = None; db.commit()
    response = request(client, 'POST', f'/api/orders/{order_id}/lines', json={
        'inventory_item_id': items[1], 'quantity': 1, 'idempotency_key': 'missing-mapping'})
    assert private(response, 400) == {'detail': 'woo_mapping_missing: item has no Woo Product ID.'}


def test_exact_25_order_bindings_and_global_registry_equality(orders):
    from fastapi.routing import iter_route_contexts
    from app.services.order_contracts import CONTRACTS
    from app.services.response_contracts import valid_tree
    from app.services.route_policy import ROUTE_POLICIES, DOCUMENTATION_ROUTE_KEYS
    client, *_ = orders
    expected = {
        *{('GET', '/api/orders/' + tail) for tail in ['allocate', 'completed', 'history', 'open', 'pick', 'tags', '{order_id}', '{order_id}/notes', '{order_id}/workflow']},
        *{('POST', '/api/orders/' + tail) for tail in ['bulk/complete', 'bulk/unpick', 'completed/bulk/record-picked', 'tags',
            'woocommerce/{woo_order_id}/reconcile', 'woocommerce/{woo_order_id}/status', '{order_id}/auto-allocate/commit',
            '{order_id}/auto-allocate/preview', '{order_id}/complete/commit', '{order_id}/complete/preview', '{order_id}/lines',
            '{order_id}/lines/{order_line_id}/remove', '{order_id}/lines/{order_line_id}/substitute', '{order_id}/notes', '{order_id}/prepare-picking']},
        ('PUT', '/api/orders/{order_id}/tags'),
    }
    assert set(CONTRACTS) == expected and len(expected) == 25
    actual = {(method, ctx.path) for ctx in iter_route_contexts(client.app.routes) for method in ctx.methods or ()}
    assert actual == set(ROUTE_POLICIES)
    assert len(actual - {('GET', '/api/test-actor')}) == 308
    assert len(DOCUMENTATION_ROUTE_KEYS) == 8
    for key in expected:
        assert ROUTE_POLICIES[key].restricted_tree is CONTRACTS[key]
        assert valid_tree(CONTRACTS[key]) and valid_tree(ROUTE_POLICIES[key].error_tree)


@pytest.mark.parametrize('capability', ['inventoryAdmin', 'inventoryStockWrite'])
def test_manual_woo_status_independent_capabilities_deny_before_provider(orders, monkeypatch, capability):
    client, *_ = orders
    fake = fake_woo(orders, monkeypatch)
    path = '/api/orders/woocommerce/501/status'
    response = request(client, 'POST', path, caps=inventory_capabilities(inventoryFinanceRead=False, **{capability: False}),
        json={'target_status': 'cancelled', 'reason': 'Invented cancellation', 'idempotency_key': 'denied-status'})
    assert private(response, 403) == {'detail': SAFE_ERROR}
    assert fake.reads == fake.writes == []


def test_manual_woo_status_operational_wrapper_without_transport(orders, monkeypatch):
    client, order_id, *_ = orders
    fake = fake_woo(orders, monkeypatch)
    response = request(client, 'POST', '/api/orders/woocommerce/501/status', json={
        'target_status': 'completed', 'reason': 'Invented completion', 'idempotency_key': 'status-complete'})
    result = no_money(response)
    assert result['local_order_id'] == order_id and result['target_status'] == 'completed'
    assert result['status'] == 'writeback_pending' and result['woo_sync_status'] == 'dry_run'
    assert len(fake.reads) == 1 and fake.writes == []


def test_opaque_provider_diagnostic_preserves_http_status_and_never_amount(orders, monkeypatch):
    from app.services.woocommerce_client import WooCommerceClientError
    client, *_ = orders
    fake = fake_woo(orders, monkeypatch)
    def error(order_id):
        raise WooCommerceClientError(f'Provider historical total {REVENUE}')
    fake.get_order = error
    path = '/api/orders/woocommerce/501/reconcile'
    response = request(client, 'POST', path, json={'idempotency_key': 'opaque'})
    assert private(response, 503) == {'detail': SAFE_ERROR}


@pytest.mark.parametrize('role', ['cashier', 'warehouse', 'bookkeeper'])
def test_specialists_remain_denied(orders, role):
    client, *_ = orders
    assert request(client, 'GET', '/api/orders/open', role=role).status_code == 401


def test_missing_contract_pending_slices_and_financial_files_deny_before_handlers(orders, monkeypatch):
    from dataclasses import replace
    from fastapi import Depends
    from app.api.route import InventoryAPIRoute
    from app.services.auth import require_authenticated_user
    from app.services import route_policy
    client, *_ = orders
    missing = ('GET', '/api/orders/open')
    monkeypatch.setitem(route_policy.ROUTE_POLICIES, missing, replace(route_policy.ROUTE_POLICIES[missing], restricted_tree=None))
    pending = [('GET', '/api/items/{item_id}/history'),
        ('GET', '/api/items/import/previews/{preview_id}'), missing]
    files = [('GET', '/api/orders/open/export'), ('GET', '/api/orders/completed/export'), ('GET', '/api/reports/sku-orders/export')]
    calls = []
    for method, template in pending + files:
        route = InventoryAPIRoute(template, lambda: calls.append(True) or {'private': REVENUE}, methods=[method],
            dependencies=[Depends(route_policy.authorize_inventory_route), Depends(require_authenticated_user)], dependency_overrides_provider=client.app)
        client.app.router.routes.insert(0, route)
        path = template.replace('{item_id}', '1').replace('{preview_id}', '1').replace('{view_id}', '1')
        try:
            private(request(client, method, path), 403)
            if (method, template) in files:
                private(request(client, method, path, caps=inventory_capabilities(inventoryExport=False)), 403)
        finally: client.app.router.routes.remove(route)
    assert calls == []


def test_real_standalone_and_finance_order_bytes_unchanged(orders):
    client, order_id, *_ = orders
    for path in [f'/api/orders/{order_id}', f'/api/orders/{order_id}/workflow', '/api/orders/open', '/api/orders/999']:
        ordinary = request(client, 'GET', path, finance=True)
        client.test_settings.opentin_os_mode = False; client.app.state.inventory_os_mode = False
        try:
            standalone = client.get(path, headers={'Accept-Encoding': 'identity'})
            assert standalone.status_code == ordinary.status_code and standalone.content == ordinary.content
        finally:
            client.test_settings.opentin_os_mode = True; client.app.state.inventory_os_mode = True


def test_real_validation_and_idempotency_error_statuses(orders):
    client, order_id, *_ = orders
    for method, path, payload in [('GET', '/api/orders/open?page=0', None),
        ('POST', f'/api/orders/{order_id}/lines', {'inventory_item_id': True, 'quantity': 'bad', 'idempotency_key': 'invalid'}),
        ('POST', '/api/orders/completed/bulk/record-picked', {'order_ids': [], 'idempotency_key': 'invalid'})]:
        response = request(client, method, path, **({'json': payload} if payload is not None else {}))
        assert private(response, 422) == {'detail': SAFE_ERROR}
    path = f'/api/orders/{order_id}/notes'
    payload = {'note': 'Invented note', 'idempotency_key': 'reused'}
    assert request(client, 'POST', path, json=payload).status_code == 201
    conflict = request(client, 'POST', path, json={**payload, 'note': 'Different note'})
    assert private(conflict, 409) == {'detail': 'Idempotency key was already used with a different request.'}


def test_query_aliases_use_public_identity_and_never_historical_amounts(orders):
    client, order_id, *_ = orders
    for query in ['search=Invented', 'customer=Invented', 'containing_item=B2-A', 'order_number=SYNTHETIC-501', 'warehouse=Main%20Warehouse']:
        assert no_money(request(client, 'GET', '/api/orders/open?' + query))['total'] == 1
    for query in ['search=' + str(REVENUE), 'containing_item=' + str(LINE_PRICE)]:
        assert no_money(request(client, 'GET', '/api/orders/open?' + query))['total'] == 0
    # No queue handler supports amount sort/filter controls. Extra query keys
    # are ignored by FastAPI rather than creating a new monetary search path.
    assert request(client, 'GET', '/api/orders/open?sort=total&total=' + str(REVENUE)).content == request(client, 'GET', '/api/orders/open').content
    with Session(client.test_engine) as db:
        order = db.get(Order, order_id); order.local_status = order.woo_status = 'completed'; db.commit()
    for query in ['search=Invented', 'sku=B2-A', 'barcode=FIXTURE-BAR', 'woo_order_number=SYNTHETIC-501', 'customer_email=fixture@example.invalid']:
        assert no_money(request(client, 'GET', '/api/orders/completed?' + query))['total'] == 1
    assert no_money(request(client, 'GET', '/api/orders/completed?search=' + str(REVENUE)))['total'] == 0


@pytest.mark.parametrize('variant', ['shortage', 'unmatched', 'conflict', 'unavailable'])
def test_allocation_evaluation_known_variants_keep_quantities_and_omit_opaque_messages(orders, variant):
    client, order_id, line_id, items, _ = orders
    with Session(client.test_engine) as db:
        line = db.get(OrderItem, line_id)
        if variant == 'shortage': line.quantity_ordered = 20
        if variant == 'unmatched': line.matched_status = 'unmatched'; line.inventory_item_id = None
        if variant == 'conflict': line.allocation_exception_reason = 'woo_quantity_below_allocated'
        if variant == 'unavailable': line.inventory_item_id = items[1]
        db.commit()
    response = request(client, 'POST', f'/api/orders/{order_id}/auto-allocate/preview')
    result = no_money(response)
    evaluation = result['workflow']
    key = {'shortage': 'shortage_lines', 'unmatched': 'unmatched_lines', 'conflict': 'conflict_lines', 'unavailable': 'unavailable_lines'}[variant]
    assert evaluation[key][0]['order_line_id'] == line_id
    if variant == 'shortage':
        assert evaluation[key][0]['shortage_quantity'] == 8 and evaluation[key][0]['available_quantity'] == 12
    assert result['status'] == 'exception'
    assert 'message' not in evaluation[key][0]


def test_nested_unknown_fields_drop_and_malformed_known_full_objects_fail(orders):
    from app.services.order_contracts import DETAIL, COMPLETION_PREVIEW, EVALUATION, HISTORY
    from app.services.response_contracts import project_tree
    client, order_id, *_ = orders
    full = request(client, 'GET', f'/api/orders/{order_id}', finance=True).json()
    full['unknown'] = {'cost': REVENUE}; full['lines'][0]['unknown'] = {'tax': TAX}
    full['internal_notes'] = [{'id': 1, 'order_id': order_id, 'note': 'Local operational input', 'note_type': 'manual',
        'created_by': 'Fixture', 'created_at': '2026-07-01', 'updated_at': '2026-07-01', 'amount': REVENUE}]
    result = project_tree(full, DETAIL)
    assert 'unknown' not in result and 'unknown' not in result['lines'][0] and 'amount' not in result['internal_notes'][0]
    for bad in [True, {'wrong': TAX}, None]:
        malformed = deepcopy(full); malformed['lines'][0]['quantity_ordered'] = bad
        with pytest.raises(ValueError): project_tree(malformed, DETAIL)
    preview = request(client, 'POST', f'/api/orders/{order_id}/complete/preview', finance=True, json={'completion_mode': 'complete'}).json()
    preview['workflow']['order']['lines'][0]['id'] = True
    with pytest.raises(ValueError): project_tree(preview, COMPLETION_PREVIEW)
    evaluation = request(client, 'GET', f'/api/orders/{order_id}/workflow', finance=True).json()['allocation_evaluation']
    evaluation['allocation_plan'][0]['quantity'] = True
    with pytest.raises(ValueError): project_tree(evaluation, EVALUATION)
    history = request(client, 'GET', '/api/orders/history', finance=True).json()
    history['pagination']['picks']['total'] = True
    with pytest.raises(ValueError): project_tree(history, HISTORY)


@pytest.mark.parametrize('diagnostic', ['opaque', 'known-prefix-with-opaque-suffix', 'mapping-suffix', 'cancellation-suffix', 'allocation-suffix'])
def test_actual_delegated_pick_unknown_database_error_is_neutralized(orders, monkeypatch, diagnostic):
    from sqlalchemy import event
    client, order_id, *_ = orders
    fake = fake_woo(orders, monkeypatch, 'completed')
    with Session(client.test_engine) as db:
        order = db.get(Order, order_id)
        order.woo_status = order.local_status = 'completed'; order.completion_status = 'completed_without_picking'
        order.completed_without_picking = True; db.commit()
    sentinel = f'opaque delegated database historical amount {REVENUE}'
    if diagnostic == 'known-prefix-with-opaque-suffix':
        sentinel = f'WooCommerce did not return order 501 during live validation. Historical amount {REVENUE}'
    elif diagnostic == 'mapping-suffix':
        sentinel = f'Item B2-A cannot sync stock to WooCommerce: woo_mapping_missing: item has no Woo Product ID. Historical amount {REVENUE}'
    elif diagnostic == 'cancellation-suffix':
        sentinel = f'Cancellation could not restore picked stock. Order SYNTHETIC-501 is completed and cannot be unpicked. Historical amount {REVENUE}'
    elif diagnostic == 'allocation-suffix':
        sentinel = f'unmatched_line, shortage Historical amount {REVENUE}'
    def fail_pick_insert(conn, cursor, statement, parameters, context, executemany):
        if statement.startswith('INSERT INTO picks '): raise RuntimeError(sentinel)
    event.listen(client.test_engine, 'before_cursor_execute', fail_pick_insert)
    path = '/api/orders/completed/bulk/record-picked'
    payload = {'order_ids': [order_id], 'idempotency_key': 'delegated-error'}
    try:
        full = request(client, 'POST', path, finance=True, json=payload)
        assert full.status_code == 200 and sentinel in full.text
        before = persisted(client)
        result = no_money(request(client, 'POST', path, json=payload))
        assert result['status'] == 'rejected' and result['failed_count'] == 1
        assert result['errors'] == ['Some orders could not be processed. Retry or request review.']
        assert 'message' not in result['results'][0]
        assert persisted(client) == before and fake.writes == []
    finally: event.remove(client.test_engine, 'before_cursor_execute', fail_pick_insert)


def test_order_history_fulfillment_summary_and_public_catalogue_prices(orders):
    client, order_id, _, items, _ = orders
    for item_id, price in zip(items, [17.45, 0]):
        row = no_money(request(client, 'GET', f'/api/items/{item_id}'))
        assert row['Sales Price'] == price
    request(client, 'POST', f'/api/orders/{order_id}/auto-allocate/commit', finance=True)
    picked = request(client, 'POST', '/api/picks/commit', finance=True, json={'order_ids': [order_id], 'idempotency_key': 'history-pick'})
    assert picked.status_code == 200
    fulfilled = request(client, 'POST', '/api/fulfillments/commit', finance=True, json={'order_ids': [order_id], 'idempotency_key': 'history-fulfill'})
    assert fulfilled.status_code == 200, fulfilled.text
    before = persisted(client)
    full = request(client, 'GET', '/api/orders/history', finance=True)
    response = request(client, 'GET', '/api/orders/history')
    result = no_money(response)
    assert result == full.json() and result['total'] == 3
    assert result['fulfillments'][0]['total_quantity_fulfilled'] == 2
    exact(response, full.json())
    assert request(client, 'GET', '/api/orders/history').content == response.content
    assert persisted(client) == before


@pytest.mark.parametrize('role', ['owner', 'staff'])
def test_recovery_completion_keeps_known_operational_explanation(orders, role):
    client, order_id, *_ = orders
    with Session(client.test_engine) as db:
        order = db.get(Order, order_id)
        order.woo_status = 'completed'
        order.local_status = 'open'
        order.completion_status = 'picking_recovery'
        order.completed_without_picking = True
        db.commit()
    path = f'/api/orders/{order_id}/complete/commit'
    payload = {'completion_mode': 'complete', 'reason': 'Fixture recovery check.', 'queue_woo_status_update': False}
    before = persisted(client)
    ordinary = request(client, 'POST', path, finance=True, role=role, json=payload)
    assert ordinary.status_code == 400, ordinary.text
    assert ordinary.json() == {'detail': 'A recovery order must be fully picked before it can be completed.'}
    restricted = request(client, 'POST', path, role=role, json=payload)
    assert private(restricted, 400) == ordinary.json()
    assert restricted.content == ordinary.content
    assert persisted(client) == before


def test_missing_remote_order_keeps_safe_bulk_validation_detail(orders, monkeypatch):
    client, order_id, *_ = orders
    fake = fake_woo(orders, monkeypatch, 'completed')
    def missing_orders(order_ids):
        fake.reads.append(list(order_ids))
        return []
    fake.get_orders = missing_orders
    with Session(client.test_engine) as db:
        order = db.get(Order, order_id)
        order.woo_status = order.local_status = 'completed'
        order.completion_status = 'completed_without_picking'
        order.completed_without_picking = True
        db.commit()
    path = '/api/orders/completed/bulk/record-picked'
    payload = {'order_ids': [order_id], 'idempotency_key': 'missing-remote-order'}
    finance = request(client, 'POST', path, finance=True, json=payload)
    assert finance.status_code == 200, finance.text
    assert finance.json()['errors'] == [f'Order {order_id}: WooCommerce did not return order 501 during live validation.']
    before = persisted(client)
    response = request(client, 'POST', path, json=payload)
    actual = private(response)
    assert actual['status'] == 'rejected' and actual['failed_count'] == 1
    assert fake.writes == [] and fake.reads == [[501], [501]]
    assert persisted(client) == before
    assert 'message' not in actual['results'][0]
    assert actual['errors'] == finance.json()['errors']
    assert request(client, 'POST', path, finance=True, json=payload).content == finance.content


def test_bulk_preserves_real_post_preview_pick_quantity_guard(orders, monkeypatch):
    from sqlalchemy import event
    from app.models.picks import Pick
    client, order_id, line_id, *_ = orders
    fake = fake_woo(orders, monkeypatch, 'completed')
    with Session(client.test_engine) as db:
        order = db.get(Order, order_id)
        order.woo_status = order.local_status = 'completed'
        order.completion_status = 'completed_without_picking'
        order.completed_without_picking = True
        db.commit()
    # Model a local state change after preview; the canonical commit guard
    # generates the explanation and performs its normal transaction rollback.
    def change_quantity_before_pick_flush(db, context, instances):
        if any(isinstance(row, Pick) for row in db.new):
            db.get(OrderItem, line_id).quantity_allocated = 0
    event.listen(Session, 'before_flush', change_quantity_before_pick_flush)
    path = '/api/orders/completed/bulk/record-picked'
    payload = {'order_ids': [order_id], 'idempotency_key': 'post-preview-guard'}
    try:
        finance = request(client, 'POST', path, finance=True, json=payload)
        assert finance.status_code == 200, finance.text
        assert finance.json()['errors'] == [f'Order {order_id}: Order line {line_id} is no longer valid for picking.']
        before = persisted(client)
        response = request(client, 'POST', path, json=payload)
        actual = private(response)
        assert actual['status'] == 'rejected' and actual['failed_count'] == 1
        assert fake.writes == [] and persisted(client) == before
        assert 'message' not in actual['results'][0]
        assert actual['errors'] == finance.json()['errors']
    finally: event.remove(Session, 'before_flush', change_quantity_before_pick_flush)


@pytest.mark.parametrize('variant,reason', [
    ('unmatched', 'unmatched_line'),
    ('conflict', 'conflict_line'),
    ('mixed', 'unmatched_line, no_location_stock'),
])
def test_allocation_commit_preserves_real_exception_reasons(orders, variant, reason):
    client, order_id, line_id, items, _ = orders
    with Session(client.test_engine) as db:
        line = db.get(OrderItem, line_id)
        line.matched_status = 'conflict' if variant == 'conflict' else 'unmatched'
        if variant != 'conflict':
            line.inventory_item_id = None
        if variant == 'mixed':
            order = db.get(Order, order_id)
            order.items.append(OrderItem(inventory_item_id=items[1], line_number=2,
                sku='B2-B', name='Invented unavailable product', quantity_ordered=1,
                ordered_qty=1, matched_status='matched'))
        db.commit()
    path = f'/api/orders/{order_id}/auto-allocate/commit'
    full = request(client, 'POST', path, finance=True)
    assert full.status_code == 200, full.text
    assert full.json()['status'] == 'exception'
    assert full.json()['message'] == reason and full.json()['errors'] == [reason]
    before = persisted(client)
    amounts = select(Order.subtotal, Order.discount_total, Order.shipping_total, Order.tax_total, Order.total).where(Order.id == order_id)
    line_values = select(*(column for column in OrderItem.__table__.c if column.name != 'updated_at')).where(OrderItem.order_id == order_id).order_by(OrderItem.id)
    with Session(client.test_engine) as db:
        financial_before = db.execute(amounts).one()
        lines_before = db.execute(line_values).all()
    response = request(client, 'POST', path)
    result = private(response)
    assert result['status'] == 'exception'
    assert result['message'] == reason and result['errors'] == [reason]
    # Repeated commits update canonical order/workflow, line timestamp and metrics.
    after = persisted(client)
    assert {k: v for k, v in after.items() if k not in {'orders', 'order_items', 'metric_versions'}} == {k: v for k, v in before.items() if k not in {'orders', 'order_items', 'metric_versions'}}
    with Session(client.test_engine) as db:
        assert db.execute(amounts).one() == financial_before
        assert db.execute(line_values).all() == lines_before


@pytest.mark.parametrize('finance', [True, False])
@pytest.mark.parametrize('variant,reason,status', [
    ('shortage', 'shortage', 'partially_allocated'),
    ('all-conflict', 'unmatched_line, conflict_line, shortage, no_location_stock', 'partially_allocated'),
    ('all-woo-conflict', 'unmatched_line, woo_quantity_below_allocated, shortage, no_location_stock', 'partially_allocated'),
    ('skipped', 'not_active_processing', 'skipped'),
])
def test_allocation_commit_full_codes_partial_and_skipped(orders, finance, variant, reason, status):
    client, order_id, line_id, items, _ = orders
    with Session(client.test_engine) as db:
        order = db.get(Order, order_id)
        line = db.get(OrderItem, line_id)
        if variant == 'skipped':
            order.woo_status = order.local_status = order.completion_status = 'completed'
        elif variant == 'shortage':
            line.quantity_ordered = line.ordered_qty = 20
        else:
            line.matched_status = 'unmatched'
            line.inventory_item_id = None
            order.items.extend([
                OrderItem(inventory_item_id=items[0], line_number=2, sku='B2-A', quantity_ordered=1, ordered_qty=1,
                    matched_status='conflict' if variant == 'all-conflict' else 'matched',
                    allocation_exception_reason=None if variant == 'all-conflict' else 'woo_quantity_below_allocated'),
                OrderItem(inventory_item_id=items[0], line_number=3, sku='B2-A', quantity_ordered=20, ordered_qty=20, matched_status='matched'),
                OrderItem(inventory_item_id=items[1], line_number=4, sku='B2-B', quantity_ordered=1, ordered_qty=1, matched_status='matched'),
            ])
        db.commit()
    response = request(client, 'POST', f'/api/orders/{order_id}/auto-allocate/commit', finance=finance)
    if variant != 'skipped':
        with Session(client.test_engine) as db:
            assert sum(float(x.quantity_allocated) for x in db.get(Order, order_id).items) == 12
    result = private(response)
    assert result['status'] == status and result['message'] == reason and result['errors'] == [reason]
    if variant == 'skipped':
        assert result['workflow'] is None


@pytest.mark.parametrize('remote_status,prefix', [
    ('cancelled', 'OpenTin could not restore picked stock before closing this WooCommerce order. '),
    ('processing', 'Cancellation could not restore picked stock. '),
])
def test_cancellation_keeps_current_wrapped_unpick_business_detail(orders, monkeypatch, remote_status, prefix):
    client, order_id, *_ = orders
    assert request(client, 'POST', f'/api/orders/{order_id}/auto-allocate/commit', finance=True).status_code == 200
    picked = request(client, 'POST', '/api/picks/commit', finance=True,
        json={'order_ids': [order_id], 'idempotency_key': 'spec-cancel-pick'})
    assert picked.status_code == 200 and picked.json()['status'] == 'posted', picked.text
    completed = request(client, 'POST', f'/api/orders/{order_id}/complete/commit', finance=True,
        json={'completion_mode': 'complete_picked', 'queue_woo_status_update': False})
    assert completed.status_code == 200 and completed.json()['status'] == 'completed', completed.text
    fake = fake_woo(orders, monkeypatch, remote_status)
    path = '/api/orders/woocommerce/501/status'
    payload = {'target_status': 'cancelled', 'reason': 'Invented cancellation review.', 'idempotency_key': 'spec-cancel-detail'}
    full = request(client, 'POST', path, finance=True, json=payload)
    assert full.status_code == 409, full.text
    number = 'SYNTHETIC-501' if remote_status == 'cancelled' else '1001'
    expected = prefix + f'Order {number} is not an active processing order and cannot be unpicked. Order {number} is completed and cannot be unpicked.'
    assert full.json() == {'detail': expected}, full.text
    before = persisted(client)
    response = request(client, 'POST', path, json=payload)
    assert fake.writes == []
    # Processing reconciliation commits ordinary sync metadata before the guard.
    # Only the already-cancelled branch is a non-mutating failed action.
    if remote_status == 'cancelled':
        assert persisted(client) == before
    assert private(response, 409) == full.json()


@pytest.mark.parametrize('sku', ['B2-A', None, 'Crème tin\n箱'])
def test_record_picked_keeps_wrapped_local_mapping_validation_detail(orders, monkeypatch, sku):
    client, order_id, _, items, _ = orders
    fake = fake_woo(orders, monkeypatch, 'completed')
    with Session(client.test_engine) as db:
        order = db.get(Order, order_id)
        order.woo_status = order.local_status = 'completed'
        order.completion_status = 'completed_without_picking'
        order.completed_without_picking = True
        db.get(InventoryItem, items[0]).woo_product_id = None
        db.get(InventoryItem, items[0]).sku = sku
        db.commit()
    path = '/api/orders/completed/bulk/record-picked'
    payload = {'order_ids': [order_id], 'idempotency_key': 'spec-mapping-wrapper'}
    full = request(client, 'POST', path, finance=True, json=payload)
    assert full.status_code == 200, full.text
    expected = [f'Order {order_id}: Item {sku or items[0]} cannot sync stock to WooCommerce: woo_mapping_missing: item has no Woo Product ID.']
    assert full.json()['errors'] == expected
    before = persisted(client)
    response = request(client, 'POST', path, json=payload)
    actual = private(response)
    assert actual['status'] == 'rejected' and actual['failed_count'] == 1
    assert fake.writes == [] and persisted(client) == before
    assert 'message' not in actual['results'][0]
    assert actual['errors'] == expected


@pytest.mark.parametrize('target_status', ['completed', 'cancelled'])
@pytest.mark.parametrize('queue_state', ['sending', 'cancelled'])
def test_status_retry_keeps_current_queue_state_message(orders, monkeypatch, queue_state, target_status):
    client, order_id, *_ = orders
    fake = fake_woo(orders, monkeypatch, 'processing')
    path = '/api/orders/woocommerce/501/status'
    payload = {'target_status': target_status, 'reason': 'Invented pending status.', 'idempotency_key': 'spec-sending-state'}
    started = request(client, 'POST', path, finance=True, json=payload)
    assert started.status_code == 200 and started.json()['woo_sync_status'] == 'dry_run', started.text
    # send_queue_item persists sending before a bounded provider call; a retry
    # can observe that ordinary current worker state without changing the service.
    with Session(client.test_engine) as db:
        row = db.scalars(select(WooWritebackQueue).where(WooWritebackQueue.idempotency_key == payload['idempotency_key'])).one()
        row.status = queue_state
        db.commit()
    full = request(client, 'POST', path, finance=True, json=payload)
    assert full.status_code == 200, full.text
    expected = (f'Local workflow was saved, but WooCommerce status is still processing. Writeback status: {queue_state}.'
        if target_status == 'completed' else f'Cancellation is pending in OpenTin because WooCommerce writeback status is {queue_state}. Remaining allocation stays reserved until WooCommerce confirms cancellation.')
    assert full.json()['message'] == expected and full.json()['woo_sync_status'] == queue_state
    response = request(client, 'POST', path, json=payload)
    assert fake.writes == []
    actual = private(response)
    assert actual['status'] == 'writeback_pending'
    assert actual['woo_sync_status'] == queue_state and actual['message'] == expected


def test_allocation_reason_complete_source_language_and_unknown_codes():
    from itertools import product
    from app.services.order_workflow import AllocationEvaluation, allocation_exception_reason
    from app.services.order_contracts import ALLOCATION_PREVIEW, ERRORS, OPERATIONAL_MESSAGE
    from app.services.response_contracts import project_tree
    observed = set()
    for unmatched, conflict, shortage, unavailable in product([False, True], [None, 'conflict_line', 'woo_quantity_below_allocated'], [False, True], [False, True]):
        evaluation = AllocationEvaluation(order_id=1, can_fully_allocate=False, can_partially_allocate=False,
            unmatched_lines=[{}] if unmatched else [],
            conflict_lines=[{'reason': conflict}] if conflict else [],
            shortage_lines=[{}] if shortage else [], unavailable_lines=[{}] if unavailable else [])
        reason = allocation_exception_reason(evaluation)
        expected = ', '.join(code for code in ('unmatched_line' if unmatched else None, conflict, 'shortage' if shortage else None, 'no_location_stock' if unavailable else None) if code) or 'allocation_exception'
        assert reason == expected
        observed.add(reason)
        body = {'order_id': 1, 'status': 'exception', 'message': reason, 'warnings': [], 'errors': [reason], 'workflow': None}
        result = project_tree(body, ALLOCATION_PREVIEW)
        assert result['message'] == reason and result['errors'] == [reason]
    assert len(observed) == 24  # 23 nonempty outcomes and the defensive fallback.
    for unknown in ['future_code', 'shortage, unmatched_line', 'conflict_line, woo_quantity_below_allocated', 'unmatched_line, shortage private 7643.21']:
        with pytest.raises(ValueError): project_tree(unknown, OPERATIONAL_MESSAGE)
        assert project_tree([unknown], ERRORS) == ['Some orders could not be processed. Retry or request review.']


def test_pending_prose_finite_phase_states_and_unknown_statuses():
    from app.services.order_contracts import OPERATIONAL_MESSAGE
    from app.services.response_contracts import project_tree
    for state in ['pending', 'approved', 'sending', 'dry_run', 'failed', 'cancelled', 'queued', 'blocked', 'pending_approval', 'skipped', 'disabled']:
        for message in [f'Local workflow was saved, but WooCommerce status is still processing. Writeback status: {state}.',
            f'Cancellation is pending in OpenTin because WooCommerce writeback status is {state}. Remaining allocation stays reserved until WooCommerce confirms cancellation.']:
            assert project_tree(message, OPERATIONAL_MESSAGE) == message
    for state in ['sent', 'provider-private-7643.21', 'sending. Historical amount 7643.21']:
        with pytest.raises(ValueError):
            project_tree(f'Local workflow was saved, but WooCommerce status is still processing. Writeback status: {state}.', OPERATIONAL_MESSAGE)


def test_cancellation_list_public_identities_and_bounded_opaque_suffix_rejection():
    import subprocess
    import sys
    from app.services.order_contracts import OPERATIONAL_MESSAGE
    from app.services.response_contracts import project_tree
    prefixes = ['OpenTin could not restore picked stock before closing this WooCommerce order. ', 'Cancellation could not restore picked stock. ']
    for identity in ['SYNTHETIC-501', 'Crème tin 箱', '123 was not found. public identity']:
        for prefix in prefixes:
            text = prefix + f'Order {identity} is completed and cannot be unpicked. Pick line 9 exceeds the order line\'s current picked quantity.'
            assert project_tree(text, OPERATIONAL_MESSAGE) == text
    for prefix in prefixes:
        assert project_tree(prefix + 'Order 999 was not found.', OPERATIONAL_MESSAGE) == prefix + 'Order 999 was not found.'
    # The deadline covers match work after imports, not process startup. The
    # generous outer timeout controls only this owned isolated probe process.
    code = '''import json, signal, time
from app.services.order_contracts import OPERATIONAL_MESSAGE
from app.services.response_contracts import project_tree
def deadline(signum, frame):
    raise TimeoutError("match work exceeded its bound")
alarm = hasattr(signal, "SIGALRM")  # Windows: no SIGALRM; match_seconds is asserted instead
if alarm: signal.signal(signal.SIGALRM, deadline)
text = "Cancellation could not restore picked stock. " + ("Order X is completed and cannot be unpicked. " * 100) + "opaque suffix"
result = {"rejected": False, "timed_out": False}
started = time.monotonic()
if alarm: signal.setitimer(signal.ITIMER_REAL, 1)
try:
    project_tree(text, OPERATIONAL_MESSAGE)
except ValueError:
    result["rejected"] = True
except TimeoutError:
    result["timed_out"] = True
finally:
    if alarm: signal.setitimer(signal.ITIMER_REAL, 0)
result["match_seconds"] = time.monotonic() - started
print(json.dumps(result))
'''
    completed = subprocess.run([sys.executable, '-c', code], capture_output=True, text=True, timeout=10)
    assert completed.returncode == 0, completed.stderr
    result = json.loads(completed.stdout)
    assert result['rejected'] and not result['timed_out'], result
    assert result['match_seconds'] < 1, result
