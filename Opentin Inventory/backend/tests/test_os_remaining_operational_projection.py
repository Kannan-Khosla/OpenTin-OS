"""Remaining operational JSON contracts through signed auth, real services and disposable SQLite."""
from copy import deepcopy
from dataclasses import replace
import os
import csv
from io import StringIO
import json
import re

import pytest
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.route import SAFE_ERROR
from app.models.inventory import InventoryItem, InventoryAuditEvent, InventoryLocation, StockMovement
from app.models.item_notes import ItemNote
from app.models.stock_mutations import StockMutationRequest
from app.models.ui import UISavedView
from app.models.woocommerce import WooCommerceConfiguration, WooCommerceSyncError, WooCommerceSyncRun, WooItemMapping
from tests.test_os_auth import assertion, inventory_capabilities, os_client  # noqa: F401
from tests.test_os_catalogue_stock_projection import catalogue, persisted, private, COST, OLD_COST  # noqa: F401
from tests.test_os_orders_projection import orders, request, exact, REVENUE, LINE_PRICE, TAX  # noqa: F401

WOO = '/api/integrations/woocommerce'
EXPECTED = {
    ('GET','/api/items/{item_id}/notes'): 'inventoryRead',
    ('POST','/api/items/{item_id}/notes'): 'inventoryCatalogWrite',
    ('PATCH','/api/items/{item_id}/notes/{note_id}'): 'inventoryCatalogWrite',
    ('DELETE','/api/items/{item_id}/notes/{note_id}'): 'inventoryCatalogWrite',
    ('POST','/api/items/{item_id}/opening-balance'): 'inventoryStockWrite',
    **{('POST','/api/locations/import/'+action):'inventoryCatalogWrite' for action in ['preview','commit']},
    **{(method,path):'inventoryRead' for method,path in [('GET','/api/ui/saved-views'),('POST','/api/ui/saved-views'),
        ('PATCH','/api/ui/saved-views/{view_id}'),('DELETE','/api/ui/saved-views/{view_id}')]},
    **{('GET',WOO+'/remap/'+action):'inventoryRead' for action in ['candidates','mappings']},
    **{('POST',WOO+'/'+action):'inventoryAdmin' for action in ['access-mode','configuration','writeback/stock/preview','writeback/order-status/preview']},
    **{('POST',WOO+'/orders/'+action):'inventoryStockWrite' for action in ['preview','commit','quick-sync']},
    **{('POST',WOO+'/'+action):'inventoryCatalogWrite' for action in ['products/preview','products/commit','remap/preview','remap/commit','remap/deactivate']},
}


@pytest.fixture(autouse=True)
def bounded_dependencies(monkeypatch):
    import httpx
    import socket
    def blocked(*args, **kwargs): pytest.fail('External HTTP/socket transport is disabled.')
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
    result=private(response,status)
    for value in [REVENUE,LINE_PRICE,TAX]: assert str(value).encode() not in response.content
    return result


@pytest.fixture
def local_settings(os_client,monkeypatch):
    settings=os_client.test_settings.model_copy(update={'woocommerce_configuration_encryption_key':'invented-local-key-at-least-32-characters',
        'woocommerce_order_reconciliation_enabled':False,'woocommerce_stock_sync_jobs_enabled':False,
        'woocommerce_writeback_enabled':False,'woocommerce_read_only':True,'woocommerce_writeback_dry_run':True,
        'opentin_os_integrations_enabled':False})
    for module in ['app.api.routes.woocommerce','app.services.woocommerce_configuration','app.services.woocommerce_access',
        'app.services.woocommerce_sync_errors']:
        monkeypatch.setattr(module+'.get_settings',lambda:settings)
    return settings


class InventedWooClient:
    """Only the external client boundary is injected; application services remain real."""
    configured=True
    products=[]
    orders=[]
    failure=None
    live={'stock_quantity':0,'stock_status':'outofstock','status':'processing','unit_cost':COST,'total':REVENUE}
    def check(self):
        if self.failure:
            from app.services.woocommerce_client import WooCommerceClientError
            raise WooCommerceClientError(self.failure)
    def fetch_all_sellable_products_and_variations(self,*args,**kwargs):self.check();return deepcopy(self.products)
    def fetch_sellable_product_batch(self,*args,**kwargs):self.check();return deepcopy(self.products),False
    def fetch_all_orders(self,*args,**kwargs):self.check();return deepcopy(self.orders)
    def list_orders(self,**kwargs):self.check();return [deepcopy(row) for row in self.orders if row['status']==kwargs.get('status')]
    def get_product(self,*args):self.check();return deepcopy(self.live)
    def get_product_variation(self,*args):self.check();return deepcopy(self.live)
    def get_order(self,*args):self.check();return deepcopy(self.live)


@pytest.fixture
def woo(local_settings,monkeypatch):
    fake=InventedWooClient()
    monkeypatch.setattr('app.api.routes.woocommerce.create_woocommerce_client',lambda:fake)
    return fake


def test_exact_25_actual_contexts_have_contracts_and_zero_pending_operational_json(os_client):
    from fastapi.routing import iter_route_contexts
    from app.services.route_policy import ROUTE_POLICIES,DOCUMENTATION_ROUTE_KEYS
    from app.services.response_contracts import valid_tree,OutputKind
    actual={(method,ctx.path) for ctx in iter_route_contexts(os_client.app.routes) for method in ctx.methods or ()}
    actual.discard(('GET','/api/test-actor'))
    policies={key:row for key,row in ROUTE_POLICIES.items() if key!=('GET','/api/test-actor')}
    assert actual==set(policies) and len(actual)==308 and len(EXPECTED)==25
    for key,capability in EXPECTED.items():
        policy=policies[key]
        assert policy.required_capabilities==(capability,)
        assert valid_tree(policy.restricted_tree) and valid_tree(policy.error_tree),key
    pending=[key for key,p in policies.items() if p.boundary=='browser' and p.output_kind==OutputKind.JSON
        and 'inventoryFinanceRead' not in p.required_capabilities and key not in DOCUMENTATION_ROUTE_KEYS and p.restricted_tree is None]
    assert pending==[]
    assert len(DOCUMENTATION_ROUTE_KEYS)==8


