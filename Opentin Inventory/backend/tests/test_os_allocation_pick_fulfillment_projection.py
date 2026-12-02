"""Quantity workflow contracts through real signed requests and disposable ORM data."""
from copy import deepcopy

import os
import pytest
from sqlalchemy import event, select
from sqlalchemy.orm import Session

from app.api.route import SAFE_ERROR
from app.models.inventory import InventoryItem, InventoryItemLocation
from app.models.orders import Order, OrderItem
from tests.test_os_auth import inventory_capabilities, os_client  # noqa: F401
from tests.test_os_catalogue_stock_projection import catalogue, persisted, private  # noqa: F401
from tests.test_os_orders_projection import orders, request, exact, REVENUE, LINE_PRICE, TAX  # noqa: F401


@pytest.fixture(autouse=True)
def no_provider_transport(monkeypatch):
    import httpx
    import socket
    def blocked(*args, **kwargs): pytest.fail('Provider/network transport must remain disabled.')
    monkeypatch.setattr(httpx.HTTPTransport, 'handle_request', blocked)
    # Windows asyncio builds its internal socketpair with a loopback connect; only that stays allowed there.
    original_connect, original_connect_ex = socket.socket.connect, socket.socket.connect_ex
    def loopback_only(original):
        def connect(self, address, *rest):
            if os.name == 'nt' and isinstance(address, tuple) and address[0] in ('127.0.0.1', '::1'):
                return original(self, address, *rest)
            return blocked()
        return connect
    monkeypatch.setattr(socket.socket, 'connect', loopback_only(original_connect))
    monkeypatch.setattr(socket.socket, 'connect_ex', loopback_only(original_connect_ex))


def operational(response, status=200):
    result = private(response, status)
    for amount in (REVENUE, LINE_PRICE, TAX):
        assert str(amount).encode() not in response.content
    return result


def stock(client, item_id):
    with Session(client.test_engine) as db:
        item = db.get(InventoryItem, item_id)
        return tuple(float(getattr(item, key)) for key in ('in_stock', 'allocated', 'sellable'))


def allocate(client, order_id, *, finance=True):
    response = request(client, 'POST', '/api/allocations/commit', finance=finance,
        json={'order_ids': [order_id], 'idempotency_key': 'fixture-allocation'})
    assert response.status_code == 200 and response.json()['status'] == 'posted', response.text
    return response


def pick(client, order_id, *, finance=True):
    response = request(client, 'POST', '/api/picks/commit', finance=finance,
        json={'order_ids': [order_id], 'idempotency_key': 'fixture-pick'})
    assert response.status_code == 200 and response.json()['status'] == 'posted', response.text
    return response


@pytest.mark.parametrize('role', ['owner', 'staff'])
@pytest.mark.parametrize('family', ['allocations', 'picks', 'fulfillments'])
def test_empty_lists_previews_and_rejected_commits_are_operational(orders, role, family):
    client, *_ = orders
    path = '/api/' + family
    before = persisted(client)
    full = request(client, 'GET', path, finance=True)
    response = request(client, 'GET', path, role=role)
    result = operational(response)
    assert result == full.json() and result[family] == [] and result['total'] == 0
    exact(response, full.json())
    preview_payload = {'order_ids': [999]}
    full = request(client, 'POST', path + '/preview', finance=True, json=preview_payload)
    response = request(client, 'POST', path + '/preview', role=role, json=preview_payload)
    assert operational(response) == full.json()
    assert full.json()['preview_orders'] == [] and full.json()['total_orders'] == 0
    assert persisted(client) == before
    payload = {**preview_payload, 'idempotency_key': 'empty-' + family}
    full = request(client, 'POST', path + '/commit', finance=True, json=payload)
    assert full.json()['status'] == 'rejected'
    saved = persisted(client)
    response = request(client, 'POST', path + '/commit', role=role, json=payload)
    assert operational(response) == full.json()
    assert full.json()['errors'] == ['No order lines are eligible for ' + {'allocations': 'allocation', 'picks': 'picking', 'fulfillments': 'fulfillment'}[family] + '.']
    assert request(client, 'POST', path + '/commit', finance=True, json=payload).content == full.content
    assert persisted(client) == saved


