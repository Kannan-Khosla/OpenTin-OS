"""Synthetic dormant attachment contracts; actual owned database effects."""
from copy import deepcopy
from dataclasses import replace
from hashlib import sha256
import importlib
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess

import pytest
from sqlalchemy import event, func, select
from sqlalchemy.orm import Session

from app.models import AllocationLine, InventoryItem, Order, OrderItem, StockMutationRequest
from app.models.external_checkout import ExternalSale, ExternalStockAuthority
from app.services.private_service import ServiceContext
from app.services.stock_mutation_guard import IdempotencyConflict
from tests.test_external_checkout_core import ACTOR, composition, counts, reserve, stock_engine
from tests.test_external_checkout_segments import add_segment_row, assert_segment_bindings, segmented_command, stock_snapshot

VECTORS = Path(__file__).resolve().parents[2] / 'docs/checkout-commerce-v2-golden.json'


def module():
    assert importlib.util.find_spec('app.services.checkout_commerce') is not None, 'Feature absence: dormant commerce module.'
    return importlib.import_module('app.services.checkout_commerce')


def vectors():
    return json.loads(VECTORS.read_text(encoding='utf-8'))['vectors']


def seal_for(proof, origin='counter', index=None):
    seal = deepcopy(vectors()[index if index is not None else (0 if origin == 'counter' else 1)]['input'])
    seal.update({key: proof[key] for key in ['saleId', 'origin', 'authority', 'commerceInstanceId', 'environment', 'stockManifestHash', 'localOrderId']})
    seal['reservationProofId'] = proof['proofId']
    seal['lines'][0].update({key: proof['lines'][0][key] for key in ['saleLineId', 'localOrderItemId', 'wooProductId', 'wooVariationId', 'wooStockOwnerId', 'quantity']})
    return seal


def body_for(seal):
    text = json.dumps(seal, sort_keys=True, separators=(',', ':'), ensure_ascii=False)
    return {'contract': 'opentin.checkout-attachment', 'version': 2, 'commerce': seal,
        'commerceManifestHash': sha256(b'opentin.checkout-commerce:v2\n' + text.encode()).hexdigest()}


def context(body, *, origin='counter', operation='stock.attach', actor=ACTOR, raw=None):
    return ServiceContext('opentin-books-counter' if origin == 'counter' else 'opentin-woocommerce-website',
        'stock.counter' if origin == 'counter' else 'stock.website', operation, 'POST',
        '/_services/inventory/v1/attachments' if operation == 'stock.attach' else '/_services/inventory/v1/checkout-status',
        'human' if origin == 'counter' else 'service', actor,
        sha256(raw or json.dumps(body, sort_keys=True, separators=(',', ':')).encode()).hexdigest())


def attach(engine, body, *, origin='counter', service=None, expected=None):
    with Session(engine, autoflush=False) as db:
        return module().attach_external_sale(db, body, service=service or context(body, origin=origin), composition=expected or composition())


def status(engine, proof, *, origin='counter'):
    body = {'contract': 'opentin.checkout-status-request', 'version': 2, 'saleId': proof['saleId'],
        'expectedAuthority': proof['authority'], 'commerceInstanceId': proof['commerceInstanceId'], 'environment': proof['environment']}
    with Session(engine, autoflush=False) as db:
        return module().get_external_sale_status(db, body, service=context(body, origin=origin, operation='stock.status'), composition=composition())


def prepare(engine, origin='counter'):
    add_segment_row(engine)
    proof = reserve(engine, segmented_command(), origin=origin)
    return proof, body_for(seal_for(proof, origin))


def business_rows(db):
    return [[{col.name: getattr(row, col.name) for col in model.__table__.columns
        if col.name not in {'woo_order_id', 'woo_order_item_id', 'updated_at'}} for row in db.scalars(select(model).order_by(model.id))]
        for model in [Order, OrderItem]]


def test_feature_presence_is_qualified_absence_only():
    assert callable(getattr(module(), 'attach_external_sale', None))


