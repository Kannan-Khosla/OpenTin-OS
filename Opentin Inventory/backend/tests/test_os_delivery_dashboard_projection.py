"""Delivery/dashboard boundary through signed requests and invented SQLite rows."""
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from dataclasses import replace
import os
import json
import re

import pytest
from sqlalchemy import event, select
from sqlalchemy.orm import Session

from app.api.route import SAFE_ERROR
from app.models.inventory import InventoryAuditEvent, InventoryItem, StockMovement, MovementType
from app.models.orders import Order, OrderItem
from app.models.routes import Route, RouteStop
from tests.test_os_auth import inventory_capabilities, os_client  # noqa: F401
from tests.test_os_catalogue_stock_projection import catalogue, persisted, private  # noqa: F401
from tests.test_os_orders_projection import orders, request, exact, REVENUE, LINE_PRICE, TAX  # noqa: F401


@pytest.fixture(autouse=True)
def no_provider_transport(monkeypatch):
    import httpx
    import socket
    def blocked(*args, **kwargs): pytest.fail('Network transport must remain disabled.')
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
    for amount in (REVENUE, LINE_PRICE, TAX): assert str(amount).encode() not in response.content
    return result


@pytest.fixture
def frozen_clock(monkeypatch):
    import app.services.dashboard as dashboard
    class Clock(datetime):
        @classmethod
        def now(cls, tz=None): return cls(2026, 11, 28, 12, tzinfo=timezone.utc)
    monkeypatch.setattr(dashboard, 'datetime', Clock)


@pytest.mark.parametrize('path', ['/api/dashboard', '/api/dashboard/summary', '/api/dashboard/activity',
    '/api/dashboard/warnings', '/api/routes', '/api/routes/candidates'])
def test_empty_operational_reads_are_available(os_client, path, frozen_clock):
    full = request(os_client, 'GET', path, finance=True)
    response = request(os_client, 'GET', path)
    expected = full.json()
    if path in ['/api/dashboard', '/api/dashboard/summary']:
        expected['inventory_health'].pop('total_inventory_value')
        expected['inventory_health'].pop('damage_loss_value_this_month')
    assert operational(response) == expected
    exact(response, expected)


@pytest.mark.parametrize('path', ['/api/dashboard', '/api/dashboard/summary', '/api/dashboard/activity', '/api/dashboard/warnings'])
@pytest.mark.parametrize('limit', [1, 2, 100])
def test_restricted_dashboard_excludes_audit_query_before_mixed_limit(os_client, frozen_clock, path, limit):
    client = os_client
    now = datetime(2026, 11, 27, tzinfo=timezone.utc)
    with Session(client.test_engine) as db:
        item = InventoryItem(sku='AUDIT-FIXTURE', description='Operational item', in_stock=2, allocated=0, sellable=2, unit_cost=3)
        db.add(item); db.flush()
        for index in range(3):
            db.add(StockMovement(inventory_item_id=item.id, sku=item.sku, movement_type=MovementType.receiving,
                quantity_change=1, created_at=now-timedelta(minutes=index), notes='not displayed'))
        db.commit(); item_id=item.id
    target=path + '?limit=' + str(limit)
    before=operational(request(client, 'GET', target))
    with Session(client.test_engine) as db:
        db.add(InventoryAuditEvent(item_id=item_id, sku='AUDIT-FIXTURE', event_type='receiving_unit_cost_update',
            quantity_delta=0, previous_in_stock=2, new_in_stock=2, previous_allocated=0, new_allocated=0,
            previous_sellable=2, new_sellable=2, notes='Unit cost changed from 19 to 3 during receiving.',
            created_at=now-timedelta(seconds=30)))
        db.commit()
    saved=persisted(client); queries=[]
    def capture(conn,cursor,statement,parameters,context,executemany): queries.append(statement)
    event.listen(client.test_engine,'before_cursor_execute',capture)
    try: response=request(client,'GET',target)
    finally: event.remove(client.test_engine,'before_cursor_execute',capture)
    assert not any('inventory_audit_events' in statement.lower() for statement in queries), queries
    assert operational(response) == before
    ordinary=request(client,'GET','/api/dashboard/activity?limit=100',finance=True)
    assert any(row['type']=='audit_event' for row in ordinary.json())
    assert persisted(client)==saved


