"""Versioned stock-only segment contract; invented data in owned databases."""
from copy import deepcopy
from hashlib import sha256
import json
from pathlib import Path

import pytest
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import AllocationLine, InventoryAuditEvent, InventoryItem, InventoryItemLocation, InventoryLocation, Order, OrderItem, StockMutationRequest, WooItemMapping
from app.models.external_checkout import ExternalSale
from app.services.stock_mutation_guard import IdempotencyConflict
from tests.test_external_checkout_core import ACTOR, command, counts, line, reserve, seed_stock, stock_engine


def segmented_line(identity='first', segments=((1, 3), (2, 2)), *, item=1, product=901, variation=None):
    result = line(identity, item, 1, product, sum(quantity for _, quantity in segments), variation=variation)
    del result['inventoryItemLocationId']
    result['segments'] = [{'inventoryItemLocationId': str(row), 'quantity': quantity} for row, quantity in segments]
    return result


def segmented_command(lines=None, **changes):
    return command(lines or [segmented_line()], contract='opentin.checkout-stock', version=2, **changes)


def add_segment_row(engine, *, first_stock=3, second_stock=2, second_id=2):
    with Session(engine) as db:
        item, first = db.get(InventoryItem, 1), db.get(InventoryItemLocation, 1)
        first.in_stock = first.sellable = first_stock
        item.in_stock = item.sellable = first_stock + second_stock
        db.add(InventoryLocation(id=second_id, warehouse='B2A synthetic', location_code=str(second_id), active=True))
        db.flush()
        db.add(InventoryItemLocation(id=second_id, inventory_item_id=1, location_id=second_id, active=True,
            in_stock=second_stock, allocated=0, sellable=second_stock))
        db.commit()


def stock_snapshot(engine):
    with Session(engine) as db:
        return [[(row.id, row.in_stock, row.allocated, row.sellable)
            for row in db.scalars(select(model).order_by(model.id)).all()]
            for model in [InventoryItem, InventoryItemLocation]]


def assert_no_effects(engine, before):
    with Session(engine) as db:
        assert all(value == 0 for value in counts(db).values())
        assert all(row.allocated == 0 for row in db.scalars(select(InventoryItem)).all())
        assert all(row.allocated == 0 for row in db.scalars(select(InventoryItemLocation)).all())
    assert stock_snapshot(engine) == before


def assert_segment_bindings(db, proof):
    effects = {str(effect.id): effect for effect in db.scalars(select(AllocationLine)
        .where(AllocationLine.allocation_id == int(proof['allocationId']))).all()}
    linked = []
    for binding in proof['lines']:
        order_line = db.get(OrderItem, int(binding['localOrderItemId']))
        assert order_line.quantity_ordered == order_line.quantity_allocated == binding['quantity']
        for segment in binding['segments']:
            effect = effects[segment['allocationLineId']]
            assert effect.order_line_id == order_line.id
            assert str(effect.inventory_item_location_id) == segment['inventoryItemLocationId']
            assert effect.quantity_to_allocate == segment['quantity']
            linked.append(str(effect.id))
    assert len(linked) == len(set(linked)) == len(effects)
    assert set(linked) == set(proof['allocationLineIds'])


def test_website_one_line_five_units_over_three_plus_two_has_one_order_item(stock_engine):
    add_segment_row(stock_engine)
    body = segmented_command()
    proof = reserve(stock_engine, body, origin='website')
    assert proof['contract'] == 'opentin.checkout-reservation' and proof['version'] == 2
    assert proof['origin'] == 'website' and proof['quantityReserved'] == 5
    assert proof['createdAuditEvents'] == 2 and len(proof['auditEventIds']) == 2
    assert proof['balances'] == [
        {'inventoryItemLocationId': '1', 'inStock': '3.000', 'allocatedBefore': '0.000', 'allocatedAfter': '3.000', 'sellableAfter': '0.000'},
        {'inventoryItemLocationId': '2', 'inStock': '2.000', 'allocatedBefore': '0.000', 'allocatedAfter': '2.000', 'sellableAfter': '0.000'}]
    with Session(stock_engine) as db:
        assert counts(db) == {'external_sales': 1, 'orders': 1, 'order_items': 1, 'allocations': 1,
            'allocation_lines': 2, 'inventory_audit_events': 2, 'stock_movements': 0, 'stock_mutation_requests': 1}
        assert_segment_bindings(db, proof)
        assert [(row.in_stock, row.allocated, row.sellable) for row in db.scalars(select(InventoryItemLocation)
            .order_by(InventoryItemLocation.id))] == [(3, 3, 0), (2, 2, 0)]
        item = db.get(InventoryItem, 1)
        assert (item.in_stock, item.allocated, item.sellable) == (5, 5, 0)
        order = db.get(Order, int(proof['localOrderId']))
        assert order.woo_order_id is None and order.date_paid is None and order.items[0].woo_order_item_id is None
        assert [audit.quantity_delta for audit in db.scalars(select(InventoryAuditEvent).order_by(InventoryAuditEvent.id))] == [3, 2]
        assert db.get(ExternalSale, body['saleId']).line_bindings == proof['lines']