@pytest.mark.parametrize('role',['owner','staff'])
def test_notes_crud_preserves_input_author_timestamps_and_missing_results(catalogue,role):
    client,items,_=catalogue;base=f'/api/items/{items[0]}/notes'
    assert operational(request(client,'GET',base,role=role))=={'notes':[],'total':0}
    saved=persisted(client)
    assert operational(request(client,'POST',base,role=role,json={'note':'   '}),400)=={'detail':'Note is required'}
    assert persisted(client)==saved
    note=operational(request(client,'POST',base,role=role,json={'note':'Leave on upper shelf.','note_type':'warehouse','created_by':'forged'}),201)
    assert note['note']=='Leave on upper shelf.' and note['note_type']=='warehouse'
    assert note['created_by']=='admin@opentin.ca' and note['created_at'] and note['updated_at']
    full=request(client,'GET',base,finance=True);saved=persisted(client)
    assert operational(request(client,'GET',base,role=role))==full.json()
    assert request(client,'GET',base,finance=True).content==full.content and persisted(client)==saved
    changed=operational(request(client,'PATCH',base+'/'+str(note['id']),json={'note':'','note_type':'general'}))
    assert changed['note']=='' and changed['created_by']==note['created_by']
    assert operational(request(client,'DELETE',base+'/'+str(note['id'])))=={'deleted':True,'id':note['id']}
    assert operational(request(client,'DELETE',base+'/'+str(note['id'])),404)=={'detail':'Item note not found'}
    assert operational(request(client,'GET','/api/items/999/notes'),404)=={'detail':'Item not found'}


def test_opening_balance_real_effect_once_current_context_replay_conflict_and_rollback(os_client):
    created=request(os_client,'POST','/api/items',finance=True,json={'SKU':'B3d-NEW','Unit Cost':COST});assert created.status_code==201;item=created.json()
    base=f"/api/items/{item['id']}/opening-balance"
    command={'In Stock':5,'Allocated':1,'Warehouse':'Fixture','Inventory Location':'A','idempotencyKey':'b3d-opening'}
    full=request(os_client,'POST',base,finance=True,json=command);assert full.status_code==200
    with Session(os_client.test_engine) as db:
        proof=db.scalar(select(StockMutationRequest));original=deepcopy(proof.response_payload)
        proof.response_payload={**original,'unit_cost':COST,'future_private':{'tax':TAX}}
        db.commit();assert len(db.scalars(select(StockMovement)).all())==1 and len(db.scalars(select(InventoryAuditEvent)).all())==1
    saved=persisted(os_client)
    ordinary_replay=request(os_client,'POST',base,finance=True,json=command)
    replay=operational(request(os_client,'POST',base,role='staff',json=command))
    assert replay=={'status':'completed','item_id':item['id'],'in_stock':5,'allocated':1,'sellable':4}
    assert persisted(os_client)==saved
    assert request(os_client,'POST',base,finance=True,json=command).content==ordinary_replay.content
    assert operational(request(os_client,'POST',base,json={**command,'In Stock':6}),409)=={'detail':'Idempotency key was already used with a different request.'}
    assert persisted(os_client)==saved
    assert operational(request(os_client,'POST',base,json={**command,'idempotencyKey':'new-attempt'}),400)=={'detail':'Opening balance is only allowed before any operational stock or movement history exists.'}
    assert persisted(os_client)==saved
    invalid={**command,'Allocated':6,'idempotencyKey':'invalid'}
    assert operational(request(os_client,'POST',base,json=invalid),400)=={'detail':'Opening balance requires 0 <= Allocated <= In Stock.'}
    assert persisted(os_client)==saved
    fresh=operational(request(os_client,'POST','/api/items',json={'SKU':'B3d-ZERO'}),201)
    zero=operational(request(os_client,'POST',f"/api/items/{fresh['id']}/opening-balance",json={**command,'In Stock':0,'Allocated':0,'idempotencyKey':'zero'}))
    assert zero['in_stock']==zero['allocated']==zero['sellable']==0


def csv_upload(rows,extra=False):
    from app.services.locations import CANONICAL_LOCATION_COLUMNS
    stream=StringIO();writer=csv.DictWriter(stream,fieldnames=CANONICAL_LOCATION_COLUMNS+(['Future Unit Cost'] if extra else []));writer.writeheader()
    for row in rows:writer.writerow(row)
    return {'file':('invented-locations.csv',stream.getvalue().encode(),'text/csv')}


def test_location_csv_valid_invalid_empty_default_mapping_and_local_commit(os_client):
    rows=[{'Warehouse':'Invented','Location Code':'A','Location Name':'Shelf A','Default':'yes','Active':''},
        {'Warehouse':'Invented','Location Code':'B','Location Name':'Shelf B','Active':'perhaps'},{}]
    files=csv_upload(rows);saved=persisted(os_client)
    preview=operational(request(os_client,'POST','/api/locations/import/preview',files=files))
    assert preview['valid_rows']==1 and preview['invalid_rows']==1 and preview['skipped_count']==1
    assert preview['preview_rows'][0]['row']['Default'] is True and preview['preview_rows'][0]['row']['Active'] is True
    assert preview['errors'][0]['raw_row']['Active']=='perhaps' and preview['errors'][0]['row_number']==3
    assert persisted(os_client)==saved
    committed=operational(request(os_client,'POST','/api/locations/import/commit',files=files))
    assert committed['created_count']==1 and committed['updated_count']==0 and committed['failed_count']==1
    with Session(os_client.test_engine) as db:
        location=db.scalar(select(InventoryLocation));assert location.location_code=='A' and location.is_default
    updated=operational(request(os_client,'POST','/api/locations/import/commit',files=csv_upload([rows[0]])))
    assert updated['updated_count']==1 and updated['created_count']==0
    empty=operational(request(os_client,'POST','/api/locations/import/preview',files=csv_upload([])))
    assert empty['total_rows']==0 and empty['preview_rows']==empty['errors']==[]
    for content,detail in [(b'','CSV file is empty.'),(b'\xff','CSV file must be UTF-8 encoded.')]:
        assert operational(request(os_client,'POST','/api/locations/import/preview',files={'file':('x.csv',content,'text/csv')}),400)=={'detail':detail}
    bad=operational(request(os_client,'POST','/api/locations/import/preview',files={'file':('x.csv',b'Warehouse\nFixture\n','text/csv')}),400)
    assert bad['detail']['message']=='CSV header is missing required canonical location columns.'
    assert 'Location Code' in bad['detail']['missing_columns']