def test_exact_twenty_registered_contracts_and_capabilities(os_client):
    from fastapi.routing import iter_route_contexts
    from app.services import route_policy
    from app.services.response_contracts import valid_tree
    expected={*{('GET','/api/dashboard'+suffix) for suffix in ['', '/summary','/activity','/warnings']},
        *{('GET','/api/routes'+suffix) for suffix in ['', '/candidates','/{route_id}','/{route_id}/map']},
        *{('POST','/api/routes'+suffix) for suffix in ['/open-orders/plan','/preview','/commit','/{route_id}/stops/reorder',
            '/{route_id}/geocode/preview','/{route_id}/geocode/commit','/{route_id}/optimize/preview',
            '/{route_id}/optimize/commit','/{route_id}/finalize','/{route_id}/cancel']},
        ('PATCH','/api/routes/{route_id}'),('PATCH','/api/routes/{route_id}/stops/{stop_id}')}
    actual={(method,ctx.path) for ctx in iter_route_contexts(os_client.app.routes) for method in ctx.methods or ()}
    assert expected <= actual and len(expected)==20
    for key in expected:
        policy=route_policy.ROUTE_POLICIES[key]
        assert policy.required_capabilities==('inventoryRead' if key[0]=='GET' else 'inventoryStockWrite',)
        assert policy.restricted_tree is not None and valid_tree(policy.restricted_tree)
        assert policy.error_tree is not None and valid_tree(policy.error_tree)
    from app.services.delivery_dashboard_contracts import CONTRACTS
    assert set(CONTRACTS)==expected


@pytest.fixture
def delivery(orders):
    client, order_id, line_id, items, location=orders
    with Session(client.test_engine) as db:
        order=db.get(Order,order_id);order.local_status='fulfilled';order.completion_status='open'
        order.shipping_address_1='1 Fixture Lane';order.shipping_city='Calgary';order.shipping_state='AB'
        order.shipping_zip='t2a 0b1';order.shipping_country='CA'
        line=db.get(OrderItem,line_id);line.quantity_allocated=line.quantity_picked=line.quantity_fulfilled=2
        other=Order(woo_order_id=502,woo_order_number='SYNTHETIC-502',woo_status='completed',local_status='partially_fulfilled',
            customer_name='Second Recipient',customer_email='second@example.invalid',shipping_summary={},total=TAX,
            shipping_address_1='2 Fixture Lane',shipping_city='Edmonton',shipping_zip='T5A 0A1')
        other.items=[OrderItem(inventory_item_id=items[0],line_number=1,sku='B2-A',quantity_ordered=2,
            quantity_allocated=2,quantity_picked=2,quantity_fulfilled=1,matched_status='matched')]
        db.add(other);db.commit();ids=[order_id,other.id]
    return client,ids,items


def route_payload(ids):
    return {'route_date':'2026-11-28','route_name':'Fixture Route','driver_name':'Invented Driver',
        'vehicle_name':'Fixture Van','order_ids':ids,'notes':'Operational route note','created_by':'untrusted-client-label'}


def create_route(client,ids):
    result=operational(request(client,'POST','/api/routes/commit',json=route_payload(ids)))
    assert result['status']=='draft' and result['total_stops']==len(ids)
    return result['route_id']


def expected_detail(full):
    value=deepcopy(full)
    for stop in value['stops']:
        stop.pop('order_total');stop.pop('geocode_error')
        if stop['shipping_summary'] is not None:
            stop['shipping_summary']={key:v for key,v in stop['shipping_summary'].items() if key in {
                'first_name','last_name','company','address_1','address_2','city','state','postcode','country','email','phone'}}
    return value


@pytest.mark.parametrize('role',['owner','staff'])
def test_candidates_previews_details_maps_and_private_amounts(delivery,role):
    client,ids,_=delivery
    path='/api/routes/candidates?page_size=1&page=999'
    before=persisted(client);full=request(client,'GET',path,finance=True);expected=full.json()
    for candidate in expected['candidates']:
        candidate.pop('order_total')
        candidate['shipping_summary']={k:v for k,v in candidate['shipping_summary'].items() if k in {'address_1','city'}}
    result=operational(request(client,'GET',path,role=role));assert result==expected;exact(request(client,'GET',path),expected)
    assert result['total_candidates']==2 and result['returned_count']==1 and result['page']==2
    payload=route_payload(ids);full=request(client,'POST','/api/routes/preview',finance=True,json=payload)
    expected=full.json()
    for stop in expected['preview_route']['stops']:
        stop['shipping_summary']={k:v for k,v in stop['shipping_summary'].items() if k in {'address_1','city'}}
    assert operational(request(client,'POST','/api/routes/preview',role=role,json=payload))==expected
    assert expected['valid_orders']==2 and expected['warnings']==['Order is partially fulfilled.']
    assert persisted(client)==before
    route_id=create_route(client,ids);saved=persisted(client)
    path=f'/api/routes/{route_id}';full=request(client,'GET',path,finance=True)
    result=operational(request(client,'GET',path,role=role));assert result==expected_detail(full.json())
    assert result['notes']=='Operational route note' and result['created_by']=='admin@opentin.ca'
    assert result['stops'][0]['latitude'] is None and result['stops'][1]['shipping_summary']=={}
    mapped=operational(request(client,'GET',path+'/map',role=role))
    assert mapped==request(client,'GET',path+'/map',finance=True).json()
    assert mapped['missing_coordinates_count']==2 and mapped['provider_config_public']=={'provider':'disabled','configured':False}
    assert request(client,'GET',path,finance=True).content==full.content
    assert persisted(client)==saved


