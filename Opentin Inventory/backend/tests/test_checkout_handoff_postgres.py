"""Native capture-shaped receipts against real, disposable PostgreSQL schemas."""
from dataclasses import replace
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest
from sqlalchemy import event, func, select
from sqlalchemy.orm import Session

from app.models import Fulfillment, InventoryItem, Pick, StockMovement, StockMutationRequest
from app.services.checkout_handoff import handoff_external_sale
from tests.test_checkout_handoff import prepare
from tests.test_checkout_commerce import context
from tests.test_external_checkout_concurrency import owned_database


def receipt(body):
    payment = body['payment']
    payment.update(kind='woopayments_captured', receiptId='native-observation-1', adapterVersion='woopayments-11.3.0',
        intentId='pi_invented', transactionId='pi_invented', chargeIntentId='pi_invented', intentStatus='succeeded',
        requestedAmountCents=5250, capturedAmountCents=5250, chargeId='ch_invented', chargeCurrency='CAD',
        chargeCaptured=True, chargePaid=True, chargeStatus='succeeded', initialRefundAmountCents=0,
        initialRefunded=False, initialRefunds=[], modeContext={'siteId':body['commerceInstanceId'],
            'accountId':'acct_local_fixture','mode':'test','authenticated':True}, frozenMode='test',observedMode='test',
        frozenEnvironment='local_test',currentEnvironment='local_test')
    return body


def apply(engine, composition, body):
    with Session(engine) as db:
        return handoff_external_sale(db,body,composition=composition,
            service=replace(context(body),operation='stock.handoff',path='/_services/inventory/v1/handoffs'),
            test_payments=False,app_env='test',payment_account_id='acct_local_fixture')


def test_postgres_concurrent_native_capture_handoff_deducts_once(owned_database):
    engine,_,schema=owned_database
    if not schema: pytest.skip('PostgreSQL-specific proof.')
    composition,_,_,body=prepare(engine);receipt(body)
    barrier=Barrier(2)
    def compete():
        barrier.wait(5)
        return apply(engine,composition,body)
    with ThreadPoolExecutor(2) as pool:
        futures=[pool.submit(compete) for _ in range(2)]
        results=[future.result(timeout=15) for future in futures]
    assert results[0]==results[1]
    assert apply(engine,composition,body)==results[0]
    with Session(engine) as db:
        item=db.get(InventoryItem,1)
        assert (item.in_stock,item.allocated,item.sellable)==(0,0,0)
        assert db.scalar(select(func.count()).select_from(Pick))==1
        assert db.scalar(select(func.count()).select_from(Fulfillment))==1
        assert db.scalar(select(func.count()).select_from(StockMovement))==2
        assert db.scalar(select(func.count()).select_from(StockMutationRequest))==5


@pytest.mark.parametrize('invalid',['amount','refund','account','mode','intent','capture','verified'])
def test_postgres_invalid_capture_never_deducts_or_records_steps(owned_database,invalid):
    engine,_,schema=owned_database
    if not schema: pytest.skip('PostgreSQL-specific proof.')
    composition,_,_,body=prepare(engine);receipt(body)
    payment=body['payment']
    if invalid=='amount':payment['capturedAmountCents']=5249
    if invalid=='refund':payment['initialRefundAmountCents']=1
    if invalid=='account':payment['modeContext']['accountId']='acct_wrong'
    if invalid=='mode':payment['observedMode']='prod'
    if invalid=='intent':payment['chargeIntentId']='pi_other'
    if invalid=='capture':payment['chargeCaptured']=False
    if invalid=='verified':payment['paymentVerified']=False
    with pytest.raises(ValueError):apply(engine,composition,body)
    with Session(engine) as db:
        assert (db.get(InventoryItem,1).in_stock,db.get(InventoryItem,1).allocated)==(5,5)
        assert db.scalar(select(func.count()).select_from(Pick))==0
        assert db.scalar(select(func.count()).select_from(StockMutationRequest))==2


def test_postgres_late_fulfillment_failure_rolls_back_then_recovers_same_receipt(owned_database):
    engine,_,schema=owned_database
    if not schema: pytest.skip('PostgreSQL-specific proof.')
    composition,_,_,body=prepare(engine);receipt(body)
    def fail(*_):raise RuntimeError('owned late failure')
    event.listen(Fulfillment,'before_insert',fail)
    try:
        with pytest.raises(RuntimeError,match='owned late failure'):apply(engine,composition,body)
    finally:event.remove(Fulfillment,'before_insert',fail)
    with Session(engine) as db:
        assert db.get(InventoryItem,1).in_stock==5
        assert db.scalar(select(func.count()).select_from(Pick))==0
        assert db.scalar(select(func.count()).select_from(StockMutationRequest))==2
    assert apply(engine,composition,body)['state']=='completed'
