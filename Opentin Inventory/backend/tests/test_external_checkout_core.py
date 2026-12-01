"""Dormant function composition only; no private stock HTTP registration."""
import importlib
import importlib.util
import json
from pathlib import Path
from hashlib import sha256
from uuid import uuid4

import pytest
from sqlalchemy import create_engine, event, func, select
from sqlalchemy.orm import Session

from app.models import Base, Allocation, AllocationLine, InventoryAuditEvent, InventoryItem, InventoryItemLocation, InventoryLocation, Order, OrderItem, StockMovement, StockMutationRequest, WooItemMapping
from app.services.private_service import ServiceContext
from app.services.stock_mutation_guard import IdempotencyConflict

AUTHORITY = 'a1111111-1111-4111-8111-111111111111'
COMMERCE = 'c1111111-1111-4111-8111-111111111111'
ACTOR = 'a2222222-2222-4222-8222-222222222222'

def core_module():
    assert importlib.util.find_spec('app.services.external_checkout') is not None, 'Dormant canonical reservation core is missing.'
    return importlib.import_module('app.services.external_checkout')

def composition(**changes):
    values = dict(authority_instance_id=AUTHORITY, generation=1, commerce_instance_id=COMMERCE, environment='synthetic')
    values.update(changes)
    return core_module().StockComposition(**values)

def context(command, *, origin='counter', actor=ACTOR, operation='stock.reserve'):
    return ServiceContext(service='opentin-books-counter' if origin == 'counter' else 'opentin-woocommerce-website',
        purpose='stock.counter' if origin == 'counter' else 'stock.website', operation=operation,
        method='POST', path='/_services/inventory/v1/reservations', actor_type='human' if origin == 'counter' else 'service',
        actor_id=actor, body_sha256=sha256(json.dumps(command, sort_keys=True, separators=(',', ':')).encode()).hexdigest())

def command(lines=None, **changes):
    values = {'saleId': str(uuid4()), 'expectedAuthority': {'system': 'opentin-fastapi', 'instanceId': AUTHORITY, 'generation': 1},
        'commerceInstanceId': COMMERCE, 'environment': 'synthetic', 'lines': lines or [line('first', 1, 1, 901, 2)]}
    values.update(changes)
    return values

def line(identity, item, row, product, quantity, *, variation=None, owner=None):
    return {'saleLineId': identity, 'inventoryItemId': str(item), 'inventoryItemLocationId': str(row),
        'wooProductId': str(product), 'wooVariationId': str(variation) if variation else None,
        'wooStockOwnerId': str(owner or variation or product), 'quantity': quantity}

def seed_stock(db, item_id=1, row_id=1, product=901, stock=5, *, variation=None):
    physical = InventoryLocation(id=row_id, warehouse='B1 synthetic', location_code=str(row_id), active=True)
    item = InventoryItem(id=item_id, sku='B1-' + str(item_id), active=True, non_inventory=False,
        in_stock=stock, allocated=0, sellable=stock, woo_product_id=product, woo_variation_id=variation,
        woo_product_type='variation' if variation else 'simple', woo_manage_stock=True)
    row = InventoryItemLocation(id=row_id, inventory_item_id=item_id, location_id=row_id, active=True,
        warehouse='B1 synthetic', inventory_location=str(row_id), in_stock=stock, allocated=0, sellable=stock)
    db.add_all([physical, item])
    db.flush()
    db.add_all([row, WooItemMapping(item_id=item_id, woo_product_id=product, woo_variation_id=variation, active=True)])
    db.flush()