def test_counter_one_segment_v2_uses_the_same_canonical_reservation(stock_engine):
    proof = reserve(stock_engine, segmented_command([segmented_line(segments=((1, 2),))]))
    assert proof['origin'] == 'counter' and proof['version'] == 2 and proof['quantityReserved'] == 2
    with Session(stock_engine) as db:
        assert_segment_bindings(db, proof)
        assert counts(db)['order_items'] == counts(db)['allocation_lines'] == 1


@pytest.mark.parametrize(('path', 'bad'), [
    (('version',), True), (('version',), 2.0), (('version',), '2'), (('version',), 1), (('version',), 3), (('version',), None),
    (('contract',), 'wrong'), (('extra',), True), (('origin',), 'website'), (('saleId',), True),
    (('environment',), 'café'), (('expectedAuthority', 'generation'), True), (('expectedAuthority', 'generation'), 1.0),
    (('expectedAuthority', 'generation'), '1'), (('expectedAuthority', 'generation'), 0),
    (('expectedAuthority', 'generation'), 2147483648), (('expectedAuthority', 'extra'), True),
    (('lines', 0, 'extra'), True), (('lines', 0, 'inventoryItemLocationId'), '1'),
    (('lines', 0, 'saleLineId'), 'café'), (('lines', 0, 'quantity'), True), (('lines', 0, 'quantity'), 2.0),
    (('lines', 0, 'quantity'), '2'), (('lines', 0, 'quantity'), 0), (('lines', 0, 'quantity'), 1001),
    (('lines', 0, 'inventoryItemId'), 1), (('lines', 0, 'inventoryItemId'), '01'),
    (('lines', 0, 'wooProductId'), '2147483648'), (('lines', 0, 'wooVariationId'), 0),
    (('lines', 0, 'wooStockOwnerId'), None), (('lines', 0, 'segments'), []),
    (('lines', 0, 'segments', 0, 'quantity'), True), (('lines', 0, 'segments', 0, 'quantity'), 1.5),
    (('lines', 0, 'segments', 0, 'quantity'), '2'), (('lines', 0, 'segments', 0, 'quantity'), 0),
    (('lines', 0, 'segments', 0, 'quantity'), 1001), (('lines', 0, 'segments', 0, 'quantity'), 1),
    (('lines', 0, 'segments', 0, 'inventoryItemLocationId'), '0'),
    (('lines', 0, 'segments', 0, 'inventoryItemLocationId'), '-1'),
    (('lines', 0, 'segments', 0, 'inventoryItemLocationId'), '01'),
    (('lines', 0, 'segments', 0, 'inventoryItemLocationId'), '2147483648'),
    (('lines', 0, 'segments', 0, 'inventoryItemLocationId'), True),
    (('lines', 0, 'segments', 0, 'inventoryItemLocationId'), 1.0),
    (('lines', 0, 'segments', 0, 'extra'), True),
])
def test_strict_v2_shape_refusals_have_no_effects(stock_engine, path, bad):
    body = segmented_command([segmented_line(segments=((1, 2),))])
    target = body
    for component in path[:-1]:
        target = target[component]
    target[path[-1]] = bad
    before = stock_snapshot(stock_engine)
    with pytest.raises(ValueError):
        reserve(stock_engine, body)
    assert_no_effects(stock_engine, before)


@pytest.mark.parametrize('change', ['no_version', 'no_contract', 'no_segments', 'no_row', 'no_quantity',
    'duplicate_row', 'duplicate_line', 'no_lines', 'too_many_lines', 'too_many_segments', 'too_many_total_segments'])