@pytest.mark.parametrize('origin', ['counter', 'website'])
def test_actual_segmented_reservation_attachment_status_and_exact_replay(stock_engine, origin):
    proof, body = prepare(stock_engine, origin)
    before = stock_snapshot(stock_engine)
    with Session(stock_engine) as db:
        original = deepcopy(db.get(ExternalSale, proof['saleId']).reservation_proof)
        rows = business_rows(db)
    result = attach(stock_engine, body, origin=origin)
    with Session(stock_engine) as db:
        order = db.get(Order, int(proof['localOrderId']))
        assert order.woo_order_id == int(body['commerce']['wooOrderId'])
        assert order.items[0].woo_order_item_id == int(body['commerce']['lines'][0]['wooOrderItemId'])
        assert business_rows(db) == rows
        assert counts(db)['stock_mutation_requests'] == 2 and counts(db)['stock_movements'] == 0
        assert counts(db)['orders'] == counts(db)['order_items'] == 1
        assert db.get(ExternalSale, proof['saleId']).reservation_proof == original
        assert_segment_bindings(db, proof)
    assert stock_snapshot(stock_engine) == before
    assert result['state'] == 'attached_reserved' and result['paymentVerified'] is result['payableAdmission'] is False
    assert result['lines'] == [{key: body['commerce']['lines'][0][key] for key in ['saleLineId', 'localOrderItemId', 'wooOrderItemId']}]
    assert status(stock_engine, proof, origin=origin)['attachmentProof'] == result
    assert attach(stock_engine, body, origin=origin) == result
    with Session(stock_engine) as db:
        db.get(ExternalStockAuthority, 1).active = False
        db.commit()
    assert attach(stock_engine, body, origin=origin) == result
    assert status(stock_engine, proof, origin=origin)['attachmentProof'] == result


@pytest.mark.parametrize('change', ['actor', 'raw', 'quantity', 'tuple', 'seal'])
def test_completed_attachment_identity_never_changes(stock_engine, change):
    proof, body = prepare(stock_engine)
    attach(stock_engine, body)
    other = deepcopy(body)
    service = None
    if change == 'actor': service = context(other, actor='a3333333-3333-4333-8333-333333333333')
    if change == 'raw': service = context(other, raw=b'another exact posted byte representation')
    if change == 'quantity': other['commerce']['lines'][0]['quantity'] = 4
    if change == 'tuple': other['commerce']['authority']['generation'] = 2
    if change == 'seal': other['commerce']['totals']['totalCents'] += 1
    with pytest.raises(ValueError): attach(stock_engine, other, service=service)


@pytest.mark.parametrize('change', ['hash', 'sale', 'local_order', 'local_line', 'line_id', 'quantity', 'owner', 'variation', 'generation', 'proof', 'missing_line', 'duplicate_line'])
def test_wrong_attachment_rolls_back_all_ids_claims_and_records(stock_engine, change):
    proof, body = prepare(stock_engine)
    seal = body['commerce']
    if change == 'hash': body['commerceManifestHash'] = '0' * 64
    if change == 'sale': seal['saleId'] = 'b4444444-4444-4444-8444-444444444444'
    if change == 'local_order': seal['localOrderId'] = '999'
    if change == 'local_line': seal['lines'][0]['localOrderItemId'] = '999'
    if change == 'line_id': seal['lines'][0]['wooOrderItemId'] = '0'
    if change == 'quantity': seal['lines'][0]['quantity'] = 4
    if change == 'owner': seal['lines'][0]['wooStockOwnerId'] = '902'
    if change == 'variation': seal['lines'][0]['wooVariationId'] = '902'
    if change == 'generation': seal['authority']['generation'] = 2
    if change == 'proof': seal['reservationProofId'] = 'checkout:b4444444-4444-4444-8444-444444444444:reserve'
    if change == 'missing_line': seal['lines'] = []
    if change == 'duplicate_line': seal['lines'].append(deepcopy(seal['lines'][0]))
    if change != 'hash': body = body_for(seal)
    before = stock_snapshot(stock_engine)
    with pytest.raises(ValueError): attach(stock_engine, body)
    with Session(stock_engine) as db:
        assert db.get(Order, int(proof['localOrderId'])).woo_order_id is None
        assert db.get(OrderItem, int(proof['lines'][0]['localOrderItemId'])).woo_order_item_id is None
        assert counts(db)['stock_mutation_requests'] == 1
        assert db.scalar(select(func.count()).select_from(module().ExternalSaleAttachment)) == 0
    assert stock_snapshot(stock_engine) == before