@pytest.fixture
def stock_engine(tmp_path):
    core_module()
    engine = create_engine('sqlite:///' + str(tmp_path / 'B1-owned.sqlite'), connect_args={'timeout': .1})
    @event.listens_for(engine, 'connect')
    def foreign_keys(connection, _record):
        connection.execute('PRAGMA foreign_keys=ON')
    Base.metadata.create_all(engine)
    models = importlib.import_module('app.models.external_checkout')
    with Session(engine) as db:
        db.add(models.ExternalStockAuthority(id=1, instance_id=AUTHORITY, generation=1,
            commerce_instance_id=COMMERCE, environment='synthetic', active=True))
        seed_stock(db)
        db.commit()
    yield engine
    engine.dispose()

def reserve(engine, body, *, origin='counter', actor=ACTOR, expected=None, operation='stock.reserve'):
    module = core_module()
    with Session(engine, autoflush=False) as db:
        return module.reserve_external_sale(db, body, service=context(body, origin=origin, actor=actor, operation=operation),
            composition=expected or composition())

def counts(db):
    models = importlib.import_module('app.models.external_checkout')
    return {model.__tablename__: db.scalar(select(func.count()).select_from(model)) for model in
        [models.ExternalSale, Order, OrderItem, Allocation, AllocationLine, InventoryAuditEvent, StockMovement, StockMutationRequest]}


def multi_location_balance_case(engine, *, existing=False):
    with Session(engine) as db:
        item, first = db.get(InventoryItem, 1), db.get(InventoryItemLocation, 1)
        first.in_stock = first.sellable = 4
        item.in_stock = item.sellable = 13
        db.add(InventoryLocation(id=2, warehouse='B1 synthetic', location_code='2', active=True))
        db.flush()
        db.add(InventoryItemLocation(id=2, inventory_item_id=1, location_id=2, active=True,
            warehouse='B1 synthetic', inventory_location='2', in_stock=9, allocated=0, sellable=9))
        db.commit()
    if existing:
        reserve(engine, command([line('existing-a', 1, 1, 901, 1), line('existing-b', 1, 2, 901, 2)]))
        body = command([line('a', 1, 1, 901, 1), line('b', 1, 2, 901, 1), line('c', 1, 1, 901, 1)])
        expected = [('1', '4.000', '1.000', '2.000', '2.000'),
            ('2', '9.000', '2.000', '3.000', '6.000'), ('1', '4.000', '2.000', '3.000', '1.000')]
    else:
        body = command([line('a', 1, 1, 901, 3), line('b', 1, 2, 901, 2)])
        expected = [('1', '4.000', '0.000', '3.000', '1.000'), ('2', '9.000', '0.000', '2.000', '7.000')]
    return body, [dict(zip(['inventoryItemLocationId', 'inStock', 'allocatedBefore', 'allocatedAfter', 'sellableAfter'], values))
        for values in expected]


def assert_multi_location_canonical_state(engine, proof, *, existing=False):
    with Session(engine) as db:
        item = db.get(InventoryItem, 1)
        rows = db.scalars(select(InventoryItemLocation).order_by(InventoryItemLocation.id)).all()
        assert [(row.in_stock, row.allocated, row.sellable) for row in rows] == ([(4, 3, 1), (9, 3, 6)] if existing else [(4, 3, 1), (9, 2, 7)])
        assert (item.in_stock, item.allocated, item.sellable) == ((13, 6, 7) if existing else (13, 5, 8))
        allocation_lines = db.scalars(select(AllocationLine).where(AllocationLine.allocation_id == int(proof['allocationId']))
            .order_by(AllocationLine.id)).all()
        # Canonical AllocationLine snapshots intentionally remain item-wide.
        assert [(row.in_stock_before, row.allocated_before, row.allocated_after, row.sellable_after) for row in allocation_lines] == (
            [(13, 3, 4, 9), (13, 4, 5, 8), (13, 5, 6, 7)] if existing else [(13, 0, 3, 10), (13, 3, 5, 8)])
        audits = db.scalars(select(InventoryAuditEvent).where(InventoryAuditEvent.reference_type == 'allocation',
            InventoryAuditEvent.reference_id == int(proof['allocationId'])).order_by(InventoryAuditEvent.id)).all()
        assert [row.quantity_delta for row in audits] == ([1, 1, 1] if existing else [3, 2])
        assert all(row.previous_in_stock == row.new_in_stock == 13 and row.created_by == ACTOR for row in audits)
        assert db.scalar(select(func.count()).select_from(StockMovement)) == 0