@pytest.mark.parametrize('role', ['owner', 'staff'])
def test_allocation_pick_fulfillment_once_and_current_request_proof_replay(orders, role):
    client, order_id, line_id, items, location = orders
    assert stock(client, items[0]) == (12, 0, 12)
    for family, verb, expected_stock in [('allocations', 'allocate', (12, 2, 10)),
            ('picks', 'pick', (10, 0, 10)), ('fulfillments', 'fulfill', (10, 0, 10))]:
        path = '/api/' + family
        payload = {'order_ids': [order_id], 'idempotency_key': 'lifecycle-' + family}
        full_preview = request(client, 'POST', path + '/preview', finance=True, json=payload)
        before = persisted(client)
        response = request(client, 'POST', path + '/preview', role=role, json=payload)
        preview = operational(response)
        assert preview == full_preview.json() and preview['total_quantity_to_' + verb] == 2
        assert preview['preview_orders'][0]['lines'][0]['order_line_id'] == line_id
        assert persisted(client) == before
        full = request(client, 'POST', path + '/commit', finance=True, json=payload)
        assert full.status_code == 200 and full.json()['status'] == 'posted', full.text
        assert stock(client, items[0]) == expected_stock
        saved = persisted(client)
        response = request(client, 'POST', path + '/commit', role=role, json=payload)
        assert operational(response) == full.json(); exact(response, full.json())
        assert request(client, 'POST', path + '/commit', finance=True, json=payload).content == full.content
        assert persisted(client) == saved
        record_id = full.json()[{'allocations': 'allocation_id', 'picks': 'pick_id', 'fulfillments': 'fulfillment_id'}[family]]
        for target in [path, path + '/' + str(record_id)]:
            ordinary = request(client, 'GET', target, finance=True)
            response = request(client, 'GET', target, role=role)
            assert operational(response) == ordinary.json(); exact(response, ordinary.json())
            assert request(client, 'GET', target, finance=True).content == ordinary.content
        assert persisted(client) == saved
    detail = operational(request(client, 'GET', '/api/fulfillments/' + str(record_id)))
    line = detail['lines'][0]
    assert line['inventory_item_location_id'] == location
    assert line['in_stock_before'] == line['in_stock_after'] == 10
    assert line['allocated_before'] == line['allocated_after'] == 0
    assert line['sellable_before'] == line['sellable_after'] == 10
    assert line['quantity_to_fulfill'] == line['quantity_fulfilled_after'] == 2


def test_exceptions_both_views_and_fifo_auto_allocation(orders):
    client, order_id, line_id, items, _ = orders
    for view in ['orders', 'items']:
        path = '/api/allocations/exceptions?view=' + view + '&page_size=1'
        full = request(client, 'GET', path, finance=True)
        before = persisted(client)
        response = request(client, 'GET', path)
        result = operational(response)
        assert result == full.json(); exact(response, full.json())
        assert result['total_orders'] == result['total_lines'] == result['total_item_groups'] == 1
        assert result['total_quantity_unallocated'] == 2 and result['warehouses'] == ['Fixture Warehouse']
        row = result['lines'][0] if view == 'orders' else result['item_groups'][0]
        assert row['item_id'] == items[0] and row['exception_reason'] == 'available_to_allocate'
        assert persisted(client) == before
    result = operational(request(client, 'POST', '/api/allocations/auto/commit'))
    assert result['status'] == 'completed' and result['allocated_orders'] == 1
    assert result['total_quantity_allocated'] == 2 and len(result['allocation_ids']) == 1
    assert stock(client, items[0]) == (12, 2, 10)


@pytest.mark.parametrize('role', ['owner', 'staff'])
def test_scanner_contacts_null_rejections_valid_commit_and_existing_key(orders, role):
    client, order_id, line_id, items, location = orders
    allocate(client, order_id)
    path = f'/api/picks/orders/{order_id}'
    full = request(client, 'GET', path + '/scanner', finance=True)
    before = persisted(client)
    result = operational(request(client, 'GET', path + '/scanner', role=role))
    assert result == full.json() and result['customer_email'] == 'fixture@example.invalid'
    assert result['lines'][0]['inventory_item_location_id'] == location and result['total_allocated_quantity'] == 2
    payload = {'sku_or_barcode': 'FIXTURE-BAR', 'quantity': 2, 'idempotency_key': 'scan-full'}
    preview = operational(request(client, 'POST', path + '/scan/preview', role=role, json=payload))
    assert preview['status'] == 'valid' and preview['matched_line']['order_line_id'] == line_id
    assert preview['proposed_picked_quantity'] == 2 and preview['commit'] is None
    assert persisted(client) == before
    full = request(client, 'POST', path + '/scan/commit', finance=True, json=payload)
    assert full.status_code == 200 and full.json()['commit']['status'] == 'posted', full.text
    assert stock(client, items[0]) == (10, 0, 10)
    saved = persisted(client)
    response = request(client, 'POST', path + '/scan/commit', role=role, json=payload)
    result = operational(response)
    assert result == full.json() and result['matched_line']['remaining_to_pick'] == 0
    assert request(client, 'POST', path + '/scan/commit', finance=True, json=payload).content == full.content
    assert persisted(client) == saved
    rejected = operational(request(client, 'POST', path + '/scan/commit', json={**payload, 'idempotency_key': 'new-scan'}))
    assert rejected['status'] == 'rejected' and rejected['warnings'] == ['This item is already fully picked.']
    assert rejected['commit'] is None and rejected['proposed_picked_quantity'] is None
    changed = request(client, 'POST', path + '/scan/commit', json={**payload, 'quantity': 1})
    assert operational(changed, 409) == {'detail': 'Idempotency key was already used with a different scan request.'}
    assert persisted(client) == saved


