import test from 'node:test';
import assert from 'node:assert/strict';
import {createApp} from '../server/index.mjs';
import {fixtureDatabase} from './fixture-database.mjs';
import {fixtureERPNextPosting} from './erpnext-posting-fixture.mjs';

async function fixture(t,enabled=true){
  const database=fixtureDatabase(),upstream=fixtureERPNextPosting();
  const app=await createApp({...database.options,...upstream.options,dbPath:':memory:',seed:false,
    setupToken:'Local posting setup token for offline verification 2030',erpnextFinancialWritesEnabled:enabled,erpnextEnvironment:'production'});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const origin=`http://127.0.0.1:${app.server.address().port}`;
  t.after(async()=>{await app.close();await database.cleanup();});
  async function request(path,body,cookie){
    const response=await fetch(origin+'/api/'+path,{method:body===undefined?'GET':'POST',headers:{
      ...(cookie?{Cookie:cookie}:{}),...(body===undefined?{}:{'Content-Type':'application/json','X-Minute-Book':'1',Origin:origin})},
      ...(body===undefined?{}:{body:JSON.stringify(body)})});
    return {status:response.status,body:await response.json(),cookie:response.headers.get('set-cookie')?.split(';')[0]};
  }
  const setup=await request('auth/setup',{username:'posting-owner',displayName:'Local posting owner',password:'Invented local posting password 2030',setupToken:'Local posting setup token for offline verification 2030'});
  assert.equal(setup.status,200,JSON.stringify(setup.body));
  const cookie=setup.cookie;
  assert.equal((await request('accounting/connection/start',{},cookie)).status,200);
  assert.equal((await request('accounting/mappings',{revision:0,expenseAccountId:'Office Expense - OF',paymentAccountId:'Bank - OF',purchaseItemId:'OpenTin service',salesItemId:'OpenTin service'},cookie)).status,200);
  async function approved(workspace='store',changes={}){
    const saved=await request('accounting/documents',{workspace,kind:'expense',date:'2026-11-30',description:'Invented office supplies',
      netCents:1000,taxCents:50,partyId:'Fixture Supplier',paymentAccountId:'Bank - OF',taxCodeId:'purchase:GST 5% - OF',lines:[],classificationReviewed:true,taxReviewed:true,...changes},cookie);
    assert.equal(saved.status,200,JSON.stringify(saved.body));
    const result=await request(`accounting/documents/${saved.body.document.id}/approve`,{revision:saved.body.document.revision},cookie);
    assert.equal(result.status,200,JSON.stringify(result.body));return result.body.document;
  }
  return {request,cookie,upstream,approved};
}

test('owner posts an approved store expense through the API once; demo drafts cannot post',async t=>{
  const f=await fixture(t);
  const state=await f.request('accounting/state?workspace=store',undefined,f.cookie);
  assert.equal(state.body.financialWritesEnabled,true);
  const doc=await f.approved();
  assert.equal((await f.request(`accounting/documents/${doc.id}/post`,{revision:doc.revision})).status,401);
  const posted=await f.request(`accounting/documents/${doc.id}/post`,{revision:doc.revision},f.cookie);
  assert.equal(posted.status,200,JSON.stringify(posted.body));assert.equal(posted.body.document.status,'posted');
  assert.equal((await f.request(`accounting/documents/${doc.id}/post`,{revision:doc.revision},f.cookie)).status,200);
  assert.equal(f.upstream.writes.length,2);
  const demo=await f.approved('demo');
  assert.equal((await f.request(`accounting/documents/${demo.id}/post`,{revision:demo.revision},f.cookie)).status,409);
  assert.equal(f.upstream.writes.length,2);
});

test('lost ERPNext submission response is recovered through a read-only reconciliation action',async t=>{
  const f=await fixture(t),doc=await f.approved();f.upstream.control.loseSubmit=true;
  const post=await f.request(`accounting/documents/${doc.id}/post`,{revision:doc.revision},f.cookie);
  assert.equal(post.status,409);
  const list=await f.request('accounting/documents?workspace=store',undefined,f.cookie);
  const current=list.body.items.find(row=>row.id===doc.id);
  assert.equal(current.status,'attention');assert.equal(current.postingUncertain,true);
  const writes=f.upstream.writes.length;
  const recovered=await f.request(`accounting/documents/${doc.id}/reconcile`,{revision:current.revision},f.cookie);
  assert.equal(recovered.status,200,JSON.stringify(recovered.body));assert.equal(recovered.body.document.status,'posted');
  assert.equal(f.upstream.writes.length,writes);
});

test('server posting opt-in remains required even with valid production credentials',async t=>{
  const f=await fixture(t,false),doc=await f.approved();
  assert.equal((await f.request(`accounting/documents/${doc.id}/post`,{revision:doc.revision},f.cookie)).status,423);
  assert.equal(f.upstream.writes.length,0);
});

test('bills, invoices, cash sales, financial refunds and balanced journals post native financial documents',async t=>{
  const f=await fixture(t);
  for(const kind of ['bill','invoice','sale','refund','journal']){
    const changes={kind};
    if(['invoice','sale','refund'].includes(kind))Object.assign(changes,{partyId:'Fixture Customer',taxCodeId:'sales:GST 5% - OF'});
    if(kind==='journal')Object.assign(changes,{netCents:1050,taxCents:0,lines:[{side:'debit',accountId:'Office Expense - OF',amountCents:1050,description:'Synthetic debit'},
      {side:'credit',accountId:'Bank - OF',amountCents:1050,description:'Synthetic credit'}]});
    const doc=await f.approved('store',changes);
    const posted=await f.request(`accounting/documents/${doc.id}/post`,{revision:doc.revision},f.cookie);
    assert.equal(posted.status,200,JSON.stringify(posted.body));
    const native=f.upstream.documents.get(posted.body.document.externalId);
    assert.equal(native.docstatus,1);
    assert.equal(native.doctype,kind==='bill'?'Purchase Invoice':kind==='invoice'?'Sales Invoice':'Journal Entry');
    if(kind==='bill'||kind==='invoice')assert.equal(native.update_stock,0);
  }
  assert.equal(f.upstream.documents.size,5);
  assert.equal(f.upstream.writes.length,10);
});