def test_v2_missing_duplicate_and_bounded_collections_have_no_effects(stock_engine, change):
    body = segmented_command([segmented_line(segments=((1, 2),))])
    if change == 'no_version': del body['version']
    elif change == 'no_contract': del body['contract']
    elif change == 'no_segments': del body['lines'][0]['segments']
    elif change == 'no_row': del body['lines'][0]['segments'][0]['inventoryItemLocationId']
    elif change == 'no_quantity': del body['lines'][0]['segments'][0]['quantity']
    elif change == 'duplicate_row': body['lines'][0] = segmented_line(segments=((1, 1), (1, 1)))
    elif change == 'duplicate_line': body['lines'] *= 2
    elif change == 'no_lines': body['lines'] = []
    elif change == 'too_many_lines': body['lines'] = [segmented_line(str(i), ((1, 1),)) for i in range(101)]
    elif change == 'too_many_segments': body['lines'][0] = segmented_line(segments=tuple((i, 1) for i in range(1, 102)))
    elif change == 'too_many_total_segments':
        body['lines'] = [segmented_line(str(i), tuple((j, 1) for j in range(1, 52))) for i in range(2)]
    before = stock_snapshot(stock_engine)
    with pytest.raises(ValueError):
        reserve(stock_engine, body)
    assert_no_effects(stock_engine, before)


@pytest.mark.parametrize('change', ['row_missing', 'row_wrong_item', 'row_inactive', 'physical_inactive', 'physical_null',
    'physical_missing', 'mapping_missing', 'mapping_inactive', 'mapping_duplicate', 'mapping_shared',
    'item_inactive', 'unmanaged', 'product', 'variation', 'owner'])
def test_v2_resolves_every_segment_and_exact_mapping_before_mutation(stock_engine, change):
    add_segment_row(stock_engine)
    body = segmented_command()
    with Session(stock_engine) as db:
        row, item = db.get(InventoryItemLocation, 2), db.get(InventoryItem, 1)
        mapping = db.scalar(select(WooItemMapping))
        if change == 'row_missing': body['lines'][0]['segments'][1]['inventoryItemLocationId'] = '99'
        elif change == 'row_wrong_item':
            seed_stock(db, 3, 3, 903, 5)
            row.inventory_item_id = 3
        elif change == 'row_inactive': row.active = False
        elif change == 'physical_inactive': db.get(InventoryLocation, 2).active = False
        elif change == 'physical_null': row.location_id = None
        elif change == 'physical_missing':
            row.location_id = None
            db.flush()
            db.delete(db.get(InventoryLocation, 2))
        elif change == 'mapping_missing': db.delete(mapping)
        elif change == 'mapping_inactive': mapping.active = False
        elif change == 'mapping_duplicate': db.add(WooItemMapping(item_id=1, woo_product_id=901, active=True))
        elif change == 'mapping_shared':
            seed_stock(db, 3, 3, 903, 5)
            db.add(WooItemMapping(item_id=3, woo_product_id=901, active=True))
        elif change == 'item_inactive': item.active = False
        elif change == 'unmanaged': item.woo_manage_stock = False
        elif change == 'product': body['lines'][0]['wooProductId'] = '902'
        elif change == 'variation': body['lines'][0]['wooVariationId'] = '991'
        elif change == 'owner': body['lines'][0]['wooStockOwnerId'] = '992'
        db.commit()
    before = stock_snapshot(stock_engine)
    with pytest.raises(ValueError):
        reserve(stock_engine, body)
    assert_no_effects(stock_engine, before)


def test_v2_aggregate_demand_across_distinct_lines_rolls_back_the_whole_sale(stock_engine):
    add_segment_row(stock_engine)
    body = segmented_command([segmented_line('a', ((1, 2), (2, 1))), segmented_line('b', ((1, 2), (2, 1)))])
    before = stock_snapshot(stock_engine)
    with pytest.raises(ValueError, match='stock'):
        reserve(stock_engine, body)
    assert_no_effects(stock_engine, before)


