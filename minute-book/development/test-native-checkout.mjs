// Actual native Woo REST/SDK + FastAPI + PostgreSQL; only provider HTTP responses are invented.
import { chromium, expect } from '../../Opentin Inventory/frontend/node_modules/@playwright/test/index.mjs';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import assert from 'node:assert/strict';
import pg from 'pg';
const root = process.env.OPENTIN_LOCAL_NATIVE_FIXTURE_DIR;
if (!root?.startsWith('/private/tmp/opentin-wcpay-pg-')) throw Error('An owned local native fixture is required.');
const config = JSON.parse(readFileSync(root+'/connection.json'));
const settings = JSON.parse(readFileSync(root+'/gateway/settings.json'));
const { url } = JSON.parse(readFileSync(root+'/gateway/runtime.json'));
const target = new URL(config.databaseUrl);
assert.equal(target.hostname,'127.0.0.1');assert.ok(target.pathname.startsWith('/opentin_wcpay_local_'));
const pool = new pg.Pool({ connectionString:config.databaseUrl,max:2 });
const balances = async () => (await pool.query('SELECT id,in_stock::text,allocated::text,sellable::text FROM opentin_native_checkout.inventory_items ORDER BY id')).rows;
const postings = async id => Number((await pool.query('SELECT count(*) FROM minute_book_native_checkout_store.book_postings WHERE transaction_id=$1',[id])).rows[0].count);
const browser=await chromium.launch({headless:true});const context=await browser.newContext({viewport:{width:1280,height:900}});
const page=await context.newPage();page.setDefaultTimeout(15000);page.setDefaultNavigationTimeout(15000);
const errors=[];page.on('pageerror',e=>errors.push(e.message));
await context.route('**/*',route=>new URL(route.request().url()).origin===url?route.continue():route.abort());
const request=async(path,body)=>{
  const response=body===undefined?await context.request.get(url+path):await context.request.post(url+path,{headers:{Origin:url,'X-Minute-Book':'1'},data:body});
  return {status:response.status(),body:await response.json()};
};
const settle=async(id,variant='captured')=>{
  const response=await fetch(config.nativeOrigin+'/wp-json/opentin-local-fixture/v1/settle/'+id,{method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),headers:{'Content-Type':'application/json','X-OpenTin-Local-Fixture':config.fixtureToken},body:JSON.stringify({variant})});
  assert.equal(response.status,200,await response.text());
};
const results=[];const screenshots=root+'/screens';mkdirSync(screenshots,{recursive:true});
try {
  await page.goto(url+'/#checkout');await page.getByLabel('Username',{exact:true}).fill(settings.username);await page.getByLabel('Password',{exact:true}).fill(settings.password);
  await page.getByRole('button',{name:'Sign in',exact:true}).click();await expect(page.getByRole('heading',{name:'New sale',exact:true})).toBeVisible();
  let state=await request('/api/state?workspace=store');assert.equal(state.status,200);assert.equal(state.body.connection.nativeWoo,true);assert.equal(state.body.connection.wooPayments.testMode,true);
  assert.equal(state.body.connection.stockMode,'external_fastapi');
  for (const method of ['card','cash','etransfer']) {
    assert.equal((await request('/api/woocommerce/refresh?workspace=store',{})).status,200);
    const before=await balances();
    const items=config.products.map((product,index)=>({productId:String(product.productId),locationId:String(index+1),quantity:1}));
    const quote=await request('/api/quote?workspace=store',{items});assert.equal(quote.status,200,JSON.stringify(quote.body));
    assert.equal(quote.body.subtotalCents,5500);assert.equal(quote.body.taxCents,275);assert.equal(quote.body.totalCents,5775);
    const created=await request('/api/sales?workspace=store',{items,method,quoteFingerprint:quote.body.quoteFingerprint,idempotencyKey:crypto.randomUUID(),
      ...(method==='cash'?{cashReceivedCents:6000}:method==='etransfer'?{reference:'LOCAL-NATIVE-TRANSFER'}:{})});
    assert.equal(created.status,201,JSON.stringify(created.body));const sale=created.body.transaction;
    assert.deepEqual((await balances()).map(row=>row.in_stock),before.map(row=>row.in_stock));
    assert.ok((await balances()).every((row,index)=>Number(row.allocated)===Number(before[index].allocated)+1));
    if (method==='card') {
      assert.equal(sale.paymentVerified,false);assert.equal(await postings(sale.id),0);
      assert.equal((await request(`/api/sales/${sale.id}/complete?workspace=store`,{})).status,409);
      for (const variant of ['metadata_only','wrong_amount','multiple_charges','refunded']) {
        await settle(sale.id,variant);
        const observation=await request(`/api/payments/${sale.id}/refresh?workspace=store`,{});
        assert.notEqual(observation.body.transaction?.paymentVerified,true,variant+' cannot establish payment');
        assert.notEqual((await request(`/api/sales/${sale.id}/complete?workspace=store`,{})).status,200,variant+' cannot authorize handoff');
        assert.deepEqual((await balances()).map(row=>row.in_stock),before.map(row=>row.in_stock));assert.equal(await postings(sale.id),0);
      }
      results.push('Native SDK rejects copied paid metadata, wrong captured amount, multiple charges and refunds without stock or ledger effects');
      await settle(sale.id);
      const paid=await request(`/api/payments/${sale.id}/refresh?workspace=store`,{});assert.equal(paid.status,200,JSON.stringify(paid.body));assert.equal(paid.body.transaction.paymentVerified,true);
      results.push('Native SDK retrieves exact successful single-charge capture with test/account provenance');
    } else { assert.equal(sale.paymentVerified,true); if (method==='cash') assert.equal(sale.changeCents,225); }
    const completed=await request(`/api/sales/${sale.id}/complete?workspace=store`,{});assert.equal(completed.status,200,JSON.stringify(completed.body));assert.equal(completed.body.transaction.fulfillmentStatus,'completed');
    const after=await balances();assert.ok(after.every((row,index)=>Number(row.in_stock)===Number(before[index].in_stock)-1));assert.equal(await postings(sale.id),1);
    assert.equal((await request(`/api/sales/${sale.id}/complete?workspace=store`,{})).status,200);assert.deepEqual(await balances(),after);assert.equal(await postings(sale.id),1);
    results.push(method+': native two-line tax/seal → attachment → verified tender → one PostgreSQL stock deduction and ledger posting; retry stable');
  }
  {
    assert.equal((await request('/api/woocommerce/refresh?workspace=store',{})).status,200);
    const before=await balances();
    const items=config.products.map((product,index)=>({productId:String(product.productId),locationId:String(index+1),quantity:1}));
    const quote=await request('/api/quote?workspace=store',{items});assert.equal(quote.status,200,JSON.stringify(quote.body));
    const created=await request('/api/sales?workspace=store',{items,method:'card',quoteFingerprint:quote.body.quoteFingerprint,idempotencyKey:crypto.randomUUID()});
    assert.equal(created.status,201,JSON.stringify(created.body));const sale=created.body.transaction;
    const cancelled=await request(`/api/sales/${sale.id}/cancel?workspace=store`,{});
    assert.equal(cancelled.status,200,JSON.stringify(cancelled.body));
    assert.equal(cancelled.body.transaction.paymentStatus,'cancelled');
    assert.equal(cancelled.body.transaction.fulfillmentStatus,'unallocated');
    assert.deepEqual(await balances(),before);assert.equal(await postings(sale.id),0);
    assert.equal((await request(`/api/sales/${sale.id}/cancel?workspace=store`,{})).status,200);
    assert.deepEqual(await balances(),before);
    const recovered=await request(`/api/payments/${sale.id}/refresh?workspace=store`,{});
    assert.equal(recovered.status,200,JSON.stringify(recovered.body));
    assert.equal(recovered.body.transaction.paymentStatus,'cancelled');
    assert.equal(recovered.body.transaction.paymentUrl,null);
    results.push('Unattempted native card order: close payment → one PostgreSQL reservation release, no stock movement or ledger posting; cancel/status replay stable');
  }
  await page.reload();await expect(page.getByRole('heading',{name:'New sale',exact:true})).toBeVisible();await page.screenshot({path:screenshots+'/native-checkout-desktop.png',fullPage:true});
  await page.setViewportSize({width:375,height:844});await page.screenshot({path:screenshots+'/native-checkout-mobile.png',fullPage:true});
  await page.goto(url+'/inventory/#/items');await expect(page.getByText('Test · Classic Tin',{exact:true}).first()).toBeVisible();await page.screenshot({path:screenshots+'/native-inventory-mobile.png',fullPage:true});
  assert.deepEqual(errors,[]);
  const reads=readFileSync(root+'/provider-reads.jsonl','utf8').trim().split('\n').map(line=>JSON.parse(line));
  const intentReads=reads.filter(read=>/\/intentions\/pi_/.test(read.path));
  assert.ok(intentReads.length>0);assert.ok(reads.every(read=>read.method==='GET'));
  const head=(await pool.query('SELECT version_num FROM opentin_native_checkout.alembic_version')).rows[0].version_num;
  const proofCount=Number((await pool.query("SELECT count(*) FROM opentin_native_checkout.stock_mutation_requests WHERE operation='checkout_handoff' AND status='completed'")).rows[0].count);
  assert.ok(proofCount>=3);
  writeFileSync(root+'/native-results.json',JSON.stringify({passed:true,results,migrationHead:head,balances:await balances(),providerReads:intentReads.length,blockedOtherReads:reads.length-intentReads.length,providerWrites:0,errors},null,2));
  console.log(JSON.stringify({passed:true,results,migrationHead:head,providerReads:intentReads.length,blockedOtherReads:reads.length-intentReads.length,providerWrites:0},null,2));
} finally {await browser.close();await pool.end();}