def test_route_mutations_preserve_real_fields_and_existing_lifecycle(delivery):
    client,ids,items=delivery;route_id=create_route(client,ids);base=f'/api/routes/{route_id}'
    detail=operational(request(client,'GET',base));stop_ids=[s['id'] for s in detail['stops']]
    updated=operational(request(client,'PATCH',base,json={'route_name':'Updated name','driver_name':'Driver B','notes':'Public note'}))
    assert updated['route_name']=='Updated name' and updated['driver_name']=='Driver B' and updated['notes']=='Public note'
    reordered=operational(request(client,'POST',base+'/stops/reorder',json={'ordered_stop_ids':stop_ids[::-1]}))
    assert [s['id'] for s in reordered['stops']]==stop_ids[::-1]
    assert [s['stop_sequence'] for s in reordered['stops']]==[1,2]
    updated=operational(request(client,'PATCH',base+'/stops/'+str(stop_ids[0]),json={'latitude':0,'longitude':-114.07,
        'address_2':'Unit A','delivery_notes':'Front door','internal_notes':'Call first'}))
    stop=next(s for s in updated['stops'] if s['id']==stop_ids[0])
    assert stop['latitude']==0 and stop['longitude']==-114.07 and stop['geocode_status']=='manual'
    assert stop['address_2']=='Unit A' and stop['delivery_notes']=='Front door' and stop['internal_notes']=='Call first'
    saved=persisted(client)
    bad=operational(request(client,'POST',base+'/stops/reorder',json={'ordered_stop_ids':[stop_ids[0],stop_ids[0]]}),400)
    assert bad=={'detail':'Stop IDs must not contain duplicates.'}
    bad=operational(request(client,'POST',base+'/stops/reorder',json={'ordered_stop_ids':stop_ids[:1]}),400)
    assert bad=={'detail':'Reorder request must include every stop on the route exactly once.'}
    assert persisted(client)==saved
    finalized=operational(request(client,'POST',base+'/finalize'));assert finalized['status']=='finalized'
    saved=persisted(client)
    assert operational(request(client,'POST',base+'/finalize'))['errors']==['Only draft routes can be finalized.']
    assert persisted(client)==saved
    cancelled=operational(request(client,'POST',base+'/cancel'));assert cancelled['status']=='cancelled'
    with Session(client.test_engine) as db:
        route=db.get(Route,route_id)
        assert route.finalized_at and route.cancelled_at and len(route.stops)==2
        assert float(db.get(InventoryItem,items[0]).unit_cost)==9182.73
    # This service has no request-proof replay: an active route rejects a duplicate commit.
    new_id=create_route(client,ids)
    assert new_id!=route_id
    saved=persisted(client)
    duplicate=operational(request(client,'POST','/api/routes/commit',json=route_payload(ids)))
    assert duplicate['status']=='rejected' and duplicate['errors']==['Order is already assigned to a non-cancelled route.']*2
    assert persisted(client)==saved


@pytest.mark.parametrize('configured',[False,True])
@pytest.mark.parametrize('action',['geocode/preview','geocode/commit','optimize/preview','optimize/commit'])
def test_provider_stubs_keep_finite_no_call_messages(delivery,configured,action):
    client,ids,_=delivery;route_id=create_route(client,ids)
    provider='fixture-provider' if configured else 'disabled'
    client.test_settings.route_geo_provider=provider;client.test_settings.route_optimization_provider=provider
    client.test_settings.route_map_provider=provider
    # Service get_settings is the same test settings object used by real dependency overrides.
    from app.core.config import get_settings
    from unittest.mock import patch
    with patch('app.services.routes.get_settings',return_value=client.test_settings):
        saved=persisted(client)
        result=operational(request(client,'POST',f'/api/routes/{route_id}/'+action))
        assert result['provider']==provider
        if not configured:
            expected='No geocoding provider configured. Manual coordinates can be entered.' if action.startswith('geocode') else 'No optimization provider configured.'
        elif action.endswith('preview'):expected='Provider abstraction is configured; no external call was made by preview.'
        else:expected='Provider integration is not enabled for live calls in this MVP.'
        assert result['message']==expected and result['status']==('preview' if configured and action.endswith('preview') else 'disabled')
        if configured and action=='optimize/commit':
            with Session(client.test_engine) as db: assert db.get(Route,route_id).optimization_status=='provider_not_enabled'
        else: assert persisted(client)==saved
        mapped=operational(request(client,'GET',f'/api/routes/{route_id}/map'))
        assert mapped['provider_config_public']=={'provider':provider,'configured':configured}


