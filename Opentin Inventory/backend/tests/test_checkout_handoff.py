"""Local counter handoff, actual database effects and signed service requests."""
from copy import deepcopy
from dataclasses import replace
from datetime import datetime, timezone
import importlib
import importlib.util
import json

from fastapi import HTTPException
import pytest
from sqlalchemy import event, func, select
from sqlalchemy.orm import Session

from app.models import InventoryItem, Order, OrderItem, StockMovement, StockMutationRequest, Pick, Fulfillment
from app.models.external_checkout import ExternalStockAuthority
from app.services.external_checkout import reserve_external_sale
from app.services.checkout_commerce import attach_external_sale, get_external_sale_status
from app.schemas.picks import PickRequest
from app.services.picks import commit_pick
from app.services.woocommerce_orders import commit_remote_order_records
from tests.test_checkout_commerce import body_for, context, seal_for
from tests.test_external_checkout_core import composition, context as reserve_context, stock_engine
from tests.test_external_checkout_segments import add_segment_row, segmented_command
from tests.test_private_service import private_client, assertion, HEADER


def handoff_module():
    assert importlib.util.find_spec('app.services.checkout_handoff'), 'Counter handoff is not implemented.'
    return importlib.import_module('app.services.checkout_handoff')


def prepare(engine):
    add_segment_row(engine)
    with Session(engine) as db:
        db.get(ExternalStockAuthority, 1).environment = 'local_test'
        db.commit()
    comp = composition(environment='local_test')
    reserve_body = segmented_command(environment='local_test')
    with Session(engine) as db:
        reserved = reserve_external_sale(db,reserve_body,service=reserve_context(reserve_body),composition=comp)
    attach_body = body_for(seal_for(reserved))
    with Session(engine) as db:
        attached = attach_external_sale(db,attach_body,service=context(attach_body),composition=comp)
    body = {'saleId':reserved['saleId'],'expectedAuthority':reserved['authority'],
        'commerceInstanceId':reserved['commerceInstanceId'],'environment':'local_test',
        'commerceManifestHash':attached['commerceManifestHash'],
        'payment':{'kind':'local_test_capture','receiptId':'local-capture-1','wooOrderId':attached['wooOrderId'],
            'currency':'CAD','amountCents':5250,'paidAt':datetime.now(timezone.utc).isoformat(),
            'paymentStatus':'paid','paymentVerified':True,'refundedCents':0,'refunds':[]}}
    return comp,reserved,attached,body


def handoff(engine, comp, body, **changes):
    with Session(engine) as db:
        return handoff_module().handoff_external_sale(db,body,
            service=replace(context(body),operation='stock.handoff',path='/_services/inventory/v1/handoffs'),
            composition=comp,test_payments=True,app_env='test',**changes)


def test_actual_counter_handoff_picks_once_fulfills_and_recovers(stock_engine):
    comp,reserved,attached,body=prepare(stock_engine)
    with Session(stock_engine) as db:
        with pytest.raises(HTTPException): commit_pick(db,PickRequest(order_ids=[int(reserved['localOrderId'])],idempotency_key='public-direct'))
    result=handoff(stock_engine,comp,body)
    assert result['state']=='completed' and result['paymentReceiptId']=='local-capture-1'
    assert handoff(stock_engine,comp,body)==result
    with Session(stock_engine) as db:
        assert (db.get(InventoryItem,1).in_stock,db.get(InventoryItem,1).allocated)==(0,0)
        line=db.get(OrderItem,int(reserved['lines'][0]['localOrderItemId']))
        assert line.quantity_picked==line.quantity_fulfilled==line.quantity_stock_reduced==5
        assert db.get(Order,int(reserved['localOrderId'])).completion_status=='completed'
        assert db.scalar(select(func.count()).select_from(StockMovement))==2
        assert db.scalar(select(func.count()).select_from(Pick))==db.scalar(select(func.count()).select_from(Fulfillment))==1
        db.get(ExternalStockAuthority,1).active=False;db.commit()
    assert handoff(stock_engine,comp,body)==result


@pytest.mark.parametrize('invalid',['amount','refund','unpaid','production_test','disabled_test'])
def test_unverified_or_incompatible_payment_has_no_stock_effects(stock_engine,invalid):
    comp,reserved,_,body=prepare(stock_engine)
    if invalid=='amount':body['payment']['amountCents']=5249
    if invalid=='refund':body['payment']['refundedCents']=1
    if invalid=='unpaid':body['payment']['paymentVerified']=False
    with Session(stock_engine) as db:
        with pytest.raises(ValueError):
            handoff_module().handoff_external_sale(db,body,service=replace(context(body),operation='stock.handoff',path='/_services/inventory/v1/handoffs'),
                composition=comp,test_payments=invalid!='disabled_test',app_env='production' if invalid=='production_test' else 'test')
    with Session(stock_engine) as db:
        assert db.get(InventoryItem,1).in_stock==db.get(InventoryItem,1).allocated==5
        assert db.scalar(select(func.count()).select_from(StockMutationRequest))==2


def test_handoff_late_failure_rolls_back_payment_pick_fulfillment_and_steps(stock_engine):
    comp,reserved,_,body=prepare(stock_engine)
    def fail(_mapper,_connection,_target):raise RuntimeError('late fulfillment failure')
    event.listen(Fulfillment,'before_insert',fail)
    try:
        with pytest.raises(RuntimeError,match='late fulfillment'):handoff(stock_engine,comp,body)
    finally:event.remove(Fulfillment,'before_insert',fail)
    with Session(stock_engine) as db:
        assert db.get(InventoryItem,1).in_stock==db.get(InventoryItem,1).allocated==5
        assert db.get(Order,int(reserved['localOrderId'])).date_paid is None
        assert db.scalar(select(func.count()).select_from(Pick))==0
        assert db.scalar(select(func.count()).select_from(StockMutationRequest))==2