@pytest.mark.parametrize('family', ['allocations', 'picks', 'fulfillments'])
def test_detail_not_found_and_actual_idempotency_http_errors(orders, family):
    client, *_ = orders
    path = '/api/' + family
    singular = {'allocations': 'Allocation', 'picks': 'Pick', 'fulfillments': 'Fulfillment'}[family]
    assert operational(request(client, 'GET', path + '/999'), 404) == {'detail': singular + ' not found'}
    response = request(client, 'POST', path + '/commit', json={'idempotency_key': ' '})
    assert operational(response, 409) == {'detail': 'A nonblank idempotency key is required for stock-changing requests.'}


@pytest.mark.parametrize('suffix', ['/scan/preview', '/scan/commit'])
@pytest.mark.parametrize('finance', [True, False])
def test_scanner_missing_order_and_selector_error(orders, suffix, finance):
    client, *_ = orders
    before = persisted(client)
    assert operational(request(client, 'GET', '/api/picks/orders/999/scanner'), 404) == {'detail': 'Order not found'}
    payload = {'sku_or_barcode': 'x', 'idempotency_key': 'missing-order'}
    response = request(client, 'POST', '/api/picks/orders/999' + suffix, finance=finance, json=payload)
    assert operational(response, 404) == {'detail': 'Order not found'}
    assert persisted(client) == before
    assert operational(request(client, 'GET', '/api/allocations/exceptions?item_id=1&unmatched_line_id=1'), 422) == {
        'detail': 'Only one allocation item-group selector may be provided'}


@pytest.mark.parametrize('family', ['allocations', 'picks', 'fulfillments'])
@pytest.mark.parametrize('variant', ['unmatched', 'conflict', 'unknown', 'ineligible', 'no-item', 'zero', 'negative', 'too-many'])
def test_real_preview_and_rejected_commit_preserve_finite_business_details(orders, family, variant):
    client, order_id, line_id, *_ = orders
    if family != 'allocations': allocate(client, order_id)
    if family == 'fulfillments': pick(client, order_id)
    with Session(client.test_engine) as db:
        line = db.get(OrderItem, line_id)
        if variant in {'unmatched', 'conflict', 'unknown'}: line.matched_status = variant
        elif variant == 'ineligible':
            line.order.local_status = line.order.woo_status = line.order.completion_status = 'completed'
            line.order.pick_status = 'not_ready'
        elif variant == 'no-item': line.inventory_item_id = None
        db.commit()
    quantity = {'zero': 0, 'negative': -1, 'too-many': 3}.get(variant, 2)
    verb = {'allocations': 'allocate', 'picks': 'pick', 'fulfillments': 'fulfill'}[family]
    path = '/api/' + family
    payload = {'lines': [{'order_line_id': line_id, 'quantity_to_' + verb: quantity}], 'idempotency_key': 'invalid-' + variant}
    before = persisted(client)
    full = request(client, 'POST', path + '/preview', finance=True, json=payload)
    result = operational(request(client, 'POST', path + '/preview', json=payload))
    assert result == full.json() and result['errors']
    assert all('Some orders' not in value for value in result['errors'])
    assert persisted(client) == before
    full = request(client, 'POST', path + '/commit', finance=True, json=payload)
    assert full.json()['status'] == 'rejected', full.text
    saved = persisted(client)
    result = operational(request(client, 'POST', path + '/commit', json=payload))
    assert result == full.json() and result['errors']
    assert persisted(client) == saved


@pytest.mark.parametrize('family', ['allocations', 'picks', 'fulfillments'])
def test_post_preview_quantity_guard_and_rollback_keep_known_explanation(orders, family):
    from app.models.allocations import Allocation
    from app.models.picks import Pick
    from app.models.fulfillments import Fulfillment
    client, order_id, line_id, *_ = orders
    if family != 'allocations': allocate(client, order_id)
    if family == 'fulfillments': pick(client, order_id)
    model = {'allocations': Allocation, 'picks': Pick, 'fulfillments': Fulfillment}[family]
    # A state change after preview reaches the existing real commit validator.
    def change_quantity(db, context, instances):
        if any(isinstance(row, model) for row in db.new):
            line = db.get(OrderItem, line_id)
            setattr(line, 'quantity_ordered' if family == 'allocations' else 'quantity_allocated', 0)
    event.listen(Session, 'before_flush', change_quantity)
    try:
        before = persisted(client)
        path = '/api/' + family + '/commit'
        payload = {'order_ids': [order_id], 'idempotency_key': 'post-preview'}
        full = request(client, 'POST', path, finance=True, json=payload)
        action = {'allocations': 'allocation', 'picks': 'picking', 'fulfillments': 'fulfillment'}[family]
        expected = [f'Order line {line_id} is no longer valid for {action}.']
        assert full.status_code == 200 and full.json()['status'] == 'error' and full.json()['errors'] == expected, full.text
        assert operational(request(client, 'POST', path, json=payload)) == full.json()
        assert persisted(client) == before
    finally: event.remove(Session, 'before_flush', change_quantity)