@pytest.mark.parametrize('method,suffix,payload', [('GET','',None),('GET','/map',None),('PATCH','',{}),
    ('POST','/stops/reorder',{'ordered_stop_ids':[]}),('PATCH','/stops/99',{}),
    *[('POST','/'+action,None) for action in ['geocode/preview','geocode/commit','optimize/preview','optimize/commit','finalize','cancel']]])
def test_actual_route_not_found_errors(os_client,method,suffix,payload):
    result=operational(request(os_client,method,'/api/routes/999'+suffix,**({'json':payload} if payload is not None else {})),404)
    assert result=={'detail':'Route stop not found' if suffix=='/stops/99' else 'Route not found'}


@pytest.mark.parametrize('variant',['missing','duplicate','historical','status','no-quantity','no-contact','empty'])
def test_actual_route_preview_and_rejected_commit_variants(delivery,variant):
    client,ids,_=delivery;selected=ids[:1]
    with Session(client.test_engine) as db:
        order=db.get(Order,ids[0])
        if variant=='missing':selected=[999]
        elif variant=='duplicate':selected=[ids[0],ids[0]]
        elif variant=='historical':order.is_historical_snapshot=True
        elif variant=='status':order.local_status='open'
        elif variant=='no-quantity':order.items[0].quantity_picked=order.items[0].quantity_fulfilled=0
        elif variant=='no-contact':order.shipping_summary={};order.customer_name=order.customer_email=None
        elif variant=='empty':selected=[]
        db.commit()
    saved=persisted(client);payload=route_payload(selected)
    for action in ['preview','commit']:
        full=request(client,'POST','/api/routes/'+action,finance=True,json=payload)
        result=operational(request(client,'POST','/api/routes/'+action,json=payload))
        expected=full.json()
        if action=='preview':
            for stop in expected['preview_route']['stops']:
                if stop['shipping_summary'] is not None:
                    stop['shipping_summary']={k:v for k,v in stop['shipping_summary'].items() if k in {'address_1','city'}}
        assert result==expected and (result['errors'] or variant=='empty' and action=='preview')
    assert persisted(client)==saved


@pytest.mark.parametrize('drivers,return_to_start',[(1,False),(1,True),(3,False),(50,True)])
def test_local_planner_preserves_balancing_postal_groups_links_and_all_warning_templates(os_client,drivers,return_to_start):
    from tests.test_routes_api import seed_open_delivery_order
    from urllib.parse import parse_qs,urlparse
    client=os_client
    ids=[seed_open_delivery_order(client,index,postal_code=postal) for index,postal in enumerate(
        ['t5a 0a1','T5A0A2','T5A 0A3','T5B 0B1','T5B 0B2','T5B 0B3','T6C 0C1','T6C 0C2','T6C 0C3'],1)]
    excluded=seed_open_delivery_order(client,20,address=False)
    seed_open_delivery_order(client,21,local_status='completed')
    payload={'start_address':'  100 Invented Warehouse  ','driver_count':drivers,'return_to_start':return_to_start}
    saved=persisted(client);full=request(client,'POST','/api/routes/open-orders/plan',finance=True,json=payload)
    result=operational(request(client,'POST','/api/routes/open-orders/plan',json=payload))
    assert result==full.json();exact(request(client,'POST','/api/routes/open-orders/plan',json=payload),full.json())
    assert result['assignment_method']=='balanced_by_postal_area' and result['start_address']=='100 Invented Warehouse'
    assert result['total_open_orders']==10 and result['routable_order_count']==9 and result['excluded_order_count']==1
    assert result['effective_driver_count']==min(drivers,9)
    assert result['excluded_orders'][0]['order_id']==excluded
    assert {stop['order_id'] for driver in result['drivers'] for stop in driver['stops']}==set(ids)
    counts=[driver['stop_count'] for driver in result['drivers']];assert max(counts)-min(counts)<=1
    assert result['warnings'][0]=='1 open order(s) were excluded because their delivery address is incomplete.'
    if drivers==50: assert result['warnings'][1]=='Only 9 driver route(s) were created because there are 9 routable open order(s).'
    if drivers==3: assert [[s['postal_area'] for s in driver['stops']] for driver in result['drivers']]==[['T5A']*3,['T5B']*3,['T6C']*3]
    if drivers==1:
        parts=3+int(return_to_start)
        assert result['warnings'][-1]==f'Driver 1 is split into {parts} Google Maps parts so every link works reliably on iPhone and Android.'
    for driver in result['drivers']:
        for link in driver['google_maps_links']:
            assert link['stop_count']<=4
            assert urlparse(link['url']).netloc=='www.google.com'
            query=parse_qs(urlparse(link['url']).query);assert query['api']==['1'] and query['travelmode']==['driving']
        assert driver['google_maps_links'][-1]['returns_to_start']==return_to_start
    assert persisted(client)==saved