@pytest.mark.parametrize('role',['owner','staff'])
def test_global_saved_views_keep_public_preferences_and_storage_finance_bytes(catalogue,role):
    client,*_=catalogue
    preferences={'name':'Mixed view','page':'items','filters':{'search':'Fixture','category':'Fixture','brand':'Synthetic',
        'status':'active','stockStatus':'in_stock','dataQuality':'missing_barcode','includeNonInventory':True,
        'sortBy':'unit_cost','sortDir':'asc','future_finance':{'amount':COST}},
        'columns':['SKU / Barcode','Product Title','Unit Cost','Sales Price','Recommended Retail Price','Future Margin'],
        'sort':{'key':'unit_cost','direction':'asc','amount':COST}}
    full=request(client,'POST','/api/ui/saved-views',finance=True,json=preferences);assert full.status_code==201
    view_id=full.json()['id'];saved=persisted(client);ordinary=request(client,'GET','/api/ui/saved-views?page=items',finance=True)
    restricted=operational(request(client,'GET','/api/ui/saved-views?page=items',role=role))
    view=restricted['views'][0]
    assert restricted['total']==1 and view['id']==view_id and view['name']=='Mixed view'
    assert view['filters']=={k:v for k,v in preferences['filters'].items() if k not in {'sortBy','future_finance'}}
    assert view['columns']==['SKU / Barcode','Product Title','Sales Price','Recommended Retail Price']
    assert view['sort'] is None
    assert request(client,'GET','/api/ui/saved-views?page=items',finance=True).content==ordinary.content
    assert persisted(client)==saved
    created=operational(request(client,'POST','/api/ui/saved-views',role=role,json={'name':'Public','filters':{'search':'','includeNonInventory':False},'columns':['SKU'],'sort':None}),201)
    assert created['filters']=={'search':'','includeNonInventory':False} and created['columns']==['SKU'] and created['sort'] is None
    changed=operational(request(client,'PATCH',f"/api/ui/saved-views/{created['id']}",role=role,json={'columns':[],'filters':{},'sort':None,'name':'Updated'}))
    assert changed['columns']==[] and changed['filters']=={} and changed['name']=='Updated'
    assert operational(request(client,'DELETE',f"/api/ui/saved-views/{created['id']}",role=role))=={'deleted':True,'id':created['id']}
    assert operational(request(client,'PATCH','/api/ui/saved-views/999',json={}),404)=={'detail':'Saved view not found'}


@pytest.mark.parametrize('suffix',['products/preview','products/commit','orders/preview','orders/commit','orders/quick-sync'])
def test_woo_disabled_configuration_and_caught_provider_errors_keep_status(os_client,woo,suffix):
    path=WOO+'/'+suffix;woo.configured=False;saved=persisted(os_client)
    result=operational(request(os_client,'POST',path,json={}))
    assert result['errors']==['WooCommerce credentials are not configured.'] and result['total_remote_records']==0
    assert persisted(os_client)==saved
    woo.configured=True;woo.failure=f'opaque SQL/provider job unit_cost={COST}, total={REVENUE}'
    result=operational(request(os_client,'POST',path,json={}))
    assert result['errors']==[SAFE_ERROR] and result['error_count']==1
    if 'status' in result:assert result['status']=='not_configured'
    assert persisted(os_client)==saved


def test_woo_product_previews_actual_nested_shapes_prices_and_real_commits(catalogue,woo):
    client,items,_=catalogue
    woo.products=[{'product':{'id':101,'type':'simple','name':'Public product','sku':'B2-A','status':'publish',
        'price':'0','regular_price':'21.95','stock_quantity':0,'stock_status':'outofstock','unit_cost':COST},'variation':None},
        {'product':{'id':202,'type':'variable','name':'Parent','status':'publish'},'variation':{
            'id':203,'sku':'NEW-VAR','name':'Variation','status':'publish','price':'17.45','regular_price':'21.95',
            'attributes':[{'id':4,'name':'Size','option':'Small','future_private':COST}]}}]
    full=request(client,'POST',WOO+'/products/preview',finance=True,json={});assert full.status_code==200
    saved=persisted(client);result=operational(request(client,'POST',WOO+'/products/preview',json={}))
    first,variation=result['preview_rows']
    assert first['price']==0 and first['regular_price']==21.95
    assert first['current_mapping']=={'item_id':items[0],'woo_product_id':None,'woo_variation_id':None,'explicit_mapping_ids':[]}
    assert first['proposed_item']=={'sku':'B2-A','description':'Public product','mapping_type':'simple'}
    assert variation['variation_attributes']==[{'id':4,'name':'Size','option':'Small'}]
    assert persisted(client)==saved
    assert request(client,'POST',WOO+'/products/preview',finance=True,json={}).content==full.content
    committed=operational(request(client,'POST',WOO+'/products/commit',json={}))
    assert committed['created_count']==1 and committed['updated_count']==1 and committed['error_count']==0
    with Session(client.test_engine) as db:
        assert float(db.get(InventoryItem,items[0]).unit_cost)==COST
        assert db.scalar(select(InventoryItem).where(InventoryItem.sku=='NEW-VAR')).woo_variation_id==203


@pytest.mark.parametrize('suffix',['orders/preview','orders/commit','orders/quick-sync'])
def test_woo_order_counts_contacts_lines_and_private_historical_money(catalogue,woo,suffix):
    from tests.test_woocommerce_order_sync_api import woo_order
    client,items,_=catalogue
    row=woo_order(total=str(REVENUE));row['line_items'][0].update(sku='B2-A',price=str(LINE_PRICE),total=str(REVENUE),total_tax=str(TAX))
    woo.orders=[row]
    path=WOO+'/'+suffix
    if suffix.endswith('preview'):
        full=request(client,'POST',path,finance=True,json={});expected=full.json()
        for order in expected['preview_orders']:order.pop('total')
        saved=persisted(client);result=operational(request(client,'POST',path,json={}))
        assert result==expected and result['preview_orders'][0]['currency']=='CAD'
        assert result['preview_orders'][0]['customer_email']=='avery@example.invalid'
        assert result['preview_orders'][0]['lines'][0]['quantity_ordered']==2
        assert persisted(client)==saved
        assert request(client,'POST',path,finance=True,json={}).content==full.content
    else:
        result=operational(request(client,'POST',path,json={}))
        assert result['created_count']==1 and result['total_remote_records']==1
        again=operational(request(client,'POST',path,json={}))
        assert again['created_count']==0 and again['updated_count']==1
        with Session(client.test_engine) as db:
            assert float(db.get(InventoryItem,items[0]).unit_cost)==COST