@pytest.mark.parametrize('family', ['allocations', 'picks', 'fulfillments'])
def test_caught_driver_diagnostic_is_neutral_without_changing_business_status(orders, family):
    client, order_id, *_ = orders
    if family != 'allocations': allocate(client, order_id)
    if family == 'fulfillments': pick(client, order_id)
    sentinel = f'opaque SQL provider financial diagnostic {REVENUE}'
    # Inject only at the disposable DB boundary; this is an opaque catch-path
    # test, not a claim that the synthetic sentence is a native business error.
    def fail_insert(connection, cursor, statement, parameters, context, executemany):
        if statement.startswith('INSERT INTO ' + family + ' '): raise RuntimeError(sentinel)
    event.listen(client.test_engine, 'before_cursor_execute', fail_insert)
    try:
        before = persisted(client)
        path = '/api/' + family + '/commit'
        payload = {'order_ids': [order_id], 'idempotency_key': 'opaque-driver'}
        full = request(client, 'POST', path, finance=True, json=payload)
        assert full.json()['status'] == 'error' and full.json()['errors'] == [sentinel]
        response = request(client, 'POST', path, json=payload)
        result = operational(response)
        expected = full.json(); expected['errors'] = ['Some orders could not be processed. Retry or request review.']
        assert result == expected and persisted(client) == before
        assert request(client, 'POST', path, finance=True, json=payload).content == full.content
    finally: event.remove(client.test_engine, 'before_cursor_execute', fail_insert)


@pytest.mark.parametrize('variant,message', [
    ('blank', 'Scan value is required.'), ('zero', 'Quantity must be greater than zero.'),
    ('not-found', 'Scanned SKU/barcode is not in this order.'),
    ('multiple', 'Scan matches multiple order lines; choose the item line manually.'),
    ('unmatched', 'Matched order line is not linked to a local item.'),
    ('over-remaining', 'Scanned quantity exceeds remaining quantity to pick.'),
    ('location-shortage', 'Scanned quantity exceeds remaining allocated location stock.'),
])
@pytest.mark.parametrize('action', ['preview', 'commit'])
def test_scan_real_rejections_and_null_shapes(orders, variant, message, action):
    client, order_id, line_id, items, location = orders
    allocate(client, order_id)
    payload = {'sku_or_barcode': 'B2-A', 'quantity': 1, 'idempotency_key': 'invalid-scan'}
    with Session(client.test_engine) as db:
        line = db.get(OrderItem, line_id)
        if variant == 'blank': payload['sku_or_barcode'] = ' '
        elif variant == 'zero': payload['quantity'] = 0
        elif variant == 'not-found': payload['sku_or_barcode'] = 'invented-missing'
        elif variant == 'multiple':
            order = db.get(Order, order_id)
            order.items.append(OrderItem(inventory_item_id=items[0], sku='B2-A',
                quantity_ordered=1, ordered_qty=1, quantity_allocated=1, matched_status='matched'))
        elif variant == 'unmatched': line.matched_status = 'unmatched'
        elif variant == 'over-remaining': payload['quantity'] = 3
        elif variant == 'location-shortage': db.get(InventoryItemLocation, location).allocated = 0
        db.commit()
    before = persisted(client)
    path = f'/api/picks/orders/{order_id}/scan/' + action
    full = request(client, 'POST', path, finance=True, json=payload)
    result = operational(request(client, 'POST', path, json=payload))
    assert result == full.json() and result['errors'] == [message]
    assert result['commit'] is None and result['proposed_picked_quantity'] is None
    assert (result['matched_line'] is None) == (variant in {'blank', 'zero', 'not-found', 'multiple'})
    assert result['status'] == ('not_found' if variant == 'not-found' else 'rejected')
    assert persisted(client) == before


