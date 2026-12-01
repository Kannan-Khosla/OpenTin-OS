"""Owned file SQLite / random marked PostgreSQL schemas; no public-schema reset."""
import json
import multiprocessing
import os
from pathlib import Path
import time
from uuid import uuid4

from app.core.config import Settings
Settings.model_config['env_file'] = None
from fastapi import HTTPException
import pytest
from sqlalchemy import create_engine, func, select, text
from sqlalchemy.orm import Session

from app.models import Base, InventoryItem, InventoryItemLocation, Order, StockMutationRequest
from app.models.external_checkout import ExternalSale, ExternalStockAuthority
from app.services.external_checkout import reserve_external_sale
from app.services.location_inventory import acquire_inventory_serialization_lock
from tests.test_external_checkout_core import AUTHORITY, COMMERCE, ACTOR, command, composition, context, counts, line, seed_stock

CONTROL = os.environ.get('OPENTIN_CHECKOUT_TEST_DATABASE_URL', 'postgresql+psycopg://kannankhosla@127.0.0.1/postgres')
if 'OPENTIN_CHECKOUT_TEST_DATABASE_URL' in os.environ:
    from sqlalchemy.engine import make_url
    _target = make_url(CONTROL)
    assert _target.host == '127.0.0.1' and _target.database.startswith('opentin_wcpay_local_'), 'Use the owned local checkout database.'


def database_engine(url, schema=None, timeout=5):
    return create_engine(url, connect_args={'options': '-csearch_path=' + schema} if schema else {'timeout': timeout})


@pytest.fixture(params=['sqlite', 'postgresql'])
def owned_database(request, tmp_path):
    schema, marker, control = None, uuid4().hex, None
    if request.param == 'postgresql':
        if os.environ.get('B1_TEST_POSTGRES') != '1':
            pytest.skip('Explicit owned local PostgreSQL proof is not enabled.')
        schema = 'l213b1_' + uuid4().hex
        control = create_engine(CONTROL)
        with control.begin() as connection:
            connection.exec_driver_sql('CREATE SCHEMA ' + schema)
            connection.exec_driver_sql('CREATE TABLE ' + schema + '.l213b1_owner(marker text PRIMARY KEY)')
            connection.execute(text('INSERT INTO ' + schema + '.l213b1_owner VALUES (:marker)'), {'marker': marker})
        url = CONTROL
    else:
        url = 'sqlite:///' + str(tmp_path / 'B1-owned.sqlite')
        (tmp_path / 'L21.3B1-owned.json').write_text(json.dumps({'owner': 'L21.3B1', 'marker': marker}))
    engine = database_engine(url, schema)
    try:
        Base.metadata.create_all(engine)
        with Session(engine) as db:
            db.add(ExternalStockAuthority(id=1, instance_id=AUTHORITY, generation=1,
                commerce_instance_id=COMMERCE, environment='synthetic', active=True))
            seed_stock(db, stock=1)
            db.commit()
        yield engine, url, schema
    finally:
        engine.dispose()
        if schema:
            with control.begin() as connection:
                assert connection.scalar(text('SELECT marker FROM ' + schema + '.l213b1_owner')) == marker
                connection.exec_driver_sql('DROP SCHEMA ' + schema + ' CASCADE')
            control.dispose()
            (tmp_path / 'pg-cleanup.json').write_text(json.dumps({'schema': schema, 'marker_verified': True, 'dropped': True}))


def reservation_worker(url, schema, body, origin, actor, barrier, pipe, timeout=5):
    engine = database_engine(url, schema, timeout)
    try:
        pipe.send({'ready': True, 'pid': os.getpid()})
        barrier.wait(15)
        with Session(engine, autoflush=False) as db:
            proof = reserve_external_sale(db, body, service=context(body, origin=origin, actor=actor), composition=composition())
            pipe.send({'proof': proof})
    except HTTPException as error:
        pipe.send({'error': error.detail, 'type': 'HTTPException'})
    except Exception as error:
        pipe.send({'error': str(error), 'type': type(error).__name__})
    finally:
        engine.dispose()