def test_saved_warning_variants_preserve_public_details_and_omit_sync_diagnostics(orders,frozen_clock):
    from app.models.woocommerce import WooCommerceSyncRun,WooCommerceSyncError
    from app.models.imports import ImportJob
    client,order_id,line_id,items,_=orders
    with Session(client.test_engine) as db:
        item=db.get(InventoryItem,items[0]);item.sku=None;item.in_stock=item.allocated=item.sellable=0
        item.under_par=True;item.default_location=item.inventory_location=None;item.unit_cost=item.sales_price=None
        line=db.get(OrderItem,line_id);line.matched_status='unmatched';line.quantity_picked=3
        run=WooCommerceSyncRun(sync_type='products',status='failed');db.add(run);db.flush()
        db.add(WooCommerceSyncError(sync_run_id=run.id,sku='PUBLIC-SYNC-SKU',fingerprint='invented',
            error_message=f'Provider credential/SQL diagnostic with amount {REVENUE}',raw_payload={'cost':TAX}))
        db.add(ImportJob(file_name='invented-import.csv',failed_rows=3))
        db.commit()
    saved=persisted(client);full=request(client,'GET','/api/dashboard/warnings',finance=True)
    result=operational(request(client,'GET','/api/dashboard/warnings'));groups={g['code']:g for g in result}
    assert set(groups)=={'items_missing_sku','items_under_par',
        'items_missing_default_location','items_missing_unit_cost','items_missing_sales_price','orders_unmatched_lines',
        'orders_impossible_quantities','woo_sync_errors','import_failed_rows'}
    assert groups['items_missing_sku']['sample_records'][0]['detail']=='Invented product B2-A'
    assert groups['orders_unmatched_lines']['sample_records'][0]['detail']=='Invented Recipient'
    assert groups['import_failed_rows']['sample_records'][0]['detail']=='3 failed row(s)'
    assert groups['woo_sync_errors']['sample_records'][0]=={'id':1,'label':'PUBLIC-SYNC-SKU'}
    expected=full.json()
    next(g for g in expected if g['code']=='woo_sync_errors')['sample_records'][0].pop('detail')
    assert result==expected;exact(request(client,'GET','/api/dashboard/warnings'),expected)
    full_dashboard=operational(request(client,'GET','/api/dashboard'))
    assert full_dashboard['inventory_health']['missing_unit_cost_count']==1
    assert 'total_inventory_value' not in full_dashboard['inventory_health'] and 'damage_loss_value_this_month' not in full_dashboard['inventory_health']
    assert request(client,'GET','/api/dashboard/warnings',finance=True).content==full.content
    assert persisted(client)==saved


def test_actual_export_has_three_independent_gates_and_ordinary_csv_bytes(delivery,monkeypatch):
    from app.api.routes import routes
    client,ids,_=delivery;route_id=create_route(client,ids);path=f'/api/routes/{route_id}/export'
    original=routes.export_route_csv;calls=[]
    def observed(db,route_id):calls.append(route_id);return original(db,route_id)
    monkeypatch.setattr(routes,'export_route_csv',observed)
    for missing in ['inventoryRead','inventoryFinanceRead','inventoryExport']:
        caps=inventory_capabilities(**{missing:False})
        operational(request(client,'GET',path,caps=caps),403)
    assert calls==[]
    before=persisted(client);full=request(client,'GET',path,finance=True)
    assert full.status_code==200 and full.headers['cache-control']=='private, no-store'
    assert int(full.headers['content-length'])==len(full.content) and str(REVENUE).encode() in full.content
    assert calls==[route_id]
    client.test_settings.opentin_os_mode=False;client.app.state.inventory_os_mode=False
    try:
        standalone=client.get(path,headers={'Accept-Encoding':'identity'})
        assert standalone.status_code==200 and standalone.content==full.content
    finally:client.test_settings.opentin_os_mode=True;client.app.state.inventory_os_mode=True
    assert persisted(client)==before


def test_all_twenty_capability_and_missing_contract_denials_precede_actual_handlers(os_client,monkeypatch):
    from fastapi.routing import iter_route_contexts
    from app.services import route_policy
    from app.services.delivery_dashboard_contracts import CONTRACTS
    calls=[]
    for key in CONTRACTS:
        method,template=key
        context=next(ctx for ctx in iter_route_contexts(os_client.app.routes) if ctx.path==template and method in (ctx.methods or ()))
        route=context.original_route;original=route.dependant.call
        def observed(_original=original,**kwargs):calls.append(key);return _original(**kwargs)
        monkeypatch.setattr(route.dependant,'call',observed)
        path=re.sub(r'\{[^}]+\}','999',template);policy=route_policy.ROUTE_POLICIES[key]
        capability='inventoryRead' if method=='GET' else 'inventoryStockWrite'
        for finance in [False,True]:
            caps=inventory_capabilities(inventoryFinanceRead=finance,**{capability:False})
            operational(request(os_client,method,path,caps=caps,json={}) if method!='GET' else request(os_client,method,path,caps=caps),403)
        monkeypatch.setitem(route_policy.ROUTE_POLICIES,key,replace(policy,restricted_tree=None))
        operational(request(os_client,method,path,json={}) if method!='GET' else request(os_client,method,path),403)
        monkeypatch.setitem(route_policy.ROUTE_POLICIES,key,policy)
        for role in ['cashier','warehouse','bookkeeper']:
            operational(request(os_client,method,path,role=role,json={}) if method!='GET' else request(os_client,method,path,role=role),401 if method=='GET' else 403)
        monkeypatch.setattr(route.dependant,'call',original)
    assert calls==[]