def test_exact_family_bindings_global_registry_and_independent_denial_before_lookup(orders, monkeypatch):
    from dataclasses import replace
    from fastapi import Depends
    from fastapi.routing import iter_route_contexts
    from app.api.route import InventoryAPIRoute
    from app.services.auth import require_authenticated_user
    from app.services import route_policy
    from app.services.allocation_pick_fulfillment_contracts import CONTRACTS
    from app.services.response_contracts import valid_tree
    client, *_ = orders
    expected = {
        *{('GET', '/api/allocations' + suffix) for suffix in ('', '/exceptions', '/{allocation_id}')},
        *{('POST', '/api/allocations/' + suffix) for suffix in ('auto/commit', 'commit', 'preview')},
        *{('GET', '/api/picks' + suffix) for suffix in ('', '/{pick_id}', '/orders/{order_id}/scanner')},
        *{('POST', '/api/picks/' + suffix) for suffix in ('commit', 'preview', 'orders/{order_id}/scan/commit', 'orders/{order_id}/scan/preview')},
        ('GET', '/api/fulfillments'), ('GET', '/api/fulfillments/{fulfillment_id}'),
        ('POST', '/api/fulfillments/commit'), ('POST', '/api/fulfillments/preview'),
    }
    assert set(CONTRACTS) == expected and len(expected) == 17
    actual = {(method, ctx.path) for ctx in iter_route_contexts(client.app.routes) for method in ctx.methods or ()}
    assert actual == set(route_policy.ROUTE_POLICIES)
    assert len(actual - {('GET', '/api/test-actor')}) == 308
    calls = []
    for method, template in sorted(expected):
        key = method, template
        policy = route_policy.ROUTE_POLICIES[key]
        capability = 'inventoryRead' if method == 'GET' else 'inventoryStockWrite'
        assert policy.required_capabilities == (capability,)
        assert policy.restricted_tree is CONTRACTS[key]
        assert valid_tree(policy.restricted_tree) and valid_tree(policy.error_tree)
        route = InventoryAPIRoute(template, lambda: calls.append(True) or {'private': REVENUE}, methods=[method],
            dependencies=[Depends(route_policy.authorize_inventory_route), Depends(require_authenticated_user)], dependency_overrides_provider=client.app)
        client.app.router.routes.insert(0, route)
        import re
        path = re.sub(r'\{[^}]+\}', '999', template)
        try:
            caps = inventory_capabilities(inventoryFinanceRead=False, **{capability: False})
            operational(request(client, method, path, caps=caps), 403)
            for role in ['cashier', 'warehouse', 'bookkeeper']:
                operational(request(client, method, path, role=role), 401 if method == 'GET' else 403)
            monkeypatch.setitem(route_policy.ROUTE_POLICIES, key, replace(policy, restricted_tree=None))
            operational(request(client, method, path), 403)
            monkeypatch.setitem(route_policy.ROUTE_POLICIES, key, policy)
        finally: client.app.router.routes.remove(route)
    assert calls == []


@pytest.mark.parametrize('template', ['/api/allocations/exceptions/export', '/api/allocations/{allocation_id}/export',
    '/api/picks/{pick_id}/export', '/api/fulfillments/{fulfillment_id}/export'])
def test_four_csv_exports_keep_independent_finance_and_export_prehandler_gates(orders, template):
    from fastapi import Depends, Response
    from app.api.route import InventoryAPIRoute
    from app.services.auth import require_authenticated_user
    from app.services.route_policy import ROUTE_POLICIES, authorize_inventory_route
    import re
    client, *_ = orders
    calls = []
    route = InventoryAPIRoute(template, lambda: calls.append(True) or Response('SKU,quantity\nB2-A,2\n', media_type='text/csv'), methods=['GET'],
        dependencies=[Depends(authorize_inventory_route), Depends(require_authenticated_user)], dependency_overrides_provider=client.app)
    client.app.router.routes.insert(0, route)
    try:
        for finance, export in [(False, True), (True, False), (False, False)]:
            caps = inventory_capabilities(inventoryFinanceRead=finance, inventoryExport=export)
            operational(request(client, 'GET', re.sub(r'\{[^}]+\}', '999', template), caps=caps), 403)
    finally: client.app.router.routes.remove(route)
    assert calls == []
    assert set(ROUTE_POLICIES[('GET', template)].required_capabilities) >= {'inventoryFinanceRead', 'inventoryExport'}


def test_quantity_capabilities_are_independent_and_standalone_bytes_are_ordinary(orders):
    client, order_id, *_ = orders
    caps = inventory_capabilities(inventoryRead=False, inventoryCatalogWrite=False, inventoryExport=False,
        inventoryAdmin=False, inventoryFinanceRead=False)
    payload = {'order_ids': [order_id]}
    for family in ['allocations', 'picks', 'fulfillments']:
        assert operational(request(client, 'POST', '/api/' + family + '/preview', caps=caps, json=payload))['total_orders'] == 1
        path = '/api/' + family
        full = request(client, 'GET', path, finance=True)
        read_caps = inventory_capabilities(inventoryStockWrite=False, inventoryCatalogWrite=False, inventoryExport=False,
            inventoryAdmin=False, inventoryFinanceRead=False)
        assert operational(request(client, 'GET', path, caps=read_caps)) == full.json()
        client.test_settings.opentin_os_mode = False; client.app.state.inventory_os_mode = False
        try:
            standalone = client.get(path, headers={'Accept-Encoding': 'identity'})
            assert standalone.status_code == full.status_code and standalone.content == full.content
        finally:
            client.test_settings.opentin_os_mode = True; client.app.state.inventory_os_mode = True