def run_workers(database, intents, *, timeout=5):
    _engine, url, schema = database
    ctx = multiprocessing.get_context('spawn')
    barrier = ctx.Barrier(len(intents) + 1)
    jobs = []
    try:
        for body, origin, actor in intents:
            receive, send = ctx.Pipe()
            process = ctx.Process(target=reservation_worker, args=(url, schema, body, origin, actor, barrier, send, timeout))
            process.start()
            jobs.append((process, receive))
        for _, pipe in jobs:
            assert pipe.poll(15) and pipe.recv()['ready']
        barrier.wait(15)
        outcomes = []
        for process, pipe in jobs:
            assert pipe.poll(20), 'Reservation worker did not finish.'
            outcomes.append(pipe.recv())
            process.join(5)
            assert not process.is_alive() and process.exitcode == 0
        return outcomes
    finally:
        for process, _ in jobs:
            if process.is_alive():
                process.terminate()
                process.join(5)


def assert_single_reservation(engine):
    with Session(engine) as db:
        assert counts(db) == {'external_sales': 1, 'orders': 1, 'order_items': 1, 'allocations': 1,
            'allocation_lines': 1, 'inventory_audit_events': 1, 'stock_movements': 0, 'stock_mutation_requests': 1}
        assert db.get(InventoryItem, 1).in_stock == 1 and db.get(InventoryItem, 1).allocated == 1
        assert db.get(InventoryItemLocation, 1).in_stock == 1 and db.get(InventoryItemLocation, 1).allocated == 1


def test_independent_counter_and_website_processes_contend_for_the_same_last_unit(owned_database):
    a, b = command([line('unit', 1, 1, 901, 1)]), command([line('unit', 1, 1, 901, 1)])
    outcomes = run_workers(owned_database, [(a, 'counter', ACTOR), (b, 'website', ACTOR)])
    assert sum('proof' in outcome for outcome in outcomes) == 1
    assert sum(outcome.get('type') == 'ValueError' for outcome in outcomes) == 1, outcomes
    assert_single_reservation(owned_database[0])


@pytest.mark.parametrize('change', ['none', 'actor', 'body'])
def test_same_intent_process_race_has_one_immutable_original_proof(owned_database, change):
    body = command([line('unit', 1, 1, 901, 1)])
    actor = 'a3333333-3333-4333-8333-333333333333' if change == 'actor' else ACTOR
    other = json.loads(json.dumps(body))
    if change == 'body': other['lines'][0]['saleLineId'] = 'different'
    outcomes = run_workers(owned_database, [(body, 'counter', ACTOR), (other, 'counter', actor)])
    proofs = [outcome['proof'] for outcome in outcomes if 'proof' in outcome]
    if change != 'none':
        assert len(proofs) == 1 and sum(outcome.get('type') == 'IdempotencyConflict' for outcome in outcomes) == 1
    else:
        assert len(proofs) == 2 and proofs[0] == proofs[1]
    assert_single_reservation(owned_database[0])


def test_public_allocation_refreshes_preloaded_stock_after_receiver_commit(owned_database):
    from app.schemas.allocations import AllocationRequest
    from app.services.allocations import commit_allocation
    engine, _, _ = owned_database
    with Session(engine) as setup:
        ordinary = Order(woo_order_id=71001, woo_status='processing', local_status='open', completion_status='open')
        from app.models import OrderItem
        ordinary.items.append(OrderItem(inventory_item_id=1, quantity_ordered=1, ordered_qty=1, matched_status='matched'))
        setup.add(ordinary)
        setup.commit()
        ordinary_id = ordinary.id
    with Session(engine, autoflush=False) as public:
        stale = public.get(InventoryItem, 1)
        assert stale.sellable == 1
        body = command([line('unit', 1, 1, 901, 1)])
        assert 'proof' in run_workers(owned_database, [(body, 'counter', ACTOR)])[0]
        result = commit_allocation(public, AllocationRequest(order_ids=[ordinary_id], idempotency_key='B1-stale-public'))
        assert result.status == 'rejected' and result.total_quantity_allocated == 0
        assert stale.allocated == 1 and stale.sellable == 0
    with Session(engine) as db:
        assert db.scalar(select(func.count()).select_from(ExternalSale)) == 1
        from app.models import Allocation
        assert db.scalar(select(func.count()).select_from(Allocation)) == 1