def test_public_empty_command_cannot_claim_private_step(stock_engine):
    with Session(stock_engine) as db:
        with pytest.raises(ValueError):commit_pick(db,PickRequest(idempotency_key='checkout:00000000-0000-4000-8000-000000000001:pick'))
    with Session(stock_engine) as db:assert db.scalar(select(func.count()).select_from(StockMutationRequest))==0


@pytest.mark.parametrize('history',[False,True])
def test_tagged_early_and_attached_echo_never_imports_or_releases(stock_engine,history):
    comp,reserved,attached,body=prepare(stock_engine)
    def remote(id):return {'id':id,'status':'cancelled','currency':'CAD','total':'52.50','line_items':[],
        'meta_data':[{'key':'_opentin_mb_inventory_authority','value':{'system':'opentin-fastapi'}},
            {'key':'_opentin_mb_sale_id','value':reserved['saleId']}]}
    with Session(stock_engine) as db:
        _,summary=commit_remote_order_records(db,[remote(9999),remote(int(attached['wooOrderId']))],['cancelled'],'local-echo-test',snapshot_only=history)
        assert summary.create_count==0
    with Session(stock_engine) as db:
        assert db.scalar(select(func.count()).select_from(Order))==1
        assert db.get(InventoryItem,1).allocated==5
        assert db.get(Order,int(reserved['localOrderId'])).woo_status=='pending'


def test_actual_signed_http_catalogue_reserve_attach_handoff_and_status(private_client):
    from app.db.session import get_db
    from tests.test_external_checkout_core import AUTHORITY, COMMERCE, seed_stock
    engine=private_client.test_engine
    with Session(engine) as db:
        db.add(ExternalStockAuthority(id=1,instance_id=AUTHORITY,generation=1,commerce_instance_id=COMMERCE,environment='local_test',active=True))
        seed_stock(db);db.commit()
    add_segment_row(engine)
    def session():
        with Session(engine,autoflush=False) as db:yield db
    private_client.app.dependency_overrides[get_db]=session
    private_client.app.state.checkout_composition=composition(environment='local_test')
    private_client.app.state.checkout_test_payments=True
    def post(path,operation,body):
        raw=json.dumps(body,separators=(',',':'),ensure_ascii=False).encode()
        return private_client.post(path,content=raw,headers={HEADER:assertion(raw,operation=operation,method='POST',path=path),'content-type':'application/json'})
    root='/_services/inventory/v1/'
    catalogue=post(root+'catalogue','stock.catalogue',{})
    assert catalogue.status_code==200,catalogue.text
    assert catalogue.json()['products'][0]['available']==5 and catalogue.json()['products'][0]['currentPriceCents'] is None
    from tests.test_external_checkout_core import command
    assert post(root+'reservations','stock.reserve',command(environment='local_test')).status_code==422
    reserved=post(root+'reservations','stock.reserve',segmented_command(environment='local_test'))
    assert reserved.status_code==200,reserved.text
    attached=post(root+'attachments','stock.attach',body_for(seal_for(reserved.json())))
    assert attached.status_code==200,attached.text
    proof=reserved.json()
    body={'saleId':proof['saleId'],'expectedAuthority':proof['authority'],'commerceInstanceId':proof['commerceInstanceId'],
        'environment':'local_test','commerceManifestHash':attached.json()['commerceManifestHash'],
        'payment':{'kind':'local_test_capture','receiptId':'http-local-receipt','wooOrderId':attached.json()['wooOrderId'],
            'currency':'CAD','amountCents':5250,'paidAt':datetime.now(timezone.utc).isoformat(),'paymentStatus':'paid','paymentVerified':True,'refundedCents':0,'refunds':[]}}
    result=post(root+'handoffs','stock.handoff',body)
    assert result.status_code==200,result.text
    request={'contract':'opentin.checkout-status-request','version':2,'saleId':proof['saleId'],
        'expectedAuthority':proof['authority'],'commerceInstanceId':proof['commerceInstanceId'],'environment':'local_test'}
    recovered=post(root+'checkout-status','stock.status',request)
    assert recovered.status_code==200,recovered.text
    assert recovered.json()['state']=='completed' and recovered.json()['paymentVerified'] is True
    assert recovered.json()['handoffProof']==result.json()
    del private_client.app.state.checkout_composition
    assert post(root+'catalogue','stock.catalogue',{}).status_code==503


def test_signed_webhook_acknowledges_quarantined_legacy_marker_without_order(stock_engine):
    from app.services.woocommerce_webhooks import process_order_webhook
    from app.models import WooCommerceSyncError, WooCommerceWebhookDelivery
    from tests.test_woocommerce_webhook_api import signed_delivery, webhook_settings
    payload={'id':9911,'status':'pending','line_items':[],
        'meta_data':[{'key':'_opentin_minute_book_sale_id','value':'invented-early-sale'}]}
    raw,headers=signed_delivery(payload,source='https://merchant.invalid/')
    settings=webhook_settings(woocommerce_base_url='https://merchant.invalid/',woocommerce_allowed_host='merchant.invalid')
    with Session(stock_engine) as db:
        result=process_order_webhook(db,settings,raw,{k.lower():v for k,v in headers.items()},'application/json')
        assert result.status=='ignored' and result.local_order_id is None
    with Session(stock_engine) as db:
        assert db.scalar(select(func.count()).select_from(Order))==0
        assert db.scalar(select(WooCommerceSyncError)).raw_payload==payload
        assert db.scalar(select(WooCommerceWebhookDelivery)).processing_status=='ignored'