def test_remaining_pending_future_finance_history_and_import_gates(os_client,monkeypatch):
    from fastapi import Depends
    from app.api.route import InventoryAPIRoute
    from app.services.auth import require_authenticated_user
    from app.services import route_policy
    pending=[('GET','/api/items/{item_id}/history'),
        ('GET','/api/items/import/previews/{preview_id}'),('GET','/api/routes/future-operation')]
    calls=[]
    for method,template in pending:
        route=InventoryAPIRoute(template,lambda:calls.append(True) or {'private':REVENUE},methods=[method],
            dependencies=[Depends(route_policy.authorize_inventory_route),Depends(require_authenticated_user)],dependency_overrides_provider=os_client.app)
        os_client.app.router.routes.insert(0,route)
        try:operational(request(os_client,method,re.sub(r'\{[^}]+\}','999',template)),403)
        finally:os_client.app.router.routes.remove(route)
    assert calls==[]


@pytest.mark.parametrize('method,path,payload',[('POST','/api/routes/preview',{}),('POST','/api/routes/commit',{'route_date':'bad'}),
    ('POST','/api/routes/open-orders/plan',{'driver_count':0}),('GET','/api/routes?page_size=0',None),
    ('GET','/api/routes/candidates?page=-1',None),('GET','/api/routes/not-an-id',None)])
def test_actual_validation_errors_neutralize_submitted_values(os_client,method,path,payload):
    response=request(os_client,method,path,**({'json':payload} if payload is not None else {}))
    assert operational(response,422)=={'detail':SAFE_ERROR}


@pytest.mark.parametrize('value',[None,(),(None,False),('policy',False),([],False),(None,'false')])
def test_dashboard_context_missing_or_invalid_fails_before_query(os_client,value):
    from fastapi import HTTPException,Request
    from app.api.routes.dashboard import dashboard
    request_object=Request({'type':'http','app':os_client.app,'state':{'inventory_response_context':value}})
    queries=[]
    def capture(conn,cursor,statement,parameters,context,executemany):queries.append(statement)
    event.listen(os_client.test_engine,'before_cursor_execute',capture)
    try:
        with Session(os_client.test_engine) as db,pytest.raises(HTTPException) as error:
            dashboard(request_object,db=db)
        assert error.value.status_code==403 and queries==[]
    finally:event.remove(os_client.test_engine,'before_cursor_execute',capture)


def test_activity_all_seven_operational_sources_and_standalone_audit_default(orders,frozen_clock):
    from app.models.receipts import Receipt
    from app.models.cycle_counts import CycleCount
    from app.models.allocations import Allocation
    from app.models.picks import Pick
    from app.models.fulfillments import Fulfillment
    from app.services.dashboard import build_dashboard
    client,order_id,*_=orders
    with Session(client.test_engine) as db:
        db.add_all([Receipt(receipt_number='RECEIPT-TEST',warehouse='Fixture Warehouse'),
            CycleCount(count_number='COUNT-TEST',warehouse='Fixture Warehouse',count_type='manual'),
            Allocation(allocation_number='ALLOC-TEST',order_id=order_id,woo_order_number='SYNTHETIC-501'),
            Pick(pick_number='PICK-TEST',order_id=order_id,woo_order_number='SYNTHETIC-501'),
            Fulfillment(fulfillment_number='FULFILL-TEST',order_id=order_id,woo_order_number='SYNTHETIC-501'),
            Route(route_number='ROUTE-TEST',status='draft',route_name='Fixture route')]);db.commit()
        default=build_dashboard(db,activity_limit=100).model_dump(mode='json')
    saved=persisted(client);result=operational(request(client,'GET','/api/dashboard/activity?limit=100'))
    assert {row['type'] for row in result}=={'stock_movement','receipt','cycle_count','allocation','pick','fulfillment','route'}
    assert result==[row for row in default['activity'] if row['type']!='audit_event']
    assert any(row['type']=='audit_event' for row in default['activity'])
    full=request(client,'GET','/api/dashboard?limit=100',finance=True)
    assert full.json()==default
    client.test_settings.opentin_os_mode=False;client.app.state.inventory_os_mode=False
    try:
        standalone=client.get('/api/dashboard?limit=100',headers={'Accept-Encoding':'identity'})
        assert standalone.content==full.content
    finally:client.test_settings.opentin_os_mode=True;client.app.state.inventory_os_mode=True
    assert persisted(client)==saved


