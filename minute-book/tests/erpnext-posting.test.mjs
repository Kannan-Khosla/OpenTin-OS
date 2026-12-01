import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {openDatabase} from '../server/database.mjs';
import {createERPNext} from '../server/erpnext.mjs';
import {fixtureERPNextPosting} from './erpnext-posting-fixture.mjs';

async function fixture(t,enabled=true){
  const upstream=fixtureERPNextPosting(),database=await openDatabase();t.after(()=>database.close());
  const provider=await createERPNext({database,baseUrl:upstream.options.erpnextUrl,company:upstream.company,
    apiKey:'invented-key',apiSecret:'invented-secret',connectionsEnabled:true,financialWritesEnabled:enabled,transport:upstream.transport});
  await provider.start('local-owner');
  const connection=await provider.status();
  const expected={realmId:connection.realmId,environment:connection.environment};
  const payload={doctype:'Journal Entry',docstatus:0,company:upstream.company,posting_date:'2026-11-30',voucher_type:'Journal Entry',
    user_remark:'Synthetic expense',multi_currency:0,accounts:[
      {account:'Office Expense - OF',account_currency:'CAD',exchange_rate:1,debit_in_account_currency:10.5,credit_in_account_currency:0,user_remark:'Synthetic expense',cost_center:'Main - OF'},
      {account:'Bank - OF',account_currency:'CAD',exchange_rate:1,debit_in_account_currency:0,credit_in_account_currency:10.5,user_remark:'Synthetic expense',cost_center:'Main - OF'}]};
  return {provider,upstream,expected,payload,key:randomUUID()};
}

test('ERPNext posts an approved native document once and reuses its durable posting identity',async t=>{
  const f=await fixture(t);
  assert.equal((await f.provider.status()).financialWritesEnabled,true);
  const result=await f.provider.create('Journal Entry',f.payload,f.key,f.expected);
  assert.equal(result.entity,'Journal Entry');assert.equal(result.record.TotalAmt,10.5);
  assert.equal(f.upstream.documents.get(result.id).docstatus,1);
  assert.equal(f.upstream.writes.length,2);
  assert.deepEqual(await f.provider.create('Journal Entry',f.payload,f.key,f.expected),result);
  assert.equal(f.upstream.writes.length,2);
  const changed=structuredClone(f.payload);changed.accounts[0].account='Sales - OF';
  await assert.rejects(f.provider.create('Journal Entry',changed,f.key,f.expected),/identity|different|match/i);
  assert.equal(f.upstream.writes.length,2);
});

test('ERPNext posting stays disabled without an explicit server opt-in',async t=>{
  const f=await fixture(t,false);
  await assert.rejects(f.provider.create('Journal Entry',f.payload,f.key,f.expected),error=>error.status===423);
  assert.equal(f.upstream.writes.length,0);
});

test('unsafe stock, company, scope or missing unique schema blocks before ERPNext mutation',async t=>{
  const f=await fixture(t);
  for(const payload of [{...f.payload,company:'Other Company'},{...f.payload,update_stock:1},{...f.payload,flags:{ignore_permissions:1}}])
    await assert.rejects(f.provider.create('Journal Entry',payload,randomUUID(),f.expected));
  await assert.rejects(f.provider.create('Journal Entry',f.payload,randomUUID(),{...f.expected,realmId:'other'}));
  f.upstream.control.unique=false;
  await assert.rejects(f.provider.create('Journal Entry',f.payload,f.key,f.expected),/unique|schema|fields/i);
  assert.equal(f.upstream.writes.length,0);
});

test('native draft amount changes are rejected before submission',async t=>{
  const f=await fixture(t);f.upstream.control.changeAmount=true;
  await assert.rejects(f.provider.create('Journal Entry',f.payload,f.key,f.expected));
  assert.equal(f.upstream.writes.length,1);
  assert.equal([...f.upstream.documents.values()][0].docstatus,0);
});

test('a lost submission response can be reconciled read-only with the same identity',async t=>{
  const f=await fixture(t);f.upstream.control.loseSubmit=true;
  await assert.rejects(f.provider.create('Journal Entry',f.payload,f.key,f.expected));
  const writes=f.upstream.writes.length;
  const result=await f.provider.reconcile('Journal Entry',f.payload,f.key,f.expected);
  assert.ok(result.id);assert.equal(f.upstream.documents.get(result.id).docstatus,1);
  assert.equal(f.upstream.writes.length,writes);
});

test('preflight outages are definite non-posts, and disconnecting prevents later submission',async t=>{
  const f=await fixture(t);f.upstream.control.failMetadata=true;
  await assert.rejects(f.provider.create('Journal Entry',f.payload,f.key,f.expected),error=>error.uncertain===false);
  assert.equal(f.upstream.writes.length,0);
  f.upstream.control.failMetadata=false;f.upstream.control.onCreate=()=>f.provider.disconnect();
  await assert.rejects(f.provider.create('Journal Entry',f.payload,f.key,f.expected));
  assert.equal(f.upstream.writes.length,1);
  assert.equal([...f.upstream.documents.values()][0].docstatus,0);
});