def current_serialized_samples(orders):
    client, order_id, *_ = orders
    samples = {}
    for family in ['allocations', 'picks', 'fulfillments']:
        path = '/api/' + family
        samples['POST', path + '/preview'] = request(client, 'POST', path + '/preview', finance=True,
            json={'order_ids': [order_id]}).json()
        if family == 'picks':
            scan_path = f'/api/picks/orders/{order_id}/scan/'
            payload = {'sku_or_barcode': 'B2-A', 'quantity': 1, 'idempotency_key': 'sample-scan'}
            samples['POST', '/api/picks/orders/{order_id}/scan/preview'] = request(client, 'POST', scan_path + 'preview', finance=True, json=payload).json()
            samples['POST', '/api/picks/orders/{order_id}/scan/commit'] = request(client, 'POST', scan_path + 'commit', finance=True, json=payload).json()
        full = request(client, 'POST', path + '/commit', finance=True,
            json={'order_ids': [order_id], 'idempotency_key': 'sample-' + family})
        assert full.status_code == 200 and full.json()['status'] == 'posted', full.text
        samples['POST', path + '/commit'] = full.json()
        record_id = full.json()[{'allocations': 'allocation_id', 'picks': 'pick_id', 'fulfillments': 'fulfillment_id'}[family]]
        samples['GET', path] = request(client, 'GET', path, finance=True).json()
        template = path + '/{' + {'allocations': 'allocation_id', 'picks': 'pick_id', 'fulfillments': 'fulfillment_id'}[family] + '}'
        samples['GET', template] = request(client, 'GET', path + '/' + str(record_id), finance=True).json()
    samples['GET', '/api/allocations/exceptions'] = request(client, 'GET', '/api/allocations/exceptions?include_fully_allocated=true', finance=True).json()
    samples['POST', '/api/allocations/auto/commit'] = request(client, 'POST', '/api/allocations/auto/commit', finance=True).json()
    samples['GET', '/api/picks/orders/{order_id}/scanner'] = request(client, 'GET', f'/api/picks/orders/{order_id}/scanner', finance=True).json()
    return samples


def test_all_17_current_serialized_trees_drop_unknown_private_keys_and_reject_malformed_known_fields(orders):
    from app.services.allocation_pick_fulfillment_contracts import CONTRACTS, SCAN
    from app.services.response_contracts import project_tree
    client, *_ = orders
    exception_samples = [request(client, 'GET', '/api/allocations/exceptions?view=' + view, finance=True).json()
        for view in ['orders', 'items']]
    samples = current_serialized_samples(orders)
    assert samples.keys() == CONTRACTS.keys()
    def poisoned(value):
        if isinstance(value, dict):
            return {**{key: poisoned(child) for key, child in value.items()}, 'unit_cost': REVENUE,
                'line_tax': TAX, 'provider_diagnostics': {'invoice': LINE_PRICE}}
        if isinstance(value, list): return [poisoned(child) for child in value]
        return value
    def declared_paths(value, prefix=()):
        if isinstance(value, dict):
            for field, child in value.items():
                yield prefix + (field,), child
                yield from declared_paths(child, prefix + (field,))
        elif isinstance(value, list):
            for index, child in enumerate(value):
                yield prefix + (index,), child
                yield from declared_paths(child, prefix + (index,))
    for key, sample in [*samples.items(), *((('GET', '/api/allocations/exceptions'), value) for value in exception_samples)]:
        tree = CONTRACTS[key]
        full = poisoned(sample); saved = deepcopy(full)
        assert project_tree(full, tree) == sample
        assert full == saved
        for path, value in declared_paths(sample):
            bad = deepcopy(sample); target = bad
            for field in path[:-1]: target = target[field]
            target[path[-1]] = {} if not isinstance(value, dict) else []
            with pytest.raises(ValueError): project_tree(bad, tree)
    # A malformed known nested full object cannot fall through to a short shape.
    scan = samples['POST', '/api/picks/orders/{order_id}/scan/commit']
    assert scan['commit'] is not None and scan['matched_line'] is not None
    for path, value in [(('commit',), []), (('commit', 'total_quantity_picked'), True),
            (('matched_line',), {}), (('matched_line', 'ordered_quantity'), {'unit_cost': TAX})]:
        bad = deepcopy(scan); target = bad
        for field in path[:-1]: target = target[field]
        target[path[-1]] = value
        with pytest.raises(ValueError): project_tree(bad, SCAN)
    for key in [('POST', '/api/allocations/preview'), ('POST', '/api/picks/preview'), ('POST', '/api/fulfillments/preview')]:
        for value in [None, {}, [None], [{'order_id': 1}]]:
            bad = deepcopy(samples[key]); bad['preview_orders'] = value
            with pytest.raises(ValueError): project_tree(bad, CONTRACTS[key])