def test_location_balance_proof_reports_each_selected_physical_row(stock_engine):
    body, expected = multi_location_balance_case(stock_engine)
    proof = reserve(stock_engine, body)
    assert_multi_location_canonical_state(stock_engine, proof)
    assert proof['balances'] == expected


def test_location_balance_proof_preserves_repeated_row_progression_with_existing_allocations(stock_engine):
    body, expected = multi_location_balance_case(stock_engine, existing=True)
    proof = reserve(stock_engine, body)
    assert_multi_location_canonical_state(stock_engine, proof, existing=True)
    assert proof['balances'] == expected


def test_location_balance_original_saved_proof_replays_after_later_stock_changes(stock_engine):
    body, expected = multi_location_balance_case(stock_engine, existing=True)
    proof = reserve(stock_engine, body)
    assert_multi_location_canonical_state(stock_engine, proof, existing=True)
    reserve(stock_engine, command([line('later-a', 1, 1, 901, 1), line('later-b', 1, 2, 901, 1)]))
    replay = reserve(stock_engine, body)
    assert replay == proof
    with Session(stock_engine) as db:
        sale = db.get(importlib.import_module('app.models.external_checkout').ExternalSale, body['saleId'])
        mutation = db.scalar(select(StockMutationRequest).where(StockMutationRequest.operation == 'checkout_reserve',
            StockMutationRequest.idempotency_key == proof['proofId']))
        assert sale.reservation_proof == mutation.response_payload == proof
        assert [(row.allocated, row.sellable) for row in db.scalars(select(InventoryItemLocation).order_by(InventoryItemLocation.id))] == [(4, 0), (4, 5)]
    assert replay['balances'] == expected

@pytest.mark.parametrize('origin', ['counter', 'website'])
def test_all_lines_reserve_canonical_rows_and_immutable_proof_without_physical_reduction(stock_engine, origin):
    body = command([line('second', 1, 1, 901, 1), line('first', 1, 1, 901, 2)])
    proof = reserve(stock_engine, body, origin=origin)
    with Session(stock_engine) as db:
        models = importlib.import_module('app.models.external_checkout')
        sale = db.get(models.ExternalSale, body['saleId'])
        order = db.get(Order, sale.local_order_id)
        assert sale.origin == origin and sale.state == 'reserved'
        assert order.woo_order_id is None and order.woo_status == 'pending' and order.date_paid is None and order.payment_method is None
        assert all(row.woo_order_item_id is None for row in order.items)
        assert [row['saleLineId'] for row in sale.line_bindings] == ['first', 'second']
        assert proof == sale.reservation_proof
        assert proof['stockManifestHash'] == sale.stock_manifest_hash
        assert sha256(b'opentin.checkout-stock:v1\n' + sale.stock_manifest_text.encode('ascii')).hexdigest() == sale.stock_manifest_hash
        assert json.loads(sale.stock_manifest_text)['origin'] == origin
        assert db.get(InventoryItem, 1).in_stock == 5 and db.get(InventoryItem, 1).allocated == 3
        assert db.get(InventoryItemLocation, 1).in_stock == 5 and db.get(InventoryItemLocation, 1).allocated == 3
        assert counts(db) == {'external_sales': 1, 'orders': 1, 'order_items': 2, 'allocations': 1,
            'allocation_lines': 2, 'inventory_audit_events': 2, 'stock_movements': 0, 'stock_mutation_requests': 1}
        assert all(row.created_by == ACTOR for row in db.scalars(select(InventoryAuditEvent)).all())
    assert reserve(stock_engine, body, origin=origin) == proof