def test_remap_trees_diagnostic_provenance_pagination_and_local_mutations(catalogue,woo):
    client,items,_=catalogue
    with Session(client.test_engine) as db:
        item=db.get(InventoryItem,items[0]);item.woo_product_id=101;item.woo_name='Public mapped name'
        run=WooCommerceSyncRun(sync_type='products',status='completed_with_errors');db.add(run);db.flush()
        db.add(WooCommerceSyncError(sync_run_id=run.id,remote_product_id=202,sku='NEW-REMOTE',fingerprint='invented-b3d-remote-error',error_message=f'opaque provider unit_cost={COST}',raw_payload={'total':REVENUE}))
        db.commit()
    before=persisted(client);candidates=operational(request(client,'GET',WOO+'/remap/candidates?page_size=1&page=999'))
    assert candidates['total']==2 and candidates['page']==2 and candidates['returned_count']==1
    remote=candidates['candidates'][0]['remote'];assert remote['woo_product_id']==202 and remote.get('woo_name') in [None,SAFE_ERROR]
    assert persisted(client)==before
    payload={'woo_product_id':202,'item_id':items[1]}
    preview=operational(request(client,'POST',WOO+'/remap/preview',json=payload))
    assert preview['item']['item_id']==items[1] and preview['errors']==[] and preview['proposed_mapping']['mapping_source']=='remap'
    committed=operational(request(client,'POST',WOO+'/remap/commit',json={**payload,'note':'Confirmed local mapping'}))
    assert committed['status']=='mapped' and committed['mapping']['item_id']==items[1] and committed['allocation_summary']=={}
    mapping_id=committed['mapping']['id'];saved=persisted(client)
    mappings=operational(request(client,'GET',WOO+'/remap/mappings'))
    assert mappings['total']==1 and mappings['mappings'][0]['id']==mapping_id and persisted(client)==saved
    deactivated=operational(request(client,'POST',WOO+'/remap/deactivate',json={'mapping_id':mapping_id,'note':'Stop mapping'}))
    assert deactivated['active'] is False and deactivated['note']=='Stop mapping'
    assert operational(request(client,'POST',WOO+'/remap/deactivate',json={'mapping_id':999}),404)=={'detail':'Mapping not found'}
    rejected=operational(request(client,'POST',WOO+'/remap/commit',json={'woo_product_id':101,'item_id':items[1]}),409)
    assert 'different Woo identity' in rejected['detail']


def test_woo_admin_access_configuration_and_writeback_exact_producers(orders,woo,local_settings,monkeypatch):
    from app.services.woocommerce_client import WooCommerceClient
    client,order_id,_,items,_=orders
    mode=operational(request(client,'POST',WOO+'/access-mode',json={'access_mode':'read_only'}))
    assert mode['access_mode']=='read_only' and mode['changed_by']=='admin@opentin.ca' and mode['changed_at']
    assert operational(request(client,'POST',WOO+'/access-mode',json={'access_mode':'invented'}),422)=={'detail':'WooCommerce access mode must be read_only or read_write.'}
    # Configuration uses a real encrypted disposable SQLite row and a bounded client check.
    monkeypatch.setattr(WooCommerceClient,'check_connection',lambda self:None)
    config=operational(request(client,'POST',WOO+'/configuration',json={'base_url':'https://store.example.invalid','consumer_key':'ck_invented','consumer_secret':'cs_invented'}))
    assert config['connected'] is True and config['base_url_host']=='store.example.invalid'
    assert config['consumer_key_present'] is True and 'ck_invented' not in json.dumps(config) and 'cs_invented' not in json.dumps(config)
    with Session(client.test_engine) as db:
        row=db.get(WooCommerceConfiguration,1);assert row.consumer_key_ciphertext!='ck_invented' and row.consumer_secret_ciphertext!='cs_invented'
    for kind,payload in [('stock',{'item_id':items[0],'proposed_stock_quantity':0}),('order-status',{'order_id':order_id,'proposed_status':'completed'})]:
        path=WOO+'/writeback/'+kind+'/preview';saved=persisted(client)
        full=request(client,'POST',path,finance=True,json=payload);result=operational(request(client,'POST',path,json=payload))
        assert result==full.json() and persisted(client)==saved
        body=result['payload_json']['body']
        assert body==({'manage_stock':True,'stock_quantity':0,'stock_status':'outofstock'} if kind=='stock' else {'status':'completed'})
        assert result['preview_json']['method']==('PATCH' if kind=='stock' else 'PUT')
        woo.failure=f'opaque provider total={REVENUE}, unit_cost={COST}'
        failed=operational(request(client,'POST',path,json={**payload,'fetch_live':True}))
        assert failed['warnings']==['Live Woo '+('stock' if kind=='stock' else 'order')+' check failed.']
        assert persisted(client)==saved
        woo.failure=None


@pytest.mark.parametrize('key',sorted(EXPECTED))
def test_independent_capability_denial_precedes_actual_handler(os_client,woo,monkeypatch,key):
    from fastapi.routing import iter_route_contexts
    method,template=key;route=next(c.original_route for c in iter_route_contexts(os_client.app.routes) if c.path==template and method in (c.methods or ()))
    calls=[];original=route.dependant.call
    def watched(*args,**kwargs):calls.append(True);return original(*args,**kwargs)
    monkeypatch.setattr(route.dependant,'call',watched)
    caps=inventory_capabilities(inventoryFinanceRead=False,**{EXPECTED[key]:False})
    path=re.sub(r'\{[^}]+\}','999',template)
    response=request(os_client,method,path,caps=caps,**({'json':{}} if method in {'POST','PATCH'} else {}))
    operational(response,403);assert calls==[]


@pytest.mark.parametrize('role',['cashier','warehouse','bookkeeper'])
def test_specialist_roles_and_unknown_future_paths_remain_closed(os_client,role):
    assert request(os_client,'GET','/api/ui/saved-views',role=role).status_code==401
    assert request(os_client,'POST',WOO+'/products/future-operation',json={}).status_code==403