@pytest.mark.parametrize('corruption', ['allocation', 'mapping', 'stock_hash', 'proof', 'orphan', 'collision', 'historical_collision', 'line_collision'])
def test_inconsistent_or_imported_native_identity_is_retained(stock_engine, corruption):
    from app.models import WooItemMapping
    proof, body = prepare(stock_engine)
    with Session(stock_engine) as db:
        if corruption == 'allocation': db.get(AllocationLine, int(proof['allocationLineIds'][0])).quantity_to_allocate = 1
        if corruption == 'mapping': db.scalar(select(WooItemMapping)).active = False
        if corruption == 'stock_hash': db.get(ExternalSale, proof['saleId']).stock_manifest_hash = 'f' * 64
        if corruption == 'proof': db.get(ExternalSale, proof['saleId']).reservation_proof = {**proof, 'localOrderId': '999'}
        if corruption == 'orphan': db.delete(db.get(AllocationLine, int(proof['allocationLineIds'][0])))
        if corruption in {'collision', 'historical_collision', 'line_collision'}:
            old = Order(woo_order_id=int(body['commerce']['wooOrderId']) if corruption != 'line_collision' else 9991,
                is_historical_snapshot=corruption == 'historical_collision')
            old.items.append(OrderItem(woo_order_item_id=int(body['commerce']['lines'][0]['wooOrderItemId'])))
            db.add(old)
        db.commit()
    with pytest.raises(ValueError): attach(stock_engine, body)
    with Session(stock_engine) as db:
        assert db.get(Order, int(proof['localOrderId'])).woo_order_id is None
        assert counts(db)['stock_mutation_requests'] == 1


def test_status_has_no_claim_commit_or_autoflush_and_v1_remains_unsupported(stock_engine):
    proof, body = prepare(stock_engine)
    commits = []
    @event.listens_for(stock_engine, 'commit')
    def committed(_): commits.append(True)
    assert status(stock_engine, proof)['state'] == 'reserved_unattached'
    assert commits == []
    with Session(stock_engine) as db:
        assert counts(db)['stock_mutation_requests'] == 1
    with Session(stock_engine) as db:
        sale = db.get(ExternalSale, proof['saleId'])
        sale.reservation_proof = {**proof, 'version': 1}
        db.commit()
    read = status(stock_engine, proof)
    assert read['state'] == 'reconcile' and read['attachmentSupported'] is False


def test_actual_v1_reservation_has_read_only_unsupported_attachment_status(stock_engine):
    from tests.test_external_checkout_core import command
    proof = reserve(stock_engine, command())
    assert status(stock_engine, proof)['reason'] == 'unsupported_v1'
    with pytest.raises(ValueError): attach(stock_engine, body_for(seal_for(proof)))


@pytest.mark.parametrize('malformed', [[], {'version': 7}, {'version': True}])
def test_malformed_saved_proof_is_reconcile_not_a_v1_or_payment_conclusion(stock_engine, malformed):
    proof, _ = prepare(stock_engine)
    with Session(stock_engine) as db:
        db.get(ExternalSale, proof['saleId']).reservation_proof = malformed
        db.commit()
    read = status(stock_engine, proof)
    assert read['state'] == 'reconcile' and read['reason'] == 'inconsistent_saved_state'
    assert read['attachmentProof'] is None and read['paymentVerified'] is False


