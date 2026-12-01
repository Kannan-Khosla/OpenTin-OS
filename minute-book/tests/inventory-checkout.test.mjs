import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../server/database.mjs';
import { createInventoryCheckout } from '../server/inventory-checkout.mjs';

test('counter checkout reserves and attaches before tender; handoff retries reuse the saved proof', async t => {
  const database = await openDatabase(); t.after(() => database.close());
  const events = []; const bodies = [];
  const catalogue = { authority: { system: 'opentin-fastapi', instanceId: 'a1111111-1111-4111-8111-111111111111', generation: 1 }, commerceInstanceId: 'c1111111-1111-4111-8111-111111111111', environment: 'local_test', products: [{ productId: '101', inventoryItemId: '1', wooProductId: '101', wooVariationId: null, wooStockOwnerId: '101', locations: [{ id: '2', available: 8 }] }] };
  const stock = { catalogue: async () => catalogue, reserve: async body => { events.push('reserve'); return { ...body, authority: body.expectedAuthority, proofId: 'reserve', localOrderId: '1' }; }, attach: async () => { events.push('attach'); return { proofId: 'attach' }; }, handoff: async body => { bodies.push(body); events.push('handoff'); if (bodies.length === 1) throw Error('response lost'); return { proofId: 'handoff', state: 'completed' }; } };
  const merchant = { prepareSale: async request => { events.push('prepare'); return { sale: { saleId: request.saleId }, commerce: { saleId: request.saleId, wooOrderId: '910001' } }; }, admitSale: async id => { events.push('tender'); return { saleId: id, paymentStatus: 'paid', paymentVerified: true }; }, getSale: async id => ({ saleId: id, fulfillmentStatus: 'reserved' }), paymentEvidence: async () => ({ kind: 'local_test_capture', receiptId: 'once', paidAt: new Date().toISOString() }), completeCommerce: async id => ({ saleId: id, fulfillmentStatus: 'completed' }) };
  const checkout = await createInventoryCheckout({ database, merchant, clientForActor: () => stock, catalogueActorId: 'a2222222-2222-4222-8222-222222222222' });
  const request = { saleId: 'b1111111-1111-4111-8111-111111111111', method: 'card', items: [{ productId: '101', locationId: '2', quantity: 2 }] };
  await checkout.createSale(request, { actorId: 'a2222222-2222-4222-8222-222222222222' });
  assert.deepEqual(events, ['reserve', 'prepare', 'attach', 'tender']);
  await assert.rejects(checkout.completeSale(request.saleId), /response lost/);
  await checkout.completeSale(request.saleId); await checkout.completeSale(request.saleId);
  assert.deepEqual(bodies[0], bodies[1]);
  assert.equal(bodies[0].commerceManifestHash.length, 64);
  const changed = structuredClone(request); changed.items[0].quantity = 3;
  await assert.rejects(checkout.createSale(changed, { actorId: 'a2222222-2222-4222-8222-222222222222' }), /different sale/);
});

test('an attachment failure never admits tender or attempts handoff', async t => {
  const database = await openDatabase(); t.after(() => database.close());
  let tender = false;
  const stock = { catalogue: async () => ({ authority: {}, commerceInstanceId: 'site', environment: 'test', products: [{ productId: '101', inventoryItemId: '1', wooProductId: '101', wooVariationId: null, wooStockOwnerId: '101', locations: [{ id: '2', available: 8 }] }] }), reserve: async () => ({}), attach: async () => { throw Error('attachment rejected'); } };
  const checkout = await createInventoryCheckout({ database, merchant: { prepareSale: async () => ({ commerce: {} }), admitSale: async () => { tender = true; } }, clientForActor: () => stock, catalogueActorId: 'actor' });
  await assert.rejects(checkout.createSale({ saleId: 'sale', items: [{ productId: '101', locationId: '2', quantity: 1 }] }, { actorId: 'actor' }), /attachment rejected/);
  assert.equal(tender, false);
});

test('unpaid cancellation closes native payment before releasing stock and recovers the same release after a timeout',async t=>{
  const database=await openDatabase();t.after(()=>database.close());
  const events=[],releaseBodies=[];
  const catalogue={authority:{system:'opentin-fastapi',instanceId:'a1111111-1111-4111-8111-111111111111',generation:1},commerceInstanceId:'c1111111-1111-4111-8111-111111111111',environment:'staging',products:[{productId:'101',inventoryItemId:'1',wooProductId:'101',wooVariationId:null,wooStockOwnerId:'101',locations:[{id:'2',available:8}]}]};
  const stock={catalogue:async()=>catalogue,reserve:async()=>({}),attach:async()=>({}),release:async body=>{
    events.push('release');releaseBodies.push(body);if(releaseBodies.length===1)throw Error('release response lost');return {state:'cancelled'};}};
  let cancelled=false;
  const merchant={prepareSale:async request=>({commerce:{...catalogue,saleId:request.saleId,wooOrderId:'9001'}}),admitSale:async()=>({paymentStatus:'pending'}),
    cancelCommerceSale:async id=>{events.push('native-close');cancelled=true;return {cancellation:{saleId:id,wooOrderId:'9001'}};},
    getSale:async()=>({paymentStatus:cancelled?'cancelled':'pending',fulfillmentStatus:'reserved'})};
  const checkout=await createInventoryCheckout({database,merchant,clientForActor:()=>stock});
  const request={saleId:'b1111111-1111-4111-8111-111111111111',items:[{productId:'101',locationId:'2',quantity:1}]};
  await checkout.createSale(request,{actorId:'a2222222-2222-4222-8222-222222222222'});
  await assert.rejects(checkout.cancelSale(request.saleId),/response lost/);
  assert.deepEqual(events,['native-close','release']);
  assert.equal((await checkout.cancelSale(request.saleId)).paymentStatus,'cancelled');
  assert.deepEqual(releaseBodies[0],releaseBodies[1]);
  const length=events.length;await checkout.cancelSale(request.saleId);assert.equal(events.length,length);
});