@pytest.mark.parametrize('method,path,payload',[('POST',WOO+'/access-mode',{}),('POST',WOO+'/writeback/stock/preview',{'item_id':'bad'}),
    ('POST','/api/items/999/opening-balance',{}),('GET',WOO+'/remap/mappings?page_size=0',None)])
def test_validation_status_and_neutral_diagnostics(os_client,woo,method,path,payload):
    assert operational(request(os_client,method,path,**({'json':payload} if payload is not None else {})),422)=={'detail':SAFE_ERROR}


def test_explicit_projection_validates_input_before_callback_and_output_afterward():
    from app.services import response_contracts as contracts
    projection=getattr(contracts,'ProjectedValue',None)
    assert projection is not None
    calls=[]
    source={'quantity':0,'future_private':{'cost':COST}}
    def change(value):calls.append(value);value['quantity']=1;return value
    tree=projection(contracts.AllowedFields({'quantity':int}),contracts.AllowedFields({'quantity':int}),change)
    assert contracts.valid_tree(tree)
    assert contracts.project_tree(source,tree)=={'quantity':1}
    assert source=={'quantity':0,'future_private':{'cost':COST}} and calls==[{'quantity':1}]
    calls.clear()
    with pytest.raises(ValueError):contracts.project_tree({'quantity':True},tree)
    assert calls==[]
    bad=projection(contracts.ListOf(str),contracts.ListOf(str),lambda value:[{'cost':COST}])
    with pytest.raises(ValueError):contracts.project_tree(['SKU'],bad)
    assert not contracts.valid_tree(projection(dict,str,str))
    assert not contracts.valid_tree(projection(str,str,None))
    class Arbitrary:
        def __call__(self,value):return value
    assert not contracts.valid_tree(Arbitrary())
    with pytest.raises(ValueError):contracts.project_tree('private',Arbitrary())


@pytest.fixture
def producer_bodies(orders,woo,local_settings,monkeypatch):
    """Collect actual normal-serialization success DTOs for every selected method/template."""
    from app.services.woocommerce_client import WooCommerceClient
    from tests.test_woocommerce_order_sync_api import woo_order
    client,order_id,_,items,_=orders;bodies={}
    def capture(method,template,path=None,**kwargs):
        response=request(client,method,path or template,finance=True,**kwargs)
        assert 200<=response.status_code<300,response.text
        bodies[method,template]=response.json();return response.json()
    note_path=f'/api/items/{items[0]}/notes';note_template='/api/items/{item_id}/notes'
    note=capture('POST',note_template,note_path,json={'note':'Operational note'})
    capture('GET',note_template,note_path)
    capture('PATCH',note_template+'/{note_id}',note_path+'/'+str(note['id']),json={'note_type':'warehouse'})
    capture('DELETE',note_template+'/{note_id}',note_path+'/'+str(note['id']))
    item=request(client,'POST','/api/items',finance=True,json={'SKU':'PRODUCER-OPEN','Unit Cost':COST}).json()
    capture('POST','/api/items/{item_id}/opening-balance',f"/api/items/{item['id']}/opening-balance",json={
        'In Stock':3,'Allocated':0,'Warehouse':'Fixture','Inventory Location':'A','idempotencyKey':'producer-opening'})
    upload=csv_upload([{'Warehouse':'Invented','Location Code':'Z','Location Name':'Shelf'},
        {'Warehouse':'Invented','Location Code':'X','Location Name':'Bad','Active':'invalid'}])
    for action in ['preview','commit']:capture('POST','/api/locations/import/'+action,files=upload)
    view=capture('POST','/api/ui/saved-views',json={'name':'Public producer','filters':{'search':'','includeNonInventory':True,'sortBy':'sku'},
        'columns':['SKU','Sales Price'],'sort':{'key':'sku','direction':'asc'}})
    capture('GET','/api/ui/saved-views')
    capture('PATCH','/api/ui/saved-views/{view_id}',f"/api/ui/saved-views/{view['id']}",json={'name':'Updated producer'})
    capture('DELETE','/api/ui/saved-views/{view_id}',f"/api/ui/saved-views/{view['id']}")
    woo.products=[{'product':{'id':101,'type':'simple','name':'Public product','sku':'B2-A','status':'publish','price':'0','regular_price':'21.95'},'variation':None},
        {'product':{'id':204,'type':'variable','name':'Parent','status':'publish'},'variation':{'id':205,'sku':'PRODUCER-VAR','status':'publish',
            'price':'0','regular_price':'0','attributes':[{'id':4,'name':'Size','option':'Small'}]}}]
    for action in ['preview','commit']:capture('POST',WOO+'/products/'+action,json={})
    woo.orders=[woo_order(id=502,total=str(REVENUE))]
    for action in ['preview','commit','quick-sync']:capture('POST',WOO+'/orders/'+action,json={})
    with Session(client.test_engine) as db:
        db.add(WooItemMapping(item_id=items[0],woo_product_id=101,mapping_source='auto',confidence=100,woo_name='Public mapping',active=True));db.commit()
    payload={'item_id':items[0],'woo_product_id':101}
    capture('GET',WOO+'/remap/candidates')
    capture('POST',WOO+'/remap/preview',json=payload)
    mapping=capture('POST',WOO+'/remap/commit',json=payload)['mapping']
    capture('GET',WOO+'/remap/mappings')
    capture('POST',WOO+'/remap/deactivate',json={'mapping_id':mapping['id']})
    # Restore only the legitimate mapping through its existing mutator for the preview.
    capture('POST',WOO+'/remap/commit',json=payload)
    capture('POST',WOO+'/access-mode',json={'access_mode':'read_only'})
    monkeypatch.setattr(WooCommerceClient,'check_connection',lambda self:None)
    capture('POST',WOO+'/configuration',json={'base_url':'https://store.example.invalid','consumer_key':'ck_invented','consumer_secret':'cs_invented'})
    capture('POST',WOO+'/writeback/stock/preview',json={'item_id':items[0],'fetch_live':True})
    capture('POST',WOO+'/writeback/order-status/preview',json={'order_id':order_id,'proposed_status':'completed','fetch_live':True})
    assert set(bodies)==set(EXPECTED)
    return client,bodies