def test_status_never_accepts_self_consistent_attachment_for_another_stock_seal(stock_engine):
    proof, body = prepare(stock_engine)
    attach(stock_engine, body)
    with Session(stock_engine) as db:
        row = db.get(module().ExternalSaleAttachment, proof['saleId'])
        changed = json.loads(row.commerce_manifest_text)
        changed['stockManifestHash'] = 'f' * 64
        row.commerce_manifest_text, row.commerce_manifest_hash = module().canonical_commerce(changed)
        row.attachment_proof = {**row.attachment_proof, 'stockManifestHash': 'f' * 64,
            'commerceManifestHash': row.commerce_manifest_hash}
        db.commit()
    assert status(stock_engine, proof)['state'] == 'reconcile'


def test_shared_physical_row_must_cover_aggregate_accepted_demand(stock_engine):
    from app.models import InventoryItemLocation
    from tests.test_external_checkout_segments import segmented_line
    proof = reserve(stock_engine, segmented_command([segmented_line('a', ((1, 2),)), segmented_line('b', ((1, 3),))]))
    seal = seal_for(proof)
    other = deepcopy(seal['lines'][0])
    other.update(saleLineId='b',localOrderItemId=proof['lines'][1]['localOrderItemId'],wooOrderItemId='703',quantity=3)
    seal['lines'].append(other)
    seal['totals'].update(subtotalCents=10000,totalCents=10500,cartTaxCents=500,taxCents=500)
    seal['taxLines'][0]['tax'] = '5.000000'
    with Session(stock_engine) as db:
        db.get(InventoryItemLocation, 1).allocated = 3
        db.commit()
    with pytest.raises(ValueError): attach(stock_engine, body_for(seal))


@pytest.mark.parametrize('change', ['cart_shipping_split', 'discount_tax'])
def test_native_tax_headers_match_their_native_facts_without_attachment_effects(stock_engine, change):
    proof, body = prepare(stock_engine, 'website')
    if change == 'cart_shipping_split':
        body['commerce']['totals']['cartTaxCents'] -= 10000
        body['commerce']['totals']['shippingTaxCents'] += 10000
    else:
        body['commerce']['totals']['discountTaxCents'] = 100000000
    with pytest.raises(ValueError): attach(stock_engine, body_for(body['commerce']), origin='website')
    with Session(stock_engine) as db:
        assert db.get(Order, int(proof['localOrderId'])).woo_order_id is None
        assert db.get(OrderItem, int(proof['lines'][0]['localOrderItemId'])).woo_order_item_id is None
        assert counts(db)['stock_mutation_requests'] == 1
        assert db.scalar(select(func.count()).select_from(module().ExternalSaleAttachment)) == 0
        assert db.scalar(select(func.count()).select_from(module().ExternalSaleCommerceLine)) == 0


@pytest.mark.parametrize('corruption', ['cancelled_header', 'rejected_segment', 'item_underallocated'])
def test_new_attachment_requires_intact_saved_allocation(stock_engine, corruption):
    from app.models import Allocation
    proof, body = prepare(stock_engine)
    with Session(stock_engine) as db:
        if corruption == 'cancelled_header': db.get(Allocation, int(proof['allocationId'])).status = 'cancelled'
        if corruption == 'rejected_segment': db.get(AllocationLine, int(proof['allocationLineIds'][0])).status = 'rejected'
        if corruption == 'item_underallocated': db.get(InventoryItem, 1).allocated = 0
        db.commit()
    before = stock_snapshot(stock_engine)
    with pytest.raises(ValueError): attach(stock_engine, body)
    with Session(stock_engine) as db:
        assert db.get(Order, int(proof['localOrderId'])).woo_order_id is None
        assert db.get(OrderItem, int(proof['lines'][0]['localOrderItemId'])).woo_order_item_id is None
        assert counts(db)['stock_mutation_requests'] == 1
        assert db.scalar(select(func.count()).select_from(module().ExternalSaleAttachment)) == 0
        assert db.scalar(select(func.count()).select_from(module().ExternalSaleCommerceLine)) == 0
    assert stock_snapshot(stock_engine) == before


