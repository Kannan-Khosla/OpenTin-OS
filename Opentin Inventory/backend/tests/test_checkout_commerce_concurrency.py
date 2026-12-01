"""Real independent process attachment/recovery in owned marked databases."""
from copy import deepcopy
import multiprocessing
import os

import pytest
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.models import InventoryItem, Order, OrderItem, StockMutationRequest
from app.models.checkout_commerce import ExternalSaleAttachment, ExternalSaleCommerceLine
from tests.test_external_checkout_concurrency import database_engine, owned_database
from tests.test_checkout_commerce import ACTOR, attach, body_for, context, module, prepare, status


def attachment_worker(url, schema, body, actor, barrier, pipe, drop_response=False):
    engine = database_engine(url, schema)
    try:
        pipe.send({'ready': True, 'pid': os.getpid()})
        barrier.wait(15)
        result = attach(engine, body, service=context(body, actor=actor))
        if drop_response:
            os._exit(23)
        pipe.send({'proof': result})
    except Exception as error:
        pipe.send({'type': type(error).__name__, 'error': str(error)})
    finally:
        engine.dispose()


def processes(database, intents, *, drop_response=False):
    _, url, schema = database
    ctx = multiprocessing.get_context('spawn')
    barrier, jobs = ctx.Barrier(len(intents) + 1), []
    try:
        for body, actor in intents:
            receive, send = ctx.Pipe()
            process = ctx.Process(target=attachment_worker, args=(url, schema, body, actor, barrier, send, drop_response))
            process.start()
            jobs.append((process, receive))
        for _, pipe in jobs:
            assert pipe.poll(15) and pipe.recv()['ready']
        barrier.wait(15)
        results = []
        for process, pipe in jobs:
            if drop_response:
                process.join(15)
                assert process.exitcode == 23
            else:
                assert pipe.poll(20), 'Owned attachment worker timed out.'
                results.append(pipe.recv())
                process.join(5)
                assert process.exitcode == 0
        return results
    finally:
        for process, pipe in jobs:
            if process.is_alive():
                process.terminate()
                process.join(5)
            pipe.close()


@pytest.mark.parametrize('conflict', ['none', 'actor', 'body'])
def test_actual_process_attachment_race_has_one_effect_and_stable_proof(owned_database, conflict):
    engine, _, _ = owned_database
    proof, body = prepare(engine)
    other = deepcopy(body)
    if conflict == 'body':
        other['commerce']['wooOrderId'] = '9999'
        other = body_for(other['commerce'])
    actor = 'a3333333-3333-4333-8333-333333333333' if conflict == 'actor' else ACTOR
    outcomes = processes(owned_database, [(body, ACTOR), (other, actor)])
    proofs = [outcome['proof'] for outcome in outcomes if 'proof' in outcome]
    if conflict == 'none':
        assert len(proofs) == 2 and proofs[0] == proofs[1]
    else:
        assert len(proofs) == 1 and sum(outcome.get('type') == 'IdempotencyConflict' for outcome in outcomes) == 1
    with Session(engine) as db:
        assert db.scalar(select(func.count()).select_from(ExternalSaleAttachment)) == 1
        assert db.scalar(select(func.count()).select_from(ExternalSaleCommerceLine)) == 1
        assert db.scalar(select(func.count()).select_from(StockMutationRequest)) == 2
        assert db.get(InventoryItem, 1).in_stock == db.get(InventoryItem, 1).allocated == 5
        assert db.scalar(select(func.count()).select_from(Order)) == db.scalar(select(func.count()).select_from(OrderItem)) == 1
    assert status(engine, proof)['attachmentProof'] == proofs[0]


def test_process_exit_after_commit_before_response_recovers_exact_original(owned_database):
    engine, _, _ = owned_database
    proof, body = prepare(engine)
    processes(owned_database, [(body, ACTOR)], drop_response=True)
    read = status(engine, proof)['attachmentProof']
    assert read is not None
    replay = processes(owned_database, [(body, ACTOR)])
    assert replay[0]['proof'] == read
    with Session(engine) as db:
        assert db.scalar(select(func.count()).select_from(StockMutationRequest)) == 2


def test_actual_pg_and_sqlite_late_binding_insert_failure_rolls_back(owned_database):
    from sqlalchemy import event
    engine, _, _ = owned_database
    proof, body = prepare(engine)
    def fail(_mapper, _connection, _target):
        raise RuntimeError('Owned binding insertion failure after attachment flush')
    event.listen(ExternalSaleCommerceLine, 'before_insert', fail)
    try:
        with pytest.raises(RuntimeError, match='Owned binding insertion'):
            attach(engine, body)
    finally:
        event.remove(ExternalSaleCommerceLine, 'before_insert', fail)
    with Session(engine) as db:
        assert db.scalar(select(func.count()).select_from(ExternalSaleAttachment)) == 0
        assert db.scalar(select(func.count()).select_from(ExternalSaleCommerceLine)) == 0
        assert db.get(Order, int(proof['localOrderId'])).woo_order_id is None
        assert db.get(OrderItem, int(proof['lines'][0]['localOrderItemId'])).woo_order_item_id is None
        assert db.scalar(select(func.count()).select_from(StockMutationRequest)) == 1
    assert attach(engine, body)['state'] == 'attached_reserved'
