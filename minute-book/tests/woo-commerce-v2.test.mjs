import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { openDatabase } from '../server/database.mjs';
import { createWooCommerce, secureWooRequest } from '../server/woocommerce.mjs';

const credentials = { storeUrl: 'https://merchant.example.com', consumerKey: 'ck_'+'a'.repeat(40), consumerSecret: 'cs_'+'b'.repeat(40) };
const seal = JSON.parse(await readFile(new URL('../../Opentin%20Inventory/docs/checkout-commerce-v2-golden.json', import.meta.url),'utf8')).vectors[0].input;
seal.environment = 'test';
const status = { version:'0.2.0', checkoutContractVersion:2, stockMode:'external_fastapi', currency:'CAD',storeCountry:'CA',
  taxBasis:'store_base_address',wooPayments:{enabled:true,testMode:true},inventory:{authority:'opentin-fastapi',ready:true,selectionMode:'location',mappingRequired:true},
  capabilities:{catalogue:true,quote:true,createSales:true,completeSales:true,financialEvents:false,receivingReferences:false},
  authority:seal.authority,commerceInstanceId:seal.commerceInstanceId,environment:'test',paymentAccountId:'acct_synthetic' };
function sale(method='card', paid=false) {
  return {saleId:seal.saleId,orderId:seal.wooOrderId,orderNumber:'SYNTHETIC-9001',currency:'CAD',
    subtotalCents:5000,taxCents:250,totalCents:5250,roundingAdjustmentCents:0,method,paymentStatus:paid?'paid':'pending',paymentVerified:paid,
    refundedCents:0,refunds:[],fulfillmentStatus:'reserved',createdAt:'2026-11-30T12:00:00.000Z',reference:'TEST-TRANSFER',paymentUrl:null,orderAdminUrl:null,lastError:'',
    items:[{productId:'901',stockOwnerId:'901',name:'Invented product',sku:'TEST',quantity:5,locationId:'1',unitPriceCents:1000,lineSubtotalCents:5000,lineTaxCents:250,lineTotalCents:5250}]};
}
const quote = {...sale(),quoteFingerprint:seal.quoteFingerprint,asOf:'2026-11-30T12:00:00.000Z',expiresAt:'2030-01-01T00:00:00.000Z',taxBasis:'store_base_address'};
function capture() {
  return {kind:'woopayments_captured',receiptId:'wc:9001:paid',wooOrderId:seal.wooOrderId,currency:'CAD',amountCents:5250,
    paidAt:'2026-11-30T12:00:00.000Z',paymentStatus:'paid',paymentVerified:true,refundedCents:0,refunds:[],
    adapterVersion:'woopayments-11.3.0',intentId:'pi_synthetic',transactionId:'pi_synthetic',chargeIntentId:'pi_synthetic',intentStatus:'succeeded',
    requestedAmountCents:5250,capturedAmountCents:5250,chargeId:'ch_synthetic',chargeCurrency:'CAD',chargeCaptured:true,chargePaid:true,chargeStatus:'succeeded',
    initialRefundAmountCents:0,initialRefunded:false,initialRefunds:[],modeContext:{siteId:seal.commerceInstanceId,accountId:'acct_synthetic',mode:'test',authenticated:true},
    frozenMode:'test',observedMode:'test',frozenEnvironment:'test',currentEnvironment:'test'};
}
async function connector(t, overrides={}, commerceVersion=2) {
  const db=await openDatabase();t.after(()=>db.close());
  const seen=[];
  const responses={status:structuredClone(status),sale:sale('card',true),receipt:capture(),prepare:{sale:sale(),commerce:structuredClone(seal)},
    catalogue:{currency:'CAD',page:1,perPage:100,total:0,totalPages:1,asOf:'2026-11-30T12:00:00.000Z',products:[]},...overrides};
  const woo=await createWooCommerce({settingsDatabase:db,settingsKey:Buffer.alloc(32,3).toString('base64'),commerceVersion,
    transport:async (_,request)=>{
      seen.push(request);
      if(request.path.endsWith('/status'))return responses.status;
      if(request.path.endsWith('/payment-evidence'))return responses.receipt;
      if(request.path.endsWith('/cancel'))return responses.cancel;
      if(request.path.endsWith('/prepare'))return responses.prepare;
      if(request.path.endsWith('/quote'))return quote;
      if(request.path.includes('/catalogue?'))return responses.catalogue;
      return responses.sale;
    }});
  await woo.saveSettings(credentials);
  return {woo,seen,responses};
}