def test_negative_cart_tax_and_positive_native_total_still_attach(stock_engine):
    proof, _ = prepare(stock_engine, 'website')
    body = body_for(seal_for(proof, 'website', index=2))
    accepted = attach(stock_engine, body, origin='website')
    assert status(stock_engine, proof, origin='website')['attachmentProof'] == accepted


def test_allocation_checks_allow_other_reservations_and_original_replay(stock_engine):
    from app.models import Allocation, InventoryItemLocation
    first, _ = prepare(stock_engine)
    with Session(stock_engine) as db:
        for row_id, extra in [(1, 3), (2, 2)]:
            row = db.get(InventoryItemLocation, row_id)
            row.in_stock += extra
            row.sellable += extra
        item = db.get(InventoryItem, 1)
        item.in_stock += 5
        item.sellable += 5
        db.commit()
    proof = reserve(stock_engine, segmented_command())
    assert proof['allocationId'] != first['allocationId']
    body = body_for(seal_for(proof))
    accepted = attach(stock_engine, body)
    with Session(stock_engine) as db:
        assert db.get(InventoryItem, 1).allocated == 10
        effects = [db.get(AllocationLine, int(identity)) for identity in proof['allocationLineIds']]
        assert [effect.status for effect in effects] == ['partial', 'allocated']
        db.get(Allocation, int(proof['allocationId'])).status = 'cancelled'
        effects[0].status = 'rejected'
        db.get(InventoryItem, 1).allocated = 0
        db.get(ExternalStockAuthority, 1).active = False
        db.commit()
    assert attach(stock_engine, body) == accepted


def test_item_demand_check_refreshes_a_clean_sessions_stale_item(stock_engine):
    proof, body = prepare(stock_engine)
    with Session(stock_engine, expire_on_commit=False) as cached:
        item = cached.get(InventoryItem, 1)
        cached.commit()
        assert item.allocated == 5
        with Session(stock_engine) as changed:
            changed.get(InventoryItem, 1).allocated = 0
            changed.commit()
        with pytest.raises(ValueError):
            module().attach_external_sale(cached, body, service=context(body), composition=composition())
    with Session(stock_engine) as db:
        assert db.get(Order, int(proof['localOrderId'])).woo_order_id is None
        assert counts(db)['stock_mutation_requests'] == 1


def test_late_failure_rolls_back_real_ids_binding_seal_and_claim(stock_engine):
    proof, body = prepare(stock_engine)
    def fail(_session, _context):
        if any(isinstance(row, module().ExternalSaleAttachment) for row in _session.new):
            raise RuntimeError('B2B1 injected late DB flush failure')
    event.listen(Session, 'after_flush', fail)
    try:
        with pytest.raises(RuntimeError, match='late DB flush'): attach(stock_engine, body)
    finally:
        event.remove(Session, 'after_flush', fail)
    with Session(stock_engine) as db:
        assert db.get(Order, int(proof['localOrderId'])).woo_order_id is None
        assert counts(db)['stock_mutation_requests'] == 1
        assert db.scalar(select(func.count()).select_from(module().ExternalSaleAttachment)) == 0


@pytest.mark.parametrize('mode', ['transaction', 'dirty', 'connection'])
def test_attachment_never_joins_or_rolls_back_caller_work(stock_engine, mode):
    proof, body = prepare(stock_engine)
    with stock_engine.connect() as connection:
        with Session(connection if mode == 'connection' else stock_engine) as db:
            if mode == 'transaction': db.begin()
            if mode == 'dirty': db.add(Order(woo_order_id=9999))
            with pytest.raises(ValueError, match='clean Engine-bound'):
                module().attach_external_sale(db, body, service=context(body), composition=composition())
            if mode == 'dirty': assert len(db.new) == 1