def test_busy_command_rolls_back_then_unchanged_intent_recovers_in_a_fresh_process(owned_database):
    engine, url, schema = owned_database
    if schema:
        pytest.skip('SQLite busy is a SQLite-specific retry contract.')
    body = command([line('unit', 1, 1, 901, 1)])
    with Session(engine) as owner:
        acquire_inventory_serialization_lock(owner)
        outcomes = run_workers(owned_database, [(body, 'counter', ACTOR)], timeout=.05)
        assert outcomes[0]['error']['code'] == 'inventory_busy', outcomes
        owner.rollback()
    with Session(engine) as db:
        assert all(value == 0 for value in counts(db).values())
    recovered = run_workers(owned_database, [(body, 'counter', ACTOR)])
    replay = run_workers(owned_database, [(body, 'counter', ACTOR)])
    assert recovered[0]['proof'] == replay[0]['proof']
    assert_single_reservation(engine)


def test_v2_shared_segment_process_race_has_one_all_lines_winner_and_no_partial_loser(owned_database):
    from app.models import InventoryLocation
    from tests.test_external_checkout_segments import segmented_command, segmented_line, assert_segment_bindings
    engine, _, _ = owned_database
    with Session(engine) as db:
        for row_id in [2, 3]:
            db.add(InventoryLocation(id=row_id, warehouse='B2A synthetic', location_code=str(row_id), active=True))
        db.flush()
        for row_id in [2, 3]:
            db.add(InventoryItemLocation(id=row_id, inventory_item_id=1, location_id=row_id,
                active=True, in_stock=2, allocated=0, sellable=2))
        db.get(InventoryItem, 1).in_stock = db.get(InventoryItem, 1).sellable = 5
        db.commit()
    a = segmented_command([segmented_line('a-other', ((3, 1),)), segmented_line('z-shared', ((2, 1), (1, 1)))])
    b = segmented_command([segmented_line('a-other', ((3, 1),)), segmented_line('z-shared', ((2, 1), (1, 1)))])
    outcomes = run_workers(owned_database, [(a, 'counter', ACTOR), (b, 'website', ACTOR)])
    proofs = [outcome['proof'] for outcome in outcomes if 'proof' in outcome]
    assert len(proofs) == 1 and sum(outcome.get('type') == 'ValueError' for outcome in outcomes) == 1, outcomes
    with Session(engine) as db:
        assert counts(db) == {'external_sales': 1, 'orders': 1, 'order_items': 2, 'allocations': 1,
            'allocation_lines': 3, 'inventory_audit_events': 3, 'stock_movements': 0, 'stock_mutation_requests': 1}
        assert [(row.in_stock, row.allocated, row.sellable) for row in db.scalars(select(InventoryItemLocation)
            .order_by(InventoryItemLocation.id))] == [(1, 1, 0), (2, 1, 1), (2, 1, 1)]
        assert_segment_bindings(db, proofs[0])
    # A fresh Session must revalidate the accepted rows; remaining alternate stock is never substituted.
    rejected_body, rejected_origin = (a, 'counter') if proofs[0]['saleId'] == b['saleId'] else (b, 'website')
    stale = run_workers(owned_database, [(rejected_body, rejected_origin, ACTOR)])
    assert stale[0].get('type') == 'ValueError', stale
    with Session(engine) as db:
        assert counts(db)['external_sales'] == counts(db)['stock_mutation_requests'] == 1
        assert [row.allocated for row in db.scalars(select(InventoryItemLocation).order_by(InventoryItemLocation.id))] == [1, 1, 1]