def tree_cases(value,tree,path=()):
    """Walk the selected declared variant against actual producer values, including every object."""
    from app.services.response_contracts import AllowedFields,ListOf,Nullable,OneOf,ProjectedValue,project_tree
    if isinstance(tree,ProjectedValue):tree=tree.input_tree
    if isinstance(tree,Nullable):
        if value is None:return
        tree=tree.value
    if isinstance(tree,OneOf):
        tree=next(choice for choice in tree.choices if accepts(value,choice))
        yield from tree_cases(value,tree,path);return
    yield path,tree,value
    if isinstance(tree,AllowedFields):
        for key,child in tree.fields.items():
            if key in value:yield from tree_cases(value[key],child,path+(key,))
    elif isinstance(tree,ListOf):
        for index,child in enumerate(value):yield from tree_cases(child,tree.item,path+(index,))


def accepts(value,tree):
    from app.services.response_contracts import project_tree
    try:project_tree(value,tree);return True
    except ValueError:return False


def replaced(value,path,child):
    if not path:return child
    value=deepcopy(value);parent=value
    for key in path[:-1]:parent=parent[key]
    parent[path[-1]]=child
    return value


def test_all_25_real_producers_close_every_present_nested_object_and_reject_malformed_known_types(producer_bodies):
    from app.services.response_contracts import AllowedFields,ListOf,project_tree
    from app.services.route_policy import ROUTE_POLICIES
    client,bodies=producer_bodies;saved=persisted(client);objects=0;malformed=0
    for key,body in bodies.items():
        tree=ROUTE_POLICIES[key].restricted_tree;before=deepcopy(body);expected=project_tree(body,tree)
        for path,node,value in tree_cases(body,tree):
            if isinstance(node,AllowedFields):
                objects+=1
                injected={**value,'future_private':{'unit_cost':COST,'total':REVENUE},'unit_cost':COST,'tax_total':TAX}
                assert project_tree(replaced(body,path,injected),tree)==expected,(key,path)
                wrong='malformed object'
            elif isinstance(node,ListOf):wrong={}
            elif node is bool:wrong=1
            elif node in (int,float):wrong=True
            else:wrong={'opaque':COST}
            with pytest.raises(ValueError):project_tree(replaced(body,path,wrong),tree)
            malformed+=1
        assert body==before
    assert objects>70 and malformed>500
    print(f'Actual 25-producer closure: {objects} nested objects; {malformed} malformed known values rejected.')
    assert persisted(client)==saved


@pytest.mark.parametrize('bad',[
    {'filters':{'includeNonInventory':'yes'}}, {'filters':{'search':['private']}},
    {'columns':['SKU',{'Unit Cost':COST}]}, {'columns':{'cost':COST}}, {'sort':{'key':['unit_cost']}},
])
def test_malformed_known_saved_preferences_fail_closed_without_rewriting_finance_storage(os_client,bad):
    with Session(os_client.test_engine) as db:
        db.add(UISavedView(view_key='preexisting-malformed',name='Malformed fixture',page='items',
            filters_json=json.dumps(bad.get('filters',{})),columns_json=json.dumps(bad.get('columns',[])),sort_json=json.dumps(bad.get('sort'))))
        db.commit()
    saved=persisted(os_client);full=request(os_client,'GET','/api/ui/saved-views',finance=True)
    assert operational(request(os_client,'GET','/api/ui/saved-views'),500)=={'detail':SAFE_ERROR}
    assert persisted(os_client)==saved and request(os_client,'GET','/api/ui/saved-views',finance=True).content==full.content


@pytest.mark.parametrize('preferences',[
    {'filters':None,'columns':None,'sort':None}, {'filters':{},'columns':[],'sort':{}},
    {'filters':{'sortBy':'sales_price','sortDir':'desc','includeNonInventory':False},'columns':['Sales Price'],'sort':[{'key':'sku','direction':'asc'},{'key':'unit_cost','direction':'desc'}]},
])
def test_saved_preferences_preserve_actual_null_empty_and_public_sort_values(os_client,preferences):
    full=request(os_client,'POST','/api/ui/saved-views',finance=True,json={'name':'Variants'});assert full.status_code==201
    # PATCH preserves explicit null/empty JSON; POST's existing defaults normalize them.
    patched=request(os_client,'PATCH',f"/api/ui/saved-views/{full.json()['id']}",finance=True,json=preferences);assert patched.status_code==200
    saved=persisted(os_client);result=operational(request(os_client,'GET','/api/ui/saved-views'))['views'][0]
    assert result['filters']==preferences['filters'] and result['columns']==preferences['columns']
    assert result['sort']==([preferences['sort'][0]] if isinstance(preferences['sort'],list) else preferences['sort'])
    assert persisted(os_client)==saved


def test_real_public_remap_names_survive_product_manual_review_and_auto_mapping(catalogue,woo):
    client,items,_=catalogue
    with Session(client.test_engine) as db:
        item=db.get(InventoryItem,items[0]);item.woo_product_id=101;item.woo_name='Public item name';item.woo_sync_status='error'
        db.add(WooItemMapping(item_id=item.id,woo_product_id=101,woo_name='Public mapping name',mapping_source='auto',active=True));db.commit()
    result=operational(request(client,'GET',WOO+'/remap/candidates'))
    row=result['candidates'][0]
    assert row['remote']['reason']=='manual_review' and row['remote']['woo_name']=='Public item name'
    assert row['current_mapping']['woo_name']=='Public mapping name'


def test_real_provider_configuration_failure_preserves_400_and_does_not_save(os_client,local_settings,monkeypatch):
    from app.services.woocommerce_client import WooCommerceClient,WooCommerceClientError
    def fail(self):raise WooCommerceClientError(f'provider raw payload total={REVENUE} unit_cost={COST}')
    monkeypatch.setattr(WooCommerceClient,'check_connection',fail)
    before=persisted(os_client)
    assert operational(request(os_client,'POST',WOO+'/configuration',json={'base_url':'https://store.example.invalid','consumer_key':'ck_invented','consumer_secret':'cs_invented'}),400)=={'detail':SAFE_ERROR}
    assert persisted(os_client)==before


def test_mapping_duplicate_sku_and_configuration_host_change_preserve_business_meaning(catalogue,woo,local_settings,monkeypatch):
    from app.services.woocommerce_client import WooCommerceClient
    client,items,_=catalogue
    with Session(client.test_engine) as db:
        db.get(InventoryItem,items[1]).sku='B2-A';db.commit()
    result=operational(request(client,'POST',WOO+'/writeback/stock/preview',json={'sku':'B2-A'}),409)
    assert result['detail']=='Duplicate local SKU; stock writeback was blocked.'