@pytest.mark.parametrize('change', ['retired', 'composition', 'principal', 'purpose', 'operation', 'path', 'method', 'actor_type', 'actor_id', 'origin'])
def test_new_effect_requires_exact_server_authority_and_service_context(stock_engine, change):
    proof, body = prepare(stock_engine)
    service, expected = context(body), composition()
    if change == 'retired':
        with Session(stock_engine) as db:
            db.get(ExternalStockAuthority, 1).active = False
            db.commit()
    if change == 'composition': expected = composition(generation=2)
    fields = {'principal': ('service', 'opentin-books-receiving'), 'purpose': ('purpose', 'receiving.references'),
        'operation': ('operation', 'stock.reserve'), 'path': ('path', '/another'), 'method': ('method', 'GET'),
        'actor_type': ('actor_type', 'service'), 'actor_id': ('actor_id', 'not-a-uuid')}
    if change in fields: service = replace(service, **{fields[change][0]: fields[change][1]})
    if change == 'origin': service = context(body, origin='website')
    with pytest.raises(ValueError): attach(stock_engine, body, service=service, expected=expected)
    with Session(stock_engine) as db:
        assert db.get(Order, int(proof['localOrderId'])).woo_order_id is None
        assert counts(db)['stock_mutation_requests'] == 1


def test_unknown_status_and_dirty_read_have_no_side_effects(stock_engine):
    from tests.test_external_checkout_core import command
    fake = command()
    fake['authority'] = fake['expectedAuthority']
    assert status(stock_engine, fake)['state'] == 'not_found'
    with Session(stock_engine) as db:
        assert counts(db)['stock_mutation_requests'] == 0
        db.add(Order(woo_order_id=12345))
        request = {'contract': 'opentin.checkout-status-request', 'version': 2, 'saleId': fake['saleId'],
            'expectedAuthority': fake['authority'], 'commerceInstanceId': fake['commerceInstanceId'], 'environment': fake['environment']}
        with pytest.raises(ValueError, match='pending caller'):
            module().get_external_sale_status(db, request, service=context(request, operation='stock.status'), composition=composition())
        assert len(db.new) == 1


@pytest.mark.parametrize('size', [50, 100])
def test_complete_many_line_commands_and_saved_proofs_fit_transport_budget(stock_engine, size):
    from tests.test_external_checkout_segments import segmented_line
    with Session(stock_engine) as db:
        from app.models import InventoryItemLocation
        row, item = db.get(InventoryItemLocation, 1), db.get(InventoryItem, 1)
        row.in_stock = row.sellable = item.in_stock = item.sellable = size
        db.commit()
    proof = reserve(stock_engine, segmented_command([segmented_line(str(i), ((1, 1),)) for i in range(size)]))
    seal = seal_for(proof)
    seal['lines'] = [dict(deepcopy(seal['lines'][0]),saleLineId=line['saleLineId'],localOrderItemId=line['localOrderItemId'],
        wooOrderItemId=str(10000+i),quantity=1,subtotalCents=100,totalCents=100,subtotalTaxCents=5,taxCents=5,
        taxes={'subtotal':[{'rateId':'1','amount':'0.050000'}],'total':[{'rateId':'1','amount':'0.050000'}]}) for i,line in enumerate(proof['lines'])]
    seal['totals'].update(subtotalCents=size*100,taxCents=size*5,cartTaxCents=size*5,totalCents=size*105)
    seal['taxLines'][0]['tax'] = f'{size*5/100:.6f}'
    body = body_for(seal)
    accepted = attach(stock_engine, body)
    read = status(stock_engine, proof)
    assert all(len(json.dumps(value,ensure_ascii=False,separators=(',',':')).encode()) <= 65536 for value in [body,accepted,read])
    assert len(accepted['lines']) == size