def test_finance_created_opaque_rejection_proof_is_projected_for_current_request_only(orders, monkeypatch):
    from app.services import allocations
    client, order_id, *_ = orders
    sentinel = f'opaque local driver diagnostic with saved amount {REVENUE}'
    calls = []
    def fail_location_read(connection, cursor, statement, parameters, context, executemany):
        if 'FROM inventory_item_locations' in statement:
            calls.append(True); raise RuntimeError(sentinel)
    preview = allocations.preview_allocation
    def fail_preview_read(db, payload):
        # Fault the preview after stock locks succeed, where rejection proofs are durable.
        event.listen(client.test_engine, 'before_cursor_execute', fail_location_read)
        return preview(db, payload)
    monkeypatch.setattr(allocations, 'preview_allocation', fail_preview_read)
    path = '/api/allocations/commit'; payload = {'order_ids': [order_id], 'idempotency_key': 'opaque-saved-proof'}
    try:
        full = request(client, 'POST', path, finance=True, json=payload)
        assert full.status_code == 200 and full.json()['status'] == 'rejected'
        assert sentinel in full.json()['errors']
    finally: event.remove(client.test_engine, 'before_cursor_execute', fail_location_read)
    before = persisted(client); count = len(calls)
    response = request(client, 'POST', path, json=payload)
    result = operational(response)
    assert result['status'] == 'rejected'
    assert result['errors'] == ['Some orders could not be processed. Retry or request review.']
    assert len(calls) == count and persisted(client) == before
    assert request(client, 'POST', path, finance=True, json=payload).content == full.content


def test_message_languages_reject_opaque_near_matches_and_malformed_lists():
    import signal
    import time
    from app.services.allocation_pick_fulfillment_contracts import MESSAGE, MESSAGES, MESSAGES_LIST, FIFO_MESSAGE
    from app.services.response_contracts import project_tree
    for message in MESSAGES.values:
        assert project_tree(message, MESSAGE) == message
        assert project_tree([message, message], MESSAGES_LIST) == [message, message]
        assert project_tree('Order SYNTHETIC-501: ' + message, FIFO_MESSAGE) == 'Order SYNTHETIC-501: ' + message
    valid = ['Order line 7 changed before auto-allocation commit.', 'Order line 8 cannot be fully picked.',
        'Order line 9 is no longer valid for fulfillment.', 'Item Crème tin\n箱 does not have enough sellable stock in one location.']
    for message in valid:
        assert project_tree(message, MESSAGE) == message
        assert project_tree([message], MESSAGES_LIST) == [message]
    unknown = ['provider SQL 7643.21', 'Order status private-7643.21 is not eligible.',
        'Order line matched status is provider-private.', 'Order line 9 is no longer valid for fulfillment. private 7643.21',
        'Order SYNTHETIC-501: Order line 8 cannot be fully picked. private 7643.21']
    for message in unknown:
        for tree in [MESSAGE, FIFO_MESSAGE]:
            with pytest.raises(ValueError): project_tree(message, tree)
        assert project_tree([message], MESSAGES_LIST) == ['Some orders could not be processed. Retry or request review.']
    for value in [None, {}, 'text', [None], [1], [False], [{}], [['text']]]:
        with pytest.raises(ValueError): project_tree(value, MESSAGES_LIST)
    # No repeated text grammar: SKU/order identities have bounded slots and ID
    # slots are digits. Bound long malformed input independently of pytest time.
    def deadline(signum, frame): raise TimeoutError('message validation exceeded its bound')
    alarm = hasattr(signal, 'SIGALRM')  # Windows has no SIGALRM; the elapsed-time bound below still applies
    prior = signal.signal(signal.SIGALRM, deadline) if alarm else None
    started = time.monotonic()
    try:
        if alarm: signal.setitimer(signal.ITIMER_REAL, 1)
        for message in ['Order ' + 'X: ' * 10000 + 'private', 'Order line ' + '9' * 10000 + ' cannot be fully picked. private']:
            with pytest.raises(ValueError): project_tree(message, FIFO_MESSAGE)
    finally:
        if alarm: signal.setitimer(signal.ITIMER_REAL, 0); signal.signal(signal.SIGALRM, prior)
    assert time.monotonic() - started < 1


def test_authorized_file_and_populated_read_bytes_match_standalone_and_finance(orders):
    client, order_id, *_ = orders
    samples = current_serialized_samples(orders)
    paths = ['/api/allocations/exceptions/export', f'/api/picks/orders/{order_id}/scanner']
    for family, identifier in [('allocations', 'allocation_id'), ('picks', 'pick_id'), ('fulfillments', 'fulfillment_id')]:
        record_id = samples['POST', '/api/' + family + '/commit'][identifier]
        paths.extend(['/api/' + family, f'/api/{family}/{record_id}', f'/api/{family}/{record_id}/export'])
    before = persisted(client)
    for path in paths:
        full = request(client, 'GET', path, finance=True)
        assert full.status_code == 200, full.text
        assert full.headers['cache-control'] == 'private, no-store'
        assert int(full.headers['content-length']) == len(full.content)
        client.test_settings.opentin_os_mode = False; client.app.state.inventory_os_mode = False
        try:
            standalone = client.get(path, headers={'Accept-Encoding': 'identity'})
            assert standalone.status_code == full.status_code and standalone.content == full.content
        finally:
            client.test_settings.opentin_os_mode = True; client.app.state.inventory_os_mode = True
        assert request(client, 'GET', path, finance=True).content == full.content
    assert persisted(client) == before