def test_v2_shared_row_across_lines_retains_each_effect_and_exact_binding(stock_engine):
    add_segment_row(stock_engine)
    proof = reserve(stock_engine, segmented_command([
        segmented_line('a', ((1, 1), (2, 1))), segmented_line('b', ((1, 2), (2, 1)))]))
    assert len(proof['allocationLineIds']) == len(proof['auditEventIds']) == len(proof['balances']) == 4
    assert [row['allocatedAfter'] for row in proof['balances']] == ['1.000', '1.000', '3.000', '2.000']
    with Session(stock_engine) as db:
        assert_segment_bindings(db, proof)
        assert counts(db)['order_items'] == 2


@pytest.mark.parametrize('reordered', [False, True])
def test_v2_manifest_reorders_lines_ascii_and_segments_numerically_and_matches_public_vector(stock_engine, reordered):
    add_segment_row(stock_engine, first_stock=3, second_stock=2, second_id=10)
    with Session(stock_engine) as db:
        db.get(InventoryItemLocation, 1).id = 2
        db.commit()
    body = segmented_command([segmented_line('z', ((10, 1),)), segmented_line('A', ((10, 1), (2, 3)))],
        saleId='b1111111-1111-4111-8111-111111111111')
    if reordered:
        body['lines'].reverse()
        body['lines'][0]['segments'].reverse()
    proof = reserve(stock_engine, body, origin='website')
    vector = json.loads((Path(__file__).parents[2] / 'docs/checkout-stock-v2-golden.json').read_text())
    with Session(stock_engine) as db:
        sale = db.get(ExternalSale, body['saleId'])
        assert sale.stock_manifest_text == vector['canonicalText']
        assert sale.stock_manifest_hash == vector['sha256'] == proof['stockManifestHash']
        assert sha256(vector['domain'].encode('ascii') + vector['canonicalText'].encode('ascii')).hexdigest() == vector['sha256']
        assert '\n' not in sale.stock_manifest_text
        assert_segment_bindings(db, proof)
    # Canonical equivalence does not relax the byte-bound retry contract.
    body['lines'].reverse()
    with pytest.raises(IdempotencyConflict):
        reserve(stock_engine, body, origin='website')


def test_v2_original_saved_proof_replays_after_actual_later_reservation(stock_engine):
    add_segment_row(stock_engine, first_stock=5, second_stock=5)
    body = segmented_command()
    proof = reserve(stock_engine, body)
    reserve(stock_engine, segmented_command([segmented_line('later', ((1, 1), (2, 1)))]))
    assert reserve(stock_engine, body) == proof
    with Session(stock_engine) as db:
        sale = db.get(ExternalSale, body['saleId'])
        mutation = db.scalar(select(StockMutationRequest).where(StockMutationRequest.idempotency_key == proof['proofId']))
        assert sale.reservation_proof == mutation.response_payload == proof
        assert [(row.allocated, row.sellable) for row in db.scalars(select(InventoryItemLocation)
            .order_by(InventoryItemLocation.id))] == [(4, 1), (3, 2)]


@pytest.mark.parametrize('change', ['actor', 'authority', 'body', 'segment_order', 'origin'])
def test_v2_changed_raw_command_or_identity_conflicts(stock_engine, change):
    add_segment_row(stock_engine)
    body = segmented_command()
    proof = reserve(stock_engine, body)
    other, kwargs = deepcopy(body), {}
    if change == 'actor': kwargs['actor'] = 'a3333333-3333-4333-8333-333333333333'
    elif change == 'authority': other['expectedAuthority']['generation'] = 2
    elif change == 'body': other['lines'][0]['saleLineId'] = 'changed'
    elif change == 'segment_order': other['lines'][0]['segments'].reverse()
    elif change == 'origin': kwargs['origin'] = 'website'
    with pytest.raises(IdempotencyConflict):
        reserve(stock_engine, other, **kwargs)
    assert reserve(stock_engine, body) == proof


def test_v2_self_managed_variation_keeps_exact_owner_and_one_local_line(stock_engine):
    with Session(stock_engine) as db:
        seed_stock(db, 2, 2, 902, 5, variation=992)
        db.commit()
    proof = reserve(stock_engine, segmented_command([segmented_line('variation', ((2, 2),), item=2, product=902, variation=992)]))
    assert proof['lines'][0]['wooStockOwnerId'] == proof['lines'][0]['wooVariationId'] == '992'
    with Session(stock_engine) as db:
        assert_segment_bindings(db, proof)