test('production capture is accepted only for the configured production merchant and environment', async t=>{
  const health=structuredClone(status);health.environment='production';health.wooPayments.testMode=false;
  const receipt=capture();receipt.modeContext.mode='prod';receipt.frozenMode='prod';receipt.observedMode='prod';
  receipt.frozenEnvironment='production';receipt.currentEnvironment='production';
  const {woo,responses}=await connector(t,{status:health,receipt});
  await woo.testConnection();
  assert.deepEqual(await woo.paymentEvidence(seal.saleId),receipt);
  responses.status.environment='staging';responses.receipt.frozenEnvironment='staging';responses.receipt.currentEnvironment='staging';
  const wrong=await connector(t,{status:responses.status,receipt:responses.receipt});
  await assert.rejects(async()=>{await wrong.woo.testConnection();await wrong.woo.paymentEvidence(seal.saleId);},/malformed|unsupported|response/i);
});

test('counter cancellation accepts only a closed native order with exact no-attempt evidence',async t=>{
  const value=sale();value.paymentStatus='cancelled';
  const proof={contract:'opentin.checkout-cancellation',version:1,saleId:seal.saleId,wooOrderId:seal.wooOrderId,
    commerceManifestHash:'a'.repeat(64),state:'cancelled',unpaidVerified:true,providerAttempted:false,intentId:null,transactionId:null};
  const {woo,responses}=await connector(t,{cancel:{sale:value,cancellation:proof}});
  await woo.testConnection();
  assert.deepEqual((await woo.cancelCommerceSale(seal.saleId)).cancellation,proof);
  for(const change of [p=>p.providerAttempted=true,p=>p.intentId='pi_unknown',p=>p.unpaidVerified=false,p=>p.wooOrderId='9999']){
    responses.cancel.cancellation=structuredClone(proof);change(responses.cancel.cancellation);
    await assert.rejects(woo.cancelCommerceSale(seal.saleId));
  }
});

test('explicit v2 uses proof-bound routes, preserves the complete native seal and rejects legacy writers',async t=>{
  const {woo,seen,responses}=await connector(t);
  const health=await woo.testConnection();
  assert.equal(health.checkoutContractVersion,2);assert.equal(health.stockMode,'external_fastapi');
  assert.deepEqual(health.authority,status.authority);assert.equal(health.paymentAccountId,'acct_synthetic');
  const request={saleId:seal.saleId,method:'card',quoteFingerprint:seal.quoteFingerprint};
  const reservation={...Object.fromEntries(['saleId','origin','authority','commerceInstanceId','environment','stockManifestHash','localOrderId'].map(key=>[key,seal[key]])),
    proofId:seal.reservationProofId,lines:seal.lines.map(line=>({...line,inventoryItemId:'1'}))};
  const prepared=await woo.prepareSale(request,reservation);
  assert.deepEqual(prepared.commerce,seal);
  assert.deepEqual(seen.at(-1).body,{request,reservation});
  await woo.quote({items:[]});await woo.catalogue();await woo.getSale(seal.saleId);
  const attachment={proofId:'invented-attachment'};await woo.admitSale(seal.saleId,attachment);
  assert.deepEqual(seen.at(-1).body,{attachment});
  assert.deepEqual(await woo.paymentEvidence(seal.saleId),capture());
  const handoff={proofId:'invented-handoff'};
  responses.sale.fulfillmentStatus='completed';
  assert.equal((await woo.completeCommerce(seal.saleId,handoff)).fulfillmentStatus,'completed');
  assert.deepEqual(seen.at(-1).body,{handoff});
  assert.ok(seen.every(call=>call.path.startsWith('/wp-json/wc/v3/minute-book/commerce-v2/')));
  const count=seen.length;
  await assert.rejects(woo.createSale(request),/Inventory|proof/i);
  await assert.rejects(woo.completeSale(seal.saleId),/Inventory|proof/i);
  assert.equal(seen.length,count);
});

test('only explicit v2 accepts native price-only catalogue rows before Inventory joins locations',async t=>{
  const catalogue={currency:'CAD',page:1,perPage:100,total:1,totalPages:1,asOf:'2026-11-30T12:00:00.000Z',products:[{
    id:'901',name:'Invented product',sku:'TEST',priceCents:1000,stock:0,category:'Test',stockOwnerId:'901',bucketInitialized:true,
    type:'simple',realAvailable:0,fakeAvailable:0,supported:true,disabledReason:'',selectionMode:'location',locations:[]}]};
  const modern=await connector(t,{catalogue});
  assert.deepEqual((await modern.woo.catalogue()).products[0].locations,[]);
  const legacy=await connector(t,{catalogue},1);
  await assert.rejects(legacy.woo.catalogue(),error=>error.code==='invalid_response');
});