@pytest.mark.parametrize('field',['title','severity','description','link_target','url'])
def test_fixed_warning_metadata_and_generated_maps_url_fail_closed(orders,field):
    from app.services.delivery_dashboard_contracts import WARNING,LINK
    from app.services.response_contracts import project_tree
    client,*_=orders
    warnings=operational(request(client,'GET','/api/dashboard/warnings'))
    assert warnings
    if field!='url':
        bad=deepcopy(warnings[0]);bad[field]='opaque saved provider diagnostic'
        with pytest.raises(ValueError):project_tree(bad,WARNING)
        return
    link={'part_number':1,'label':'Stops 1–1','url':'https://private.invalid/?cost=7643.21',
        'stop_sequence_from':1,'stop_sequence_to':1,'stop_count':1,'returns_to_start':False}
    with pytest.raises(ValueError):project_tree(link,LINK)


def test_real_caught_sql_failure_is_private_and_rolls_back(delivery):
    client,ids,_=delivery
    # The current count-based allocator can collide with an existing gapped number.
    prefix=datetime.now(timezone.utc).strftime('RT-%Y%m%d-')
    with Session(client.test_engine) as db:
        db.add(Route(route_number=prefix+'0002',status='draft'));db.commit()
    saved=persisted(client);payload=route_payload(ids)
    full=request(client,'POST','/api/routes/commit',finance=True,json=payload)
    assert full.status_code==200 and full.json()['status']=='error'
    assert 'UNIQUE constraint failed: routes.route_number' in full.json()['errors'][0]
    assert persisted(client)==saved
    expected=full.json();expected['errors']=[SAFE_ERROR]
    response=request(client,'POST','/api/routes/commit',json=payload)
    assert operational(response)==expected;exact(response,expected)
    assert request(client,'POST','/api/routes/commit',finance=True,json=payload).content==full.content
    from app.services.delivery_dashboard_contracts import COMMIT
    from app.services.response_contracts import project_tree
    for errors in [None, [True], [{'sql':'private'}]]:
        with pytest.raises(ValueError):project_tree({**full.json(),'errors':errors},COMMIT)
    with pytest.raises(ValueError):project_tree({**full.json(),'status':'draft'},COMMIT)
    assert persisted(client)==saved


def test_twenty_real_response_trees_drop_unknown_keys_and_reject_malformed_known_values(delivery,frozen_clock):
    from app.services.delivery_dashboard_contracts import CONTRACTS
    from app.services.response_contracts import project_tree
    from tests.test_routes_api import seed_open_delivery_order
    client,ids,_=delivery;seed_open_delivery_order(client,8,postal_code='T5A 0A1')
    samples={}
    for suffix in ['', '/summary','/activity','/warnings']:
        samples['GET','/api/dashboard'+suffix]=operational(request(client,'GET','/api/dashboard'+suffix))
    samples['GET','/api/routes/candidates']=operational(request(client,'GET','/api/routes/candidates'))
    samples['POST','/api/routes/open-orders/plan']=operational(request(client,'POST','/api/routes/open-orders/plan',json={'return_to_start':True}))
    samples['POST','/api/routes/preview']=operational(request(client,'POST','/api/routes/preview',json=route_payload(ids)))
    committed=operational(request(client,'POST','/api/routes/commit',json=route_payload(ids)))
    samples['POST','/api/routes/commit']=committed;base='/api/routes/'+str(committed['route_id'])
    for template,path in [('/api/routes','/api/routes'),('/api/routes/{route_id}',base),('/api/routes/{route_id}/map',base+'/map')]:
        samples['GET',template]=operational(request(client,'GET',path))
    detail=samples['GET','/api/routes/{route_id}'];stop_ids=[s['id'] for s in detail['stops']]
    samples['PATCH','/api/routes/{route_id}']=operational(request(client,'PATCH',base,json={'notes':'Fixture note'}))
    samples['POST','/api/routes/{route_id}/stops/reorder']=operational(request(client,'POST',base+'/stops/reorder',json={'ordered_stop_ids':stop_ids}))
    samples['PATCH','/api/routes/{route_id}/stops/{stop_id}']=operational(request(client,'PATCH',base+'/stops/'+str(stop_ids[0]),json={'latitude':0}))
    for action in ['geocode/preview','geocode/commit','optimize/preview','optimize/commit','finalize','cancel']:
        samples['POST','/api/routes/{route_id}/'+action]=operational(request(client,'POST',base+'/'+action))
    assert samples.keys()==CONTRACTS.keys()
    def future(value):
        if isinstance(value,dict):return {**{k:future(v) for k,v in value.items()},'future_private':{'cost':REVENUE}}
        if isinstance(value,list):return [future(v) for v in value]
        return value
    def paths(value,path=()):
        if isinstance(value,dict):
            for key,child in value.items():yield from paths(child,(*path,key))
        elif isinstance(value,list):
            yield path
            for index,child in enumerate(value):yield from paths(child,(*path,index))
        else:yield path
    for key,value in samples.items():
        tree=CONTRACTS[key]
        assert project_tree(future(value),tree)==value
        for path in paths(value):
            if not path:
                with pytest.raises(ValueError):project_tree({},tree)
                continue
            bad=deepcopy(value);target=bad
            for part in path[:-1]:target=target[part]
            target[path[-1]]={}
            with pytest.raises(ValueError):project_tree(bad,tree)