def test_fifo_preserves_real_delegated_guard_with_public_order_prefix(orders):
    from app.models.allocations import Allocation
    client, order_id, line_id, items, location = orders
    def change_location_after_plan(db, context, instances):
        if any(isinstance(row, Allocation) for row in db.new):
            db.get(InventoryItemLocation, location).in_stock = 0
    event.listen(Session, 'before_flush', change_location_after_plan)
    try:
        path = '/api/allocations/auto/commit'
        full = request(client, 'POST', path, finance=True)
        assert full.status_code == 200 and full.json()['status'] == 'completed_with_errors', full.text
        assert full.json()['errors'] == [f'Order SYNTHETIC-501: Order line {line_id} is no longer fully allocatable.']
        before = persisted(client)
        result = operational(request(client, 'POST', path))
        assert result == full.json() and result['exception_orders'] == 1
        assert stock(client, items[0]) == (12, 0, 12)
        assert persisted(client) == before
    finally: event.remove(Session, 'before_flush', change_location_after_plan)


@pytest.mark.parametrize('family', ['allocations', 'picks', 'fulfillments'])
def test_partial_success_and_completed_quantity_explanations(orders, family):
    client, order_id, line_id, *_ = orders
    if family != 'allocations': allocate(client, order_id)
    if family == 'fulfillments': pick(client, order_id)
    verb = {'allocations': 'allocate', 'picks': 'pick', 'fulfillments': 'fulfill'}[family]
    payload = {'lines': [{'order_line_id': line_id, 'quantity_to_' + verb: 1}],
        'allow_partial': True, 'idempotency_key': 'partial-' + family}
    path = '/api/' + family
    full = request(client, 'POST', path + '/commit', finance=True, json=payload)
    assert full.status_code == 200 and full.json()['status'] == 'posted' and full.json()['partial_lines'] == 1, full.text
    before = persisted(client)
    assert operational(request(client, 'POST', path + '/commit', json=payload)) == full.json()
    assert persisted(client) == before
    # The second real commit finishes the remaining unit. Use the explicit
    # line selector to retain its canonical completed-line explanation.
    finished = request(client, 'POST', path + '/commit', finance=True, json={**payload, 'idempotency_key': 'remaining-' + family})
    assert finished.json()['status'] == 'posted', finished.text
    preview_payload = {'lines': payload['lines']}
    preview = request(client, 'POST', path + '/preview', finance=True, json=preview_payload)
    result = operational(request(client, 'POST', path + '/preview', json=preview_payload))
    assert result == preview.json()
    state = {'allocations': 'allocated', 'picks': 'picked', 'fulfillments': 'fulfilled'}[family]
    assert f'Order status {state} is not eligible.' in result['errors']


def test_actual_validation_and_pending_or_changed_idempotency_errors(orders):
    from app.models.stock_mutations import StockMutationRequest
    client, order_id, *_ = orders
    for method, path, kwargs in [('GET', '/api/allocations?page=0', {}),
            ('GET', '/api/allocations/exceptions?view=bad', {}),
            ('POST', '/api/picks/commit', {'json': {'idempotency_key': ''}}),
            ('POST', '/api/fulfillments/preview', {'json': {'lines': [{'order_line_id': 'bad'}]}})]:
        assert operational(request(client, method, path, **kwargs), 422) == {'detail': SAFE_ERROR}
    payload = {'order_ids': [999], 'idempotency_key': 'reused'}
    for family, operation in [('allocations', 'allocation'), ('picks', 'pick'), ('fulfillments', 'fulfillment')]:
        path = '/api/' + family + '/commit'
        # Fulfillment only stores posted proofs; make its proof with a real pick.
        if family == 'fulfillments':
            allocate(client, order_id); pick(client, order_id); payload = {**payload, 'order_ids': [order_id]}
        full = request(client, 'POST', path, finance=True, json=payload)
        assert full.status_code == 200
        before = persisted(client)
        changed = request(client, 'POST', path, json={**payload, 'notes': 'Changed public intent.'})
        assert operational(changed, 409) == {'detail': 'Idempotency key was already used with a different request.'}
        assert persisted(client) == before
        with Session(client.test_engine) as db:
            proof = db.scalars(select(StockMutationRequest).where(StockMutationRequest.operation == operation,
                StockMutationRequest.idempotency_key == 'reused')).one()
            proof.status = 'pending'; db.commit()
        before = persisted(client)
        pending = request(client, 'POST', path, json=payload)
        assert operational(pending, 409) == {'detail': 'An operation with this idempotency key is still in progress.'}
        assert persisted(client) == before