def test_second_line_shortage_rolls_back_every_canonical_row(stock_engine):
    with Session(stock_engine) as db:
        seed_stock(db, 2, 2, 902, 1)
        db.commit()
    with pytest.raises(ValueError, match='stock|allocat'):
        reserve(stock_engine, command([line('one', 1, 1, 901, 2), line('two', 2, 2, 902, 2)]))
    with Session(stock_engine) as db:
        assert all(value == 0 for value in counts(db).values())
        assert [row.allocated for row in db.scalars(select(InventoryItem).order_by(InventoryItem.id))] == [0, 0]

def test_aggregate_repeated_physical_demand_is_validated_before_any_allocation(stock_engine):
    with pytest.raises(ValueError, match='stock|allocat'):
        reserve(stock_engine, command([line('one', 1, 1, 901, 3), line('two', 1, 1, 901, 3)]))
    with Session(stock_engine) as db:
        assert all(value == 0 for value in counts(db).values())

@pytest.mark.parametrize('change', ['physical_inactive', 'row_inactive', 'physical_missing', 'physical_null',
    'mapping_missing', 'mapping_inactive', 'mapping_duplicate', 'mapping_shared', 'item_inactive', 'unmanaged', 'parent_managed'])
def test_explicit_physical_and_unique_managed_mapping_refusals_leave_no_effects(stock_engine, change):
    with Session(stock_engine) as db:
        item, row = db.get(InventoryItem, 1), db.get(InventoryItemLocation, 1)
        mapping = db.scalar(select(WooItemMapping))
        if change == 'physical_inactive': db.get(InventoryLocation, 1).active = False
        elif change == 'row_inactive': row.active = False
        elif change == 'physical_null': row.location_id = None
        elif change == 'physical_missing':
            row.location_id = None
            db.flush()
            db.delete(db.get(InventoryLocation, 1))
        elif change == 'mapping_missing': db.delete(mapping)
        elif change == 'mapping_inactive': mapping.active = False
        elif change == 'mapping_duplicate': db.add(WooItemMapping(item_id=1, woo_product_id=901, active=True))
        elif change == 'mapping_shared':
            db.add(InventoryItem(id=2, in_stock=0, allocated=0, sellable=0))
            db.flush()
            db.add(WooItemMapping(item_id=2, woo_product_id=901, active=True))
        elif change == 'item_inactive': item.active = False
        elif change == 'unmanaged': item.woo_manage_stock = False
        elif change == 'parent_managed': item.woo_product_type = 'variation'; item.woo_variation_id = 991; mapping.woo_variation_id = 991; item.woo_manage_stock = False
        db.commit()
    body = command([line('first', 1, 1, 901, 2, variation=991, owner=901)]) if change == 'parent_managed' else command()
    with pytest.raises(ValueError): reserve(stock_engine, body)
    with Session(stock_engine) as db:
        assert all(value == 0 for value in counts(db).values())

def test_self_managed_variation_reserves_exact_variation_owner(stock_engine):
    with Session(stock_engine) as db:
        seed_stock(db, 2, 2, 902, 5, variation=992)
        db.commit()
    proof = reserve(stock_engine, command([line('variation', 2, 2, 902, 1, variation=992)]))
    assert proof['lines'][0]['wooStockOwnerId'] == '992'

@pytest.mark.parametrize('mutation', ['actor', 'quantity', 'generation', 'origin'])
def test_changed_accepted_command_or_verified_actor_conflicts(stock_engine, mutation):
    body = command()
    first = reserve(stock_engine, body)
    changed = json.loads(json.dumps(body))
    kwargs = {}
    if mutation == 'actor': kwargs['actor'] = 'a3333333-3333-4333-8333-333333333333'
    elif mutation == 'quantity': changed['lines'][0]['quantity'] = 1
    elif mutation == 'generation': changed['expectedAuthority']['generation'] = 2
    elif mutation == 'origin': kwargs['origin'] = 'website'
    with pytest.raises(IdempotencyConflict): reserve(stock_engine, changed, **kwargs)
    assert reserve(stock_engine, body) == first