def test_approved_vectors_and_independent_three_language_canonical_bytes():
    for vector in vectors():
        text, hashed = module().canonical_commerce(vector['input'])
        assert text == vector['canonicalUtf8'] and hashed == vector['commerceManifestHash']
    script = "const fs=require('fs');const c=x=>Array.isArray(x)?x.map(c):x&&typeof x==='object'?Object.fromEntries(Object.keys(x).sort().map(k=>[k,c(x[k])])):x;process.stdout.write(JSON.stringify(JSON.parse(fs.readFileSync(0,'utf8')).map(v=>JSON.stringify(c(v.input)))));"
    # Use the node/php on PATH (was hard-coded to one developer's Mac); skip only if a runtime is missing.
    node_bin, php_bin = shutil.which('node'), shutil.which('php')
    if not node_bin or not php_bin:
        pytest.skip('Cross-language canonical check needs node and php on PATH.')
    node = subprocess.run([node_bin, '-e', script], input=json.dumps(vectors(), ensure_ascii=False), text=True, encoding='utf-8', capture_output=True, check=True)
    php_script = '$v=json_decode(stream_get_contents(STDIN),true,512,JSON_THROW_ON_ERROR);function c($x){if(!is_array($x))return $x;if(!array_is_list($x))ksort($x,SORT_STRING);foreach($x as &$v)$v=c($v);return $x;}$o=[];foreach($v as $a)$o[]=json_encode(c($a["input"]),JSON_UNESCAPED_UNICODE|JSON_UNESCAPED_SLASHES|JSON_UNESCAPED_LINE_TERMINATORS|JSON_THROW_ON_ERROR);echo json_encode($o,JSON_THROW_ON_ERROR);'
    php = subprocess.run([php_bin, '-r', php_script], input=json.dumps(vectors(), ensure_ascii=False), text=True, encoding='utf-8', capture_output=True, check=True)
    assert json.loads(node.stdout) == json.loads(php.stdout) == [v['canonicalUtf8'] for v in vectors()]


@pytest.mark.parametrize('change', ['float', 'bool', 'unknown', 'zero', 'decimal', 'negative_zero', 'surrogate', 'counter_fee', 'counter_negative_tax', 'duplicate_id', 'rate', 'rate_sum', 'subtotal_tax', 'oversize'])
def test_strict_native_shape_and_bounds_reject_before_effects(change):
    seal = deepcopy(vectors()[0]['input'])
    if change == 'float': seal['totals']['totalCents'] = 5250.0
    if change == 'bool': seal['lines'][0]['quantity'] = True
    if change == 'unknown': seal['paid'] = True
    if change == 'zero': seal['totals']['totalCents'] = 0
    if change == 'decimal': seal['lines'][0]['taxes']['total'][0]['amount'] = '2.5'
    if change == 'negative_zero': seal['lines'][0]['taxes']['total'][0]['amount'] = '-0.000000'
    if change == 'surrogate': seal['lines'][0]['taxClass'] = '\ud800'
    if change == 'counter_fee': seal['feeLines'] = deepcopy(vectors()[1]['input']['feeLines'])
    if change == 'counter_negative_tax': seal['totals']['cartTaxCents'] = -250
    if change == 'duplicate_id': seal['taxLines'][0]['wooOrderItemId'] = seal['lines'][0]['wooOrderItemId']
    if change == 'rate': seal['lines'][0]['taxes']['total'][0]['rateId'] = '999'
    if change == 'rate_sum': seal['taxLines'][0]['tax'] = '1.000000'
    if change == 'subtotal_tax': seal['lines'][0]['taxes']['subtotal'][0]['amount'] = '1.000000'
    if change == 'oversize': seal['lines'] = [dict(deepcopy(seal['lines'][0]),saleLineId=str(i),localOrderItemId=str(i+1),wooOrderItemId=str(i+1000),taxClass='𝒬'*200) for i in range(100)]
    with pytest.raises(ValueError): module().canonical_commerce(seal)
