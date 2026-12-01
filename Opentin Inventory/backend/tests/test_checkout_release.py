from dataclasses import replace
import importlib

import pytest
from sqlalchemy import func,select
from sqlalchemy.orm import Session
from app.models import InventoryItem,StockMovement
from tests.test_checkout_handoff import prepare,stock_engine
from tests.test_checkout_commerce import context
from tests.test_external_checkout_concurrency import owned_database


def release(engine,composition,body):
    module=importlib.import_module('app.services.checkout_release')
    with Session(engine) as db:return module.release_counter_sale(db,body,composition=composition,
        service=replace(context(body),operation='stock.release',path='/_services/inventory/v1/releases'))


def request(engine):
    composition,reserved,attached,handoff=prepare(engine)
    body={key:handoff[key] for key in ['saleId','expectedAuthority','commerceInstanceId','environment','commerceManifestHash']}
    body['cancellation']={'contract':'opentin.checkout-cancellation','version':1,'saleId':body['saleId'],'wooOrderId':attached['wooOrderId'],
        'commerceManifestHash':body['commerceManifestHash'],'state':'cancelled','unpaidVerified':True,'providerAttempted':False,'intentId':None,'transactionId':None}
    return composition,reserved,body


def test_native_unpaid_cancellation_releases_once_without_a_stock_movement(owned_database):
    stock_engine,_,_=owned_database
    composition,reserved,body=request(stock_engine)
    result=release(stock_engine,composition,body)
    assert result['state']=='cancelled' and result['quantityReleased']==5
    assert release(stock_engine,composition,body)==result
    from app.services.checkout_commerce import get_external_sale_status
    status={'contract':'opentin.checkout-status-request','version':2,'saleId':body['saleId'],
        'expectedAuthority':body['expectedAuthority'],'commerceInstanceId':body['commerceInstanceId'],'environment':body['environment']}
    with Session(stock_engine) as db:
        recovered=get_external_sale_status(db,status,service=context(status,operation='stock.status'),composition=composition)
        assert recovered['state']=='cancelled' and recovered['releaseProof']==result
    with Session(stock_engine) as db:
        assert db.get(InventoryItem,1).in_stock==5 and db.get(InventoryItem,1).allocated==0
        assert db.scalar(select(func.count()).select_from(StockMovement))==0


@pytest.mark.parametrize('invalid',['attempt','intent','order','manifest'])
def test_uncertain_or_mismatched_cancellation_cannot_release_stock(stock_engine,invalid):
    composition,_,body=request(stock_engine)
    if invalid=='attempt':body['cancellation']['providerAttempted']=True
    if invalid=='intent':body['cancellation']['intentId']='pi_unknown'
    if invalid=='order':body['cancellation']['wooOrderId']='99999'
    if invalid=='manifest':body['cancellation']['commerceManifestHash']='f'*64
    with pytest.raises(ValueError):release(stock_engine,composition,body)
    with Session(stock_engine) as db:assert db.get(InventoryItem,1).allocated==5


def test_cancellation_and_paid_handoff_cannot_both_commit(owned_database):
    from concurrent.futures import ThreadPoolExecutor
    from datetime import datetime,timezone
    from threading import Barrier
    from tests.test_checkout_handoff import handoff
    engine,_,schema=owned_database
    if not schema:pytest.skip('PostgreSQL transition contention proof.')
    composition,_,body=request(engine)
    payment={key:value for key,value in body.items() if key!='cancellation'}
    payment['payment']={'kind':'local_test_capture','receiptId':'local-release-race',
        'wooOrderId':body['cancellation']['wooOrderId'],'currency':'CAD','amountCents':5250,
        'paidAt':datetime.now(timezone.utc).isoformat(),'paymentStatus':'paid',
        'paymentVerified':True,'refundedCents':0,'refunds':[]}
    barrier=Barrier(2)
    def compete(cancel):
        barrier.wait(5)
        try:return release(engine,composition,body) if cancel else handoff(engine,composition,payment)
        except ValueError:return None
    with ThreadPoolExecutor(2) as pool:results=list(pool.map(compete,[True,False]))
    assert sum(result is not None for result in results)==1
    with Session(engine) as db:
        item=db.get(InventoryItem,1)
        assert item.allocated==0
        assert item.in_stock==(5 if results[0] else 0)
        assert db.scalar(select(func.count()).select_from(StockMovement))==(0 if results[0] else 2)