def test_historical_replay_survives_retirement_but_new_old_generation_intent_is_denied(stock_engine):
    body = command()
    proof = reserve(stock_engine, body)
    with Session(stock_engine) as db:
        authority = db.get(importlib.import_module('app.models.external_checkout').ExternalStockAuthority, 1)
        authority.active = False
        authority.generation = 2
        db.commit()
    assert reserve(stock_engine, body, expected=composition(generation=2)) == proof
    with pytest.raises(ValueError, match='authority|Authority'):
        reserve(stock_engine, command(), expected=composition(generation=2))

def test_readiness_context_never_authorizes_reservation(stock_engine):
    with pytest.raises(ValueError, match='service|operation|context'):
        reserve(stock_engine, command(), operation='boundary.readiness')

def test_receiver_refuses_caller_session_or_outer_connection_work_without_rollback(stock_engine):
    module = core_module()
    body = command()
    with Session(stock_engine) as db:
        existing = db.get(InventoryItem, 1)
        existing.description = 'B1 caller-owned work'
        with pytest.raises(ValueError, match='clean|transaction|Engine'):
            module.reserve_external_sale(db, body, service=context(body), composition=composition())
        assert existing.description == 'B1 caller-owned work' and db.in_transaction()
        db.commit()
    with stock_engine.connect() as connection:
        transaction = connection.begin()
        connection.execute(InventoryItem.__table__.update().where(InventoryItem.id == 1).values(description='B1 outer-owned work'))
        with Session(bind=connection) as db:
            assert not db.in_transaction()
            with pytest.raises(ValueError, match='clean|transaction|Engine'):
                module.reserve_external_sale(db, body, service=context(body), composition=composition())
            assert transaction.is_active
            assert connection.scalar(select(InventoryItem.description).where(InventoryItem.id == 1)) == 'B1 outer-owned work'
        transaction.rollback()

@pytest.mark.parametrize(('field', 'bad'), [('quantity', True), ('quantity', 1.5), ('quantity', 0), ('quantity', 1001),
    ('inventoryItemId', '01'), ('inventoryItemId', '2147483648'), ('saleLineId', 'café'), ('wooStockOwnerId', None)])
def test_strict_stock_contract_rejects_ambiguous_or_unsupported_values(stock_engine, field, bad):
    body = command()
    body['lines'][0][field] = bad
    with pytest.raises(ValueError): reserve(stock_engine, body)

def test_duplicate_line_ids_and_body_authority_activation_knobs_are_rejected(stock_engine):
    for body in [command([line('same', 1, 1, 901, 1), line('same', 1, 1, 901, 1)]), command(active=True), command(origin='counter')]:
        with pytest.raises(ValueError): reserve(stock_engine, body)


def test_canonical_stock_manifest_has_fixed_cross_language_golden_bytes(stock_engine):
    body = command(saleId='b1111111-1111-4111-8111-111111111111')
    reserve(stock_engine, body)
    expected = ('{"authority":{"generation":1,"instanceId":"a1111111-1111-4111-8111-111111111111","system":"opentin-fastapi"},'
        '"commerceInstanceId":"c1111111-1111-4111-8111-111111111111","contract":"opentin.checkout-stock","environment":"synthetic",'
        '"lines":[{"inventoryItemId":"1","inventoryItemLocationId":"1","quantity":2,"saleLineId":"first",'
        '"wooProductId":"901","wooStockOwnerId":"901","wooVariationId":null}],"origin":"counter",'
        '"saleId":"b1111111-1111-4111-8111-111111111111","version":1}')
    with Session(stock_engine) as db:
        sale = db.get(importlib.import_module('app.models.external_checkout').ExternalSale, body['saleId'])
        assert sale.stock_manifest_text == expected