def test_configuration_host_change_retains_known_business_status(catalogue,woo,local_settings,monkeypatch):
    from app.services.woocommerce_client import WooCommerceClient
    client,*_=catalogue
    monkeypatch.setattr(WooCommerceClient,'check_connection',lambda self:None)
    assert request(client,'POST',WOO+'/configuration',json={'base_url':'https://first.example.invalid','consumer_key':'ck_invented','consumer_secret':'cs_invented'}).status_code==200
    before=persisted(client)
    result=operational(request(client,'POST',WOO+'/configuration',json={'base_url':'https://second.example.invalid','consumer_key':'ck_invented','consumer_secret':'cs_invented'}),422)
    assert result['detail']=='WooCommerce store host does not match configured allowed host. Retry with allow_host_change=true to replace the allowed host.'
    assert persisted(client)==before


@pytest.mark.parametrize('key',sorted(EXPECTED))
def test_each_operation_requires_only_its_declared_capability(os_client,woo,local_settings,monkeypatch,key):
    from app.services.woocommerce_client import WooCommerceClient
    method,template=key;path=re.sub(r'\{[^}]+\}','999',template)
    caps=inventory_capabilities(**dict.fromkeys(inventory_capabilities(),False));caps[EXPECTED[key]]=True
    payload={}
    if '/notes' in path:payload={'note':'Public note'}
    elif '/opening-balance' in path:payload={'In Stock':0,'Allocated':0,'Warehouse':'Fixture','Inventory Location':'A','idempotencyKey':'singular-cap'}
    elif path.endswith('/access-mode'):payload={'access_mode':'read_only'}
    elif path.endswith('/configuration'):
        monkeypatch.setattr(WooCommerceClient,'check_connection',lambda self:None)
        payload={'base_url':'https://store.example.invalid','consumer_key':'ck_invented','consumer_secret':'cs_invented'}
    elif '/remap/' in path:payload={'item_id':999,'woo_product_id':999,'mapping_id':999}
    elif '/writeback/stock/' in path:payload={'item_id':999}
    elif '/writeback/order-status/' in path:payload={'order_id':999,'proposed_status':'completed'}
    kwargs={'files':csv_upload([])} if '/locations/import/' in path else ({'json':payload} if method in {'POST','PATCH'} else {})
    response=request(os_client,method,path,caps=caps,**kwargs)
    assert response.status_code in {200,201,400,404},(key,response.text)
    private(response,response.status_code)


@pytest.mark.parametrize('key',sorted(EXPECTED))
def test_missing_current_contract_denies_each_of_25_before_handler(os_client,woo,monkeypatch,key):
    from fastapi.routing import iter_route_contexts
    from app.services import route_policy
    method,template=key
    policy=route_policy.ROUTE_POLICIES[key]
    monkeypatch.setitem(route_policy.ROUTE_POLICIES,key,replace(policy,restricted_tree=None))
    route=next(c.original_route for c in iter_route_contexts(os_client.app.routes) if c.path==template and method in (c.methods or ()))
    calls=[];original=route.dependant.call
    def watched(*args,**kwargs):calls.append(True);return original(*args,**kwargs)
    monkeypatch.setattr(route.dependant,'call',watched)
    operational(request(os_client,method,re.sub(r'\{[^}]+\}','999',template),**({'json':{}} if method in {'POST','PATCH'} else {})),403)
    assert calls==[]


def test_finance_and_standalone_real_reads_preserve_normal_bytes_and_storage(orders,woo,monkeypatch):
    from fastapi.testclient import TestClient
    from app.main import create_app
    from app.core.config import get_settings
    from app.db.session import get_db
    client,order_id,_,items,_=orders
    request(client,'POST',f'/api/items/{items[0]}/notes',finance=True,json={'note':'Public note'})
    request(client,'POST','/api/ui/saved-views',finance=True,json={'name':'Finance view','columns':['SKU','Unit Cost'],
        'filters':{'search':'','sortBy':'unit_cost'},'sort':{'key':'unit_cost','direction':'asc'}})
    paths=[f'/api/items/{items[0]}/notes','/api/ui/saved-views',WOO+'/remap/candidates',WOO+'/remap/mappings']
    normal={path:request(client,'GET',path,finance=True).content for path in paths};saved=persisted(client)
    settings=client.test_settings.model_copy(update={'opentin_os_mode':False,'auth_required':False,'woocommerce_order_reconciliation_enabled':False,'woocommerce_stock_sync_jobs_enabled':False})
    monkeypatch.setattr('app.main.get_settings',lambda:settings)
    app=create_app()
    def database():
        with Session(client.test_engine) as db:yield db
    app.dependency_overrides[get_settings]=lambda:settings;app.dependency_overrides[get_db]=database
    # No startup/restart: the in-process standalone application shares only this disposable fixture engine.
    standalone=TestClient(app)
    for path in paths:
        response=standalone.get(path,headers={'Accept-Encoding':'identity'})
        assert response.status_code==200,response.text
        assert response.content==normal[path]
    assert persisted(client)==saved


@pytest.mark.parametrize('method',['POST','PATCH'])
@pytest.mark.parametrize('finance',[False,True])
@pytest.mark.parametrize('bad',[
    {'columns':['SKU',{'Unit Cost':COST}]}, {'columns':{'private':COST}},
    {'filters':{'search':['bad']}}, {'filters':{'includeNonInventory':'yes'}}, {'sort':{'key':['unit_cost']}},
])
def test_restricted_malformed_known_preference_writes_reject_before_commit(os_client,method,finance,bad):
    path='/api/ui/saved-views'
    if method=='PATCH':
        created=operational(request(os_client,'POST',path,json={'name':'Valid global view','columns':['SKU']}),201)
        path+='/'+str(created['id'])
    saved=persisted(os_client)
    response=request(os_client,method,path,finance=finance,json={'name':'Invalid fixture',**bad})
    assert operational(response,422)=={'detail':'Invalid saved view preferences.'}
    assert persisted(os_client)==saved
    assert request(os_client,'GET','/api/ui/saved-views').status_code==200