@pytest.mark.parametrize('os_mode',[False,True])
@pytest.mark.parametrize('finance',[False,True])
def test_dashboard_uses_validated_context_when_present(os_client,os_mode,finance):
    from fastapi import Request
    from app.api.routes.dashboard import include_dashboard_audit
    from app.services.route_policy import ROUTE_POLICIES
    policy=ROUTE_POLICIES['GET','/api/dashboard'];os_client.app.state.inventory_os_mode=os_mode
    state={'inventory_response_context':(policy,finance),'inventory_route_policy':policy}
    request_object=Request({'type':'http','app':os_client.app,'state':state})
    assert include_dashboard_audit(request_object) is finance


def test_actual_receiving_cost_comparison_cannot_change_restricted_dashboard(os_client,frozen_clock):
    from decimal import Decimal
    from sqlalchemy import create_engine
    from sqlalchemy.pool import StaticPool
    from app.db.session import get_db
    from app.models import Base
    from app.services.location_inventory import receive_to_location
    client=os_client;original_engine=client.test_engine;original_override=client.app.dependency_overrides[get_db]
    outputs=[];finance_audit_counts=[]
    for saved_cost in [Decimal('5'),Decimal('9')]:
        engine=create_engine('sqlite://',connect_args={'check_same_thread':False},poolclass=StaticPool)
        Base.metadata.create_all(engine)
        def db_override():
            with Session(engine) as db:yield db
        client.app.dependency_overrides[get_db]=db_override;client.test_engine=engine
        try:
            with Session(engine) as db:
                item=InventoryItem(sku='RECEIVE-PRIVACY',description='Invented receiving item',unit_cost=saved_cost,in_stock=0,allocated=0,sellable=0)
                db.add(item);db.flush()
                for index in range(3):
                    receive_to_location(db,item,'Fixture Warehouse','A1',Decimal('1'),unit_cost=Decimal('5'),reference_number='SAME-REFERENCE')
                db.commit()
                now=datetime(2026,11,27,tzinfo=timezone.utc)
                for index,movement in enumerate(db.scalars(select(StockMovement).order_by(StockMovement.id))):
                    movement.created_at=now-timedelta(minutes=index)
                for audit in db.scalars(select(InventoryAuditEvent)):audit.created_at=now-timedelta(seconds=30)
                db.commit()
                assert float(item.in_stock)==3 and float(item.unit_cost)==5
                finance_audit_counts.append(len(list(db.scalars(select(InventoryAuditEvent)))))
            before=persisted(client);responses={}
            for suffix in ['', '/summary','/activity','/warnings']:
                path='/api/dashboard'+suffix+'?limit=2'
                response=request(client,'GET',path);operational(response);responses[suffix]=response.content
            outputs.append(responses)
            full=request(client,'GET','/api/dashboard/activity?limit=100',finance=True)
            assert len([row for row in full.json() if row['type']=='audit_event'])==finance_audit_counts[-1]
            assert persisted(client)==before
        finally:
            client.app.dependency_overrides[get_db]=original_override;client.test_engine=original_engine;engine.dispose()
    assert finance_audit_counts==[0,1] and outputs[0]==outputs[1]


@pytest.mark.parametrize('role',['owner','staff'])
def test_delivery_read_and_stock_write_are_independent_capabilities(delivery,role):
    client,ids,_=delivery
    capabilities=inventory_capabilities(**dict.fromkeys(inventory_capabilities(),False))
    read={**capabilities,'inventoryRead':True}
    assert operational(request(client,'GET','/api/routes/candidates',role=role,caps=read))['total_candidates']==2
    assert 'inventory_health' in operational(request(client,'GET','/api/dashboard',role=role,caps=read))
    write={**capabilities,'inventoryStockWrite':True}
    assert operational(request(client,'POST','/api/routes/preview',role=role,caps=write,json=route_payload(ids)))['valid_orders']==2
    assert operational(request(client,'POST','/api/routes/open-orders/plan',role=role,caps=write,json={}))['effective_driver_count']==0