def test_v1_manifest_and_complete_saved_proof_keep_their_original_bytes(stock_engine):
    sale_id = 'b1111111-1111-4111-8111-111111111111'
    body = command(saleId=sale_id)
    proof = reserve(stock_engine, body)
    manifest_text = ('{"authority":{"generation":1,"instanceId":"a1111111-1111-4111-8111-111111111111","system":"opentin-fastapi"},'
        '"commerceInstanceId":"c1111111-1111-4111-8111-111111111111","contract":"opentin.checkout-stock","environment":"synthetic",'
        '"lines":[{"inventoryItemId":"1","inventoryItemLocationId":"1","quantity":2,"saleLineId":"first",'
        '"wooProductId":"901","wooStockOwnerId":"901","wooVariationId":null}],"origin":"counter",'
        '"saleId":"b1111111-1111-4111-8111-111111111111","version":1}')
    manifest_hash = sha256(b'opentin.checkout-stock:v1\n' + manifest_text.encode('ascii')).hexdigest()
    expected = {'contract': 'opentin.checkout-reservation', 'version': 1, 'proofId': 'checkout:' + sale_id + ':reserve',
        'operation': 'reserve', 'state': 'reserved', 'saleId': sale_id, 'origin': 'counter',
        'authority': {'system': 'opentin-fastapi', 'instanceId': 'a1111111-1111-4111-8111-111111111111', 'generation': 1},
        'commerceInstanceId': 'c1111111-1111-4111-8111-111111111111', 'environment': 'synthetic',
        'stockManifestHash': manifest_hash, 'localOrderId': '1', 'allocationId': '1', 'allocationLineIds': ['1'],
        'auditEventIds': ['1'], 'createdAuditEvents': 1, 'quantityReserved': 2,
        'lines': [{'saleLineId': 'first', 'inventoryItemId': '1', 'inventoryItemLocationId': '1',
            'wooProductId': '901', 'wooVariationId': None, 'wooStockOwnerId': '901', 'quantity': 2, 'localOrderItemId': '1'}],
        'balances': [{'inventoryItemLocationId': '1', 'inStock': '5.000', 'allocatedBefore': '0.000', 'allocatedAfter': '2.000', 'sellableAfter': '3.000'}]}
    expected_bytes = json.dumps(expected, separators=(',', ':')).encode('ascii')
    assert json.dumps(proof, separators=(',', ':')).encode('ascii') == expected_bytes
    reserve(stock_engine, command([line('later', 1, 1, 901, 1)]))
    assert json.dumps(reserve(stock_engine, body), separators=(',', ':')).encode('ascii') == expected_bytes
    with Session(stock_engine) as db:
        sale = db.get(ExternalSale, sale_id)
        assert sale.stock_manifest_text == manifest_text and sale.stock_manifest_hash == manifest_hash
        assert json.dumps(sale.reservation_proof, separators=(',', ':')).encode('ascii') == expected_bytes


@pytest.mark.parametrize('boundary', ['lines', 'segments', 'integer'])
def test_v2_accepts_exact_collection_quantity_and_identifier_bounds(boundary):
    from app.schemas.external_checkout import ReservationRequestV2
    if boundary == 'lines':
        body = segmented_command([segmented_line(str(i), ((1, 1),)) for i in range(100)])
    elif boundary == 'segments':
        body = segmented_command([segmented_line(segments=tuple((i, 10) for i in range(1, 101)))])
    else:
        body = segmented_command([segmented_line(segments=((2147483647, 1000),), item=2147483647,
            product=2147483647, variation=2147483647)])
        body['expectedAuthority']['generation'] = 2147483647
    assert ReservationRequestV2.model_validate(body).model_dump(by_alias=True) == body


@pytest.mark.parametrize('version', [1, 2])
def test_same_parsed_request_with_changed_raw_json_bytes_conflicts(stock_engine, version):
    from dataclasses import replace
    from tests.test_external_checkout_core import composition, context, core_module
    body = command() if version == 1 else segmented_command([segmented_line(segments=((1, 2),))])
    proof = reserve(stock_engine, body)
    changed_bytes = sha256(json.dumps(body, indent=2).encode('ascii')).hexdigest()
    changed_context = replace(context(body), body_sha256=changed_bytes)
    with Session(stock_engine, autoflush=False) as db:
        with pytest.raises(IdempotencyConflict):
            core_module().reserve_external_sale(db, body, service=changed_context, composition=composition())
    assert reserve(stock_engine, body) == proof