def test_remap_actual_affected_line_allocation_summary_is_closed_and_quantity_only(catalogue,woo):
    from app.models.orders import Order,OrderItem
    client,items,_=catalogue
    with Session(client.test_engine) as db:
        order=Order(woo_order_id=777,woo_status='processing',local_status='open',customer_name='Invented recipient',total=REVENUE)
        order.items=[OrderItem(woo_product_id=9090,line_number=1,sku='REMOTE-UNKNOWN',quantity_ordered=2,ordered_qty=2,matched_status='unmatched')]
        db.add(order);db.commit();order_id=order.id
    result=operational(request(client,'POST',WOO+'/remap/commit',json={'item_id':items[0],'woo_product_id':9090}))
    summary=result['allocation_summary']
    assert result['reprocessed_order_lines']==1 and summary['attempted_orders']==1 and summary['allocated_orders']==1
    assert summary['total_quantity_allocated']==2 and summary['allocation_ids'] and summary['errors']==[]
    with Session(client.test_engine) as db:
        item=db.get(InventoryItem,items[0]);assert float(item.in_stock)==12 and float(item.allocated)==2 and float(item.unit_cost)==COST
        assert db.get(Order,order_id).items[0].inventory_item_id==item.id


@pytest.mark.parametrize('total',[str(REVENUE),'0',None])
def test_woo_historical_money_omission_is_independent_of_zero_and_null(catalogue,woo,total):
    from tests.test_woocommerce_order_sync_api import woo_order
    client,*_=catalogue;woo.orders=[woo_order(total=total)]
    full=request(client,'POST',WOO+'/orders/preview',finance=True,json={});assert full.status_code==200
    result=operational(request(client,'POST',WOO+'/orders/preview',json={}))
    assert result['total_remote_records']==1 and 'total' not in result['preview_orders'][0]
    assert result['preview_orders'][0]['currency']=='CAD'


def test_invalid_patch_does_not_assign_any_orm_view_field_before_rejection(os_client):
    from sqlalchemy import event
    created=operational(request(os_client,'POST','/api/ui/saved-views',json={'name':'Valid view','columns':['SKU']}),201)
    events=[]
    def assigned(target,value,oldvalue,initiator):events.append(initiator.key)
    attributes=[getattr(UISavedView,name) for name in ['name','page','created_by','is_default','filters_json','columns_json','sort_json']]
    for attribute in attributes:event.listen(attribute,'set',assigned)
    try:
        response=request(os_client,'PATCH',f"/api/ui/saved-views/{created['id']}",json={'name':'Must not assign','page':'changed',
            'is_default':True,'filters':{'search':['bad']},'columns':['SKU'],'sort':None})
    finally:
        for attribute in attributes:event.remove(attribute,'set',assigned)
    assert response.status_code==422 and events==[]


def test_standalone_preference_validation_and_valid_private_json_preserve_storage(os_client,monkeypatch):
    from fastapi.testclient import TestClient
    from app.main import create_app
    from app.core.config import get_settings
    from app.db.session import get_db
    settings=os_client.test_settings.model_copy(update={'opentin_os_mode':False,'auth_required':False,'woocommerce_order_reconciliation_enabled':False,'woocommerce_stock_sync_jobs_enabled':False})
    monkeypatch.setattr('app.main.get_settings',lambda:settings);app=create_app()
    def database():
        with Session(os_client.test_engine) as db:yield db
    app.dependency_overrides[get_settings]=lambda:settings;app.dependency_overrides[get_db]=database
    standalone=TestClient(app);before=persisted(os_client)
    response=standalone.post('/api/ui/saved-views',json={'name':'Invalid standalone','columns':['SKU',{}]})
    assert response.status_code==422 and persisted(os_client)==before
    payload={'name':'Valid standalone','filters_json':{'search':'','future_private':{'amount':COST}},
        'columns_json':['SKU','Unit Cost'],'sort_json':{'key':'unit_cost','direction':'asc','future_private':COST}}
    response=standalone.post('/api/ui/saved-views',json=payload);assert response.status_code==201,response.text
    assert response.json()['filters']==payload['filters_json'] and response.json()['columns']==payload['columns_json'] and response.json()['sort']==payload['sort_json']
    ordinary=standalone.get('/api/ui/saved-views');saved=persisted(os_client)
    projected=operational(request(os_client,'GET','/api/ui/saved-views'))['views'][0]
    assert projected['filters']=={'search':''} and projected['columns']==['SKU'] and projected['sort'] is None
    assert standalone.get('/api/ui/saved-views').content==ordinary.content and persisted(os_client)==saved


def test_opening_balance_finite_blank_key_missing_item_and_inactive_location(os_client):
    item=operational(request(os_client,'POST','/api/items',json={'SKU':'B3d-GUARDS'}),201)
    base=f"/api/items/{item['id']}/opening-balance";command={'In Stock':1,'Allocated':0,'Warehouse':'Fixture','Inventory Location':'A','idempotencyKey':'   '}
    before=persisted(os_client)
    assert operational(request(os_client,'POST',base,json=command),409)=={'detail':'A nonblank idempotency key is required for stock-changing requests.'}
    assert persisted(os_client)==before
    assert operational(request(os_client,'POST','/api/items/999/opening-balance',json={**command,'idempotencyKey':'missing'}),400)=={'detail':'Item not found.'}
    assert persisted(os_client)==before
    with Session(os_client.test_engine) as db:
        location=InventoryLocation(warehouse='Fixture',location_code='A',location_name='A',active=False);db.add(location);db.commit()
    before=persisted(os_client)
    assert operational(request(os_client,'POST',base,json={**command,'idempotencyKey':'inactive'}),409)=={'detail':'Inventory location is inactive.'}
    assert persisted(os_client)==before


def test_real_woo_rejections_keep_finite_details_and_status(catalogue,woo):
    client,items,_=catalogue
    before=persisted(client)
    assert operational(request(client,'POST',WOO+'/writeback/stock/preview',json={'item_id':items[0]}),409)=={'detail':'woo_mapping_missing: item has no Woo Product ID.'}
    preview=operational(request(client,'POST',WOO+'/remap/preview',json={'item_id':999,'woo_product_id':1}),404)
    assert preview=={'detail':'Local item not found'} and persisted(client)==before
    with Session(client.test_engine) as db:
        db.get(InventoryItem,items[0]).active=False;db.commit()
    before=persisted(client)
    rejected=operational(request(client,'POST',WOO+'/remap/commit',json={'item_id':items[0],'woo_product_id':1}),409)
    assert rejected=={'detail':'Inactive local items cannot be remapped automatically.'}
    assert persisted(client)==before