test('v2 status cannot accept the legacy OS contract or a different stock mode',async t=>{
  for(const change of [value=>delete value.checkoutContractVersion,value=>value.stockMode='wordpress',value=>value.authority.generation=true]){
    const {woo,responses}=await connector(t);change(responses.status);
    await assert.rejects(woo.testConnection(),error=>error.code==='invalid_response');
  }
});

test('v2 rejects mismatched or privacy-expanding prepare responses',async t=>{
  for(const change of [c=>c.customerEmail='invented@example.invalid',c=>c.lines[0].customerName='Invented',c=>c.totals.totalCents=5251,c=>c.paymentMode='prod']){
    const {woo,responses}=await connector(t);await woo.testConnection();change(responses.prepare.commerce);
    await assert.rejects(woo.prepareSale({saleId:seal.saleId,method:'card',quoteFingerprint:seal.quoteFingerprint},
      {...seal,proofId:seal.reservationProofId,lines:seal.lines}),error=>error.code==='invalid_response');
  }
});

test('v2 capture evidence rejects unverified, wrong money/mode/account, refund and unknown adapter facts',async t=>{
  const changes=[r=>r.paymentVerified=false,r=>r.amountCents=5251,r=>r.capturedAmountCents=5251,r=>r.observedMode='prod',
    r=>r.modeContext.accountId='acct_other',r=>r.currentEnvironment='production',r=>r.refundedCents=1,
    r=>r.initialRefunds=[{}],r=>r.adapterVersion='unknown',r=>r.chargeIntentId='pi_other',r=>r.kind='local_test_capture',r=>r.extra=true];
  for(const change of changes){const {woo,responses}=await connector(t);await woo.testConnection();change(responses.receipt);
    await assert.rejects(woo.paymentEvidence(seal.saleId),error=>error.code==='invalid_response');}
});

test('v2 cash and transfer evidence use the exact backend receipt shape',async t=>{
  const common=Object.fromEntries(['receiptId','wooOrderId','currency','amountCents','paidAt','paymentStatus','paymentVerified','refundedCents','refunds'].map(key=>[key,capture()[key]]));
  for(const [method,receipt] of [['cash',{...common,kind:'recorded_cash',recordedMethod:'cash',cashReceivedCents:6000,changeCents:750}],
    ['etransfer',{...common,kind:'recorded_etransfer',recordedMethod:'etransfer',reference:'TEST-TRANSFER'}]]){
    const {woo}=await connector(t,{sale:sale(method,true),receipt});await woo.testConnection();
    assert.deepEqual(await woo.paymentEvidence(seal.saleId),receipt);
  }
});

test('HTTPS transport admits only the explicit v2 paths and retains public DNS checks',async()=>{
  const prefix='/wp-json/wc/v3/minute-book/commerce-v2';
  const lookup=async()=>[{address:'1.1.1.1',family:4}];
  const request=(_url,_options,callback)=>{
    const outgoing=new EventEmitter();outgoing.end=()=>queueMicrotask(()=>{
      const response=Readable.from([Buffer.from('{}')]);response.statusCode=200;response.headers={'content-type':'application/json'};callback(response);
    });return outgoing;
  };
  for(const [method,path] of [['GET','/status'],['GET','/catalogue?page=1&per_page=100'],['POST','/quote'],['POST','/prepare'],
    ['GET',`/sales/${seal.saleId}`],['GET',`/sales/${seal.saleId}/payment-evidence`],['POST',`/sales/${seal.saleId}/admit`],['POST',`/sales/${seal.saleId}/complete`]]){
    await secureWooRequest(credentials,{method,path:prefix+path},{lookup,request});
  }
  for(const path of ['/sales','/sales/../prepare','/sales/not-a-uuid/admit','/financial-events?after=0&per_page=100']){
    await assert.rejects(secureWooRequest(credentials,{method:'POST',path:prefix+path},{lookup,request}));
  }
  await assert.rejects(secureWooRequest(credentials,{path:prefix+'/status'},{lookup:async()=>[{address:'127.0.0.1',family:4}],request}),error=>error.code==='unsafe_address');
});
