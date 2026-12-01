"""Website admission and counter reservations share actual canonical stock effects."""
from copy import deepcopy
from dataclasses import replace
import importlib

import pytest
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.models import InventoryItem, Order, OrderItem, StockMovement
from app.services.woocommerce_orders import commit_remote_order_records
from app.services.picks import commit_pick
from app.services.fulfillments import commit_fulfillment
from app.schemas.picks import PickRequest
from app.schemas.fulfillments import FulfillmentRequest
from tests.test_external_checkout_core import stock_engine, composition, context, command, line, reserve, seed_stock
from tests.test_external_checkout_concurrency import owned_database
from tests.test_private_service import private_client


def body(order=501, quantity=3):
    c=command()
    return {key:c[key] for key in ('expectedAuthority','commerceInstanceId','environment')} | {
        'wooOrderId':str(order), 'lines':[{'wooOrderItemId':str(order+100), 'wooProductId':'901',
            'wooVariationId':None, 'wooStockOwnerId':'901', 'quantity':quantity}]}


def admit(engine, request, origin='website'):
    module=importlib.import_module('app.services.website_checkout')
    service=replace(context(request,origin=origin),operation='stock.website.reserve',
        path='/_services/inventory/v1/website-reservations')
    with Session(engine) as db:
        return module.reserve_website_order(db,request,service=service,composition=composition())


def remote(status):
    return {'id':501,'status':status,'currency':'CAD','total':'31.50','payment_method':'woocommerce_payments',
        'line_items':[{'id':601,'product_id':901,'variation_id':0,'quantity':3,'sku':'B1-1','name':'Invented stock',
            'subtotal':'30.00','total':'30.00','total_tax':'1.50'}]}


def test_website_reserves_before_payment_and_counter_cannot_oversell(stock_engine):
    request=body()
    proof=admit(stock_engine,request)
    assert proof['state']=='reserved' and proof['wooOrderId']=='501'
    assert admit(stock_engine,request)==proof
    with pytest.raises(ValueError,match='Insufficient'):reserve(stock_engine,command([line('counter',1,1,901,3)]))
    counter=reserve(stock_engine,command([line('counter',1,1,901,2)]))
    with Session(stock_engine) as db:
        assert (db.get(InventoryItem,1).in_stock,db.get(InventoryItem,1).allocated)==(5,5)
        assert db.scalar(select(func.count()).select_from(Order))==2
        assert db.scalar(select(func.count()).select_from(StockMovement))==0
        commit_remote_order_records(db,[remote('processing')],['processing'],'website-payment')
        commit_remote_order_records(db,[remote('processing')],['processing'],'duplicate-webhook')
        assert db.scalar(select(func.count()).select_from(Order))==2
        assert db.get(InventoryItem,1).allocated==5
        picked=commit_pick(db,PickRequest(order_ids=[int(proof['localOrderId'])],idempotency_key='website-pick'))
        assert picked.status=='posted',picked.errors
        fulfilled=commit_fulfillment(db,FulfillmentRequest(order_ids=[int(proof['localOrderId'])],idempotency_key='website-fulfill'))
        assert fulfilled.status=='posted',fulfilled.errors
        assert db.get(InventoryItem,1).in_stock==2 and db.get(InventoryItem,1).allocated==2
        assert db.get(OrderItem,int(counter['lines'][0]['localOrderItemId'])).quantity_picked==0


def test_website_cancel_releases_once_and_retry_cannot_reactivate_checkout(stock_engine):
    request=body();admit(stock_engine,request)
    with Session(stock_engine) as db:
        for _ in range(2):commit_remote_order_records(db,[remote('cancelled')],['cancelled'],'website-cancel')
        assert db.get(InventoryItem,1).in_stock==5 and db.get(InventoryItem,1).allocated==0
    with pytest.raises(ValueError,match='terminal|cancel|active'):admit(stock_engine,request)
    assert admit(stock_engine,body(502,5))['state']=='reserved'


def test_changed_website_retry_and_counter_identity_cannot_mutate_admission(stock_engine):
    request=body();proof=admit(stock_engine,request)
    changed=deepcopy(request);changed['lines'][0]['quantity']=4
    with pytest.raises(ValueError):admit(stock_engine,changed)
    with pytest.raises(ValueError,match='website|Website'):admit(stock_engine,body(502),origin='counter')
    assert admit(stock_engine,request)==proof


def test_native_line_order_does_not_swap_product_mappings(stock_engine):
    with Session(stock_engine) as db:
        seed_stock(db,item_id=2,row_id=2,product=902,stock=4);db.commit()
    request=body();request['lines'][0]['wooOrderItemId']='9'
    request['lines'].append({'wooOrderItemId':'10','wooProductId':'902','wooVariationId':None,'wooStockOwnerId':'902','quantity':2})
    proof=admit(stock_engine,request)
    with Session(stock_engine) as db:
        order=db.get(Order,int(proof['localOrderId']))
        assert {line.woo_order_item_id:line.woo_product_id for line in order.items}=={9:901,10:902}
        assert db.get(InventoryItem,1).allocated==3 and db.get(InventoryItem,2).allocated==2


def test_website_and_counter_race_for_one_unit_on_each_database(owned_database):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier
    engine,_,_=owned_database;barrier=Barrier(2)
    def compete(website):
        barrier.wait(5)
        try:
            return admit(engine,body(501,1)) if website else reserve(engine,command([line('last-unit',1,1,901,1)]))
        except ValueError as error:
            assert 'insufficient' in str(error).lower();return None
    with ThreadPoolExecutor(2) as pool:
        futures=[pool.submit(compete,website) for website in (False,True)]
        results=[future.result(timeout=15) for future in futures]
    assert sum(result is not None for result in results)==1
    with Session(engine) as db:
        assert db.get(InventoryItem,1).in_stock==db.get(InventoryItem,1).allocated==1
        assert db.scalar(select(func.count()).select_from(Order))==1


def test_signed_website_reservation_route_uses_the_website_principal(private_client):
    import json
    from app.db.session import get_db
    from app.models.external_checkout import ExternalStockAuthority
    from tests.test_private_service import assertion,HEADER,WEBSITE_KEY
    from tests.test_external_checkout_core import AUTHORITY,COMMERCE
    engine=private_client.test_engine
    with Session(engine) as db:
        db.add(ExternalStockAuthority(id=1,instance_id=AUTHORITY,generation=1,commerce_instance_id=COMMERCE,environment='synthetic',active=True))
        seed_stock(db);db.commit()
    def sessions():
        with Session(engine) as db:yield db
    private_client.app.dependency_overrides[get_db]=sessions
    private_client.app.state.checkout_composition=composition()
    path='/_services/inventory/v1/website-reservations';raw=json.dumps(body(),separators=(',',':')).encode()
    signature=assertion(raw,key=WEBSITE_KEY,service='opentin-woocommerce-website',purpose='stock.website',actorType='service',
        operation='stock.website.reserve',method='POST',path=path)
    response=private_client.post(path,content=raw,headers={HEADER:signature,'content-type':'application/json'})
    assert response.status_code==200,response.text
    assert response.json()['state']=='reserved'