@pytest.mark.parametrize('change', ['inactive', 'missing', 'commerce', 'environment', 'instance', 'generation'])
def test_new_effect_requires_frozen_expected_tuple_and_active_registry(stock_engine, change):
    models = importlib.import_module('app.models.external_checkout')
    with Session(stock_engine) as db:
        authority = db.get(models.ExternalStockAuthority, 1)
        if change == 'inactive': authority.active = False
        elif change == 'missing': db.delete(authority)
        elif change == 'commerce': authority.commerce_instance_id = 'c2222222-2222-4222-8222-222222222222'
        elif change == 'environment': authority.environment = 'new-environment'
        elif change == 'instance': authority.instance_id = 'a4444444-4444-4444-8444-444444444444'
        elif change == 'generation': authority.generation = 2
        db.commit()
    with pytest.raises(ValueError, match='authority'): reserve(stock_engine, command())
    with Session(stock_engine) as db:
        assert all(value == 0 for value in counts(db).values())


@pytest.mark.parametrize('row_id', [2, 999])
def test_wrong_item_or_missing_explicit_row_never_falls_back_to_an_available_row(stock_engine, row_id):
    with Session(stock_engine) as db:
        seed_stock(db, 2, 2, 902, 5)
        db.commit()
    with pytest.raises(ValueError): reserve(stock_engine, command([line('line', 1, row_id, 901, 1)]))
    with Session(stock_engine) as db:
        assert all(value == 0 for value in counts(db).values())


def test_additive_migration_accepts_bootstrap_creates_missing_and_refuses_incompatible_without_other_changes(stock_engine):
    from alembic.migration import MigrationContext
    from alembic.operations import Operations
    from sqlalchemy import inspect, text
    path = Path(__file__).parents[1] / 'alembic/versions/20261130_0044_external_checkout.py'
    assert path.is_file(), 'Additive checkout migration is missing.'
    spec = importlib.util.spec_from_file_location('b1_migration', path)
    migration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(migration)
    with stock_engine.begin() as connection:
        tables = set(inspect(connection).get_table_names())
        with Operations.context(MigrationContext.configure(connection)):
            migration.upgrade()
        connection.execute(text('DROP TABLE external_sales'))
        connection.execute(text('DROP TABLE external_stock_authority'))
        with Operations.context(MigrationContext.configure(connection)):
            migration.upgrade()
        assert set(inspect(connection).get_table_names()) == tables
        assert connection.scalar(select(InventoryItem.in_stock).where(InventoryItem.id == 1)) == 5
        connection.execute(text('CREATE TRIGGER b1_incompatible AFTER INSERT ON external_sales BEGIN DELETE FROM external_sales; END'))
        with pytest.raises(RuntimeError, match='Incompatible'):
            with Operations.context(MigrationContext.configure(connection)):
                migration.upgrade()
        assert connection.scalar(select(InventoryItem.in_stock).where(InventoryItem.id == 1)) == 5


def test_migration_refuses_changed_check_literal_case(stock_engine):
    from alembic.migration import MigrationContext
    from alembic.operations import Operations
    from sqlalchemy.schema import CreateTable
    from sqlalchemy import text
    table = importlib.import_module('app.models.external_checkout').ExternalSale.__table__
    path = Path(__file__).parents[1] / 'alembic/versions/20261130_0044_external_checkout.py'
    spec = importlib.util.spec_from_file_location('b1_case_migration', path)
    migration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(migration)
    with stock_engine.begin() as connection:
        connection.exec_driver_sql('DROP TABLE external_sales')
        ddl = str(CreateTable(table).compile(dialect=connection.dialect)).replace("'counter'", "'COUNTER'")
        connection.exec_driver_sql(ddl)
        with pytest.raises(RuntimeError, match='Incompatible'):
            with Operations.context(MigrationContext.configure(connection)):
                migration.upgrade()
