import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import test from 'node:test';
import { openDatabase } from '../server/database.mjs';
import { validateQuote, validateSale } from '../server/woocommerce.mjs';

const origin = 'http://127.0.0.1:4389';
const catalogue = async () => ({ products: [101, 102].map((id, i) => ({ inventoryItemId: String(i + 1),
  productId: String(id), wooProductId: String(id), wooVariationId: null, wooStockOwnerId: String(id),
  name: `Local test product ${id}`, sku: `TEST-${id}`, available: 20,
  locations: [{ id: String(i + 1), name: 'Local test shelf', available: 20 }] })) });
const canonical = value => JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v);
const hash = commerce => createHash('sha256').update('opentin.checkout-commerce:v2\n' + canonical(commerce)).digest('hex');
function reservation(request) {
  return { contract: 'opentin.checkout-reservation', version: 2, proofId: `checkout:${request.saleId}:reserve`,
    operation: 'reserve', state: 'reserved', saleId: request.saleId, origin: 'counter',
    authority: { system: 'opentin-fastapi', instanceId: 'a1111111-1111-4111-8111-111111111111', generation: 1 },
    commerceInstanceId: 'c1111111-1111-4111-8111-111111111111', environment: 'local_test',
    stockManifestHash: 'a'.repeat(64), localOrderId: '1', lines: request.items.map((item, i) => ({
      saleLineId: `line-${i + 1}`, localOrderItemId: String(i + 1), inventoryItemId: String(i + 1),
      wooProductId: item.productId, wooVariationId: null, wooStockOwnerId: item.productId, quantity: item.quantity,
      segments: [{ inventoryItemLocationId: item.locationId, quantity: item.quantity, allocationLineId: String(i + 1) }] })) };
}
const attachment = commerce => ({ contract: 'opentin.checkout-attachment', version: 2,
  proofId: `checkout:${commerce.saleId}:attach`, operation: 'attach', state: 'attached_reserved',
  ...Object.fromEntries(['saleId','origin','authority','commerceInstanceId','environment','stockManifestHash',
    'reservationProofId','localOrderId','wooOrderId'].map(key => [key, commerce[key]])), commerceManifestHash: hash(commerce),
  lines: commerce.lines.map(({saleLineId,localOrderItemId,wooOrderItemId}) => ({saleLineId,localOrderItemId,wooOrderItemId})),
  paymentVerified: false, payableAdmission: false });

test('local commerce preserves quotes, native seal, admission/payment and restart identity', async t => {
  const { createLocalTestCommerce } = await import('../development/local-test-commerce.mjs');
  const directory = await mkdtemp(join(tmpdir(), 'opentin-local-commerce-'));
  let db = await openDatabase({ dbPath: join(directory, 'invented.sqlite') });
  t.after(async () => { await db.close(); await rm(directory, { recursive: true, force: true }); });
  let merchant = await createLocalTestCommerce({ database: db, stockCatalogue: catalogue, origin });
  const health = await merchant.getSettings();
  assert.equal(health.localTest, true);
  assert.equal(health.wooPayments.testMode, true);
  assert.equal((await merchant.catalogue()).products[1].priceCents, 3500);
  const items = [{ productId: '101', quantity: 2, locationId: '1' }, { productId: '102', quantity: 1, locationId: '2' }];
  const quote = await merchant.quote({ items });
  assert.deepEqual(validateQuote(quote), quote);
  assert.equal(quote.totalCents, 7875);
  assert.equal((await merchant.quote({ items })).quoteFingerprint, quote.quoteFingerprint);
  const request = { saleId: randomUUID(), items, quoteFingerprint: quote.quoteFingerprint, method: 'cash', cashReceivedCents: 8000, reference: '' };
  const reserved = reservation(request);
  const prepared = await merchant.prepareSale(request, reserved);
  assert.deepEqual(validateSale(prepared.sale, origin), prepared.sale);
  assert.equal(prepared.sale.paymentVerified, false);
  assert.equal(prepared.commerce.lines.length, 2);
  assert.deepEqual(prepared.sale.items, quote.items);
  assert.equal(prepared.commerce.totals.totalCents, 7875);
  assert.equal(prepared.commerce.taxLines[0].tax, '3.750000');
  assert.deepEqual(prepared.commerce.lines.map(line => line.taxes.total[0].amount), ['2.000000', '1.750000']);
  assert.ok(Number(prepared.sale.orderId) >= 910001);
  await assert.rejects(merchant.paymentEvidence(request.saleId), /admi|paid|settled/i);
  await assert.rejects(merchant.settleTestPayment(request.saleId), /attach|admi/i);
  await assert.rejects(merchant.prepareSale({ ...request, reference: 'changed' }, reserved), /different|changed|conflict/i);
  const attached = attachment(prepared.commerce);
  await assert.rejects(merchant.admitSale(request.saleId, { ...attached, wooOrderId: '999' }), /attach|match/i);
  const paid = await merchant.admitSale(request.saleId, attached);
  assert.equal(paid.paymentStatus, 'paid');
  const evidence = await merchant.paymentEvidence(request.saleId);
  assert.equal(evidence.kind, 'local_test_capture');
  assert.equal(evidence.amountCents, 7875);
  await assert.rejects(merchant.completeCommerce(request.saleId, {}), /handoff/i);
  const handoff = { contract: 'opentin.checkout-handoff', version: 1, state: 'completed',
    proofId: `checkout:${request.saleId}:handoff`, saleId: request.saleId, localOrderId: '1', wooOrderId: paid.orderId,
    commerceManifestHash: hash(prepared.commerce), paymentReceiptId: evidence.receiptId, pickId: '1', fulfillmentId: '1' };
  assert.equal((await merchant.completeCommerce(request.saleId, handoff)).fulfillmentStatus, 'completed');
  await db.close();
  db = await openDatabase({ dbPath: join(directory, 'invented.sqlite') });
  merchant = await createLocalTestCommerce({ database: db, stockCatalogue: catalogue, origin });
  assert.deepEqual(await merchant.paymentEvidence(request.saleId), evidence);
  assert.equal((await merchant.getSale(request.saleId)).fulfillmentStatus, 'completed');
  assert.deepEqual((await merchant.prepareSale(request, reserved)).commerce, prepared.commerce);
  await assert.rejects(merchant.createSale(request), error => error.status === 503 && /v2/i.test(error.message));
});

test('test card requires admission and explicit settlement; transfer is recorded on admission', async t => {
  const { createLocalTestCommerce } = await import('../development/local-test-commerce.mjs');
  const db = await openDatabase();
  t.after(() => db.close());
  const merchant = await createLocalTestCommerce({ database: db, stockCatalogue: catalogue, origin });
  for (const method of ['card', 'etransfer']) {
    const items = [{ productId: '101', quantity: 1, locationId: '1' }];
    const quote = await merchant.quote({ items });
    const request = { saleId: randomUUID(), items, method, quoteFingerprint: quote.quoteFingerprint, reference: method === 'etransfer' ? 'TEST-TRANSFER' : '' };
    const prepared = await merchant.prepareSale(request, reservation(request));
    const admitted = await merchant.admitSale(request.saleId, attachment(prepared.commerce));
    if (method === 'card') {
      assert.equal(admitted.paymentStatus, 'pending');
      assert.equal(admitted.paymentUrl, `${origin}/_local-checkout/${request.saleId}`);
      await assert.rejects(merchant.paymentEvidence(request.saleId), /paid|settled/i);
      const settled = await merchant.settleTestPayment(request.saleId);
      assert.equal(settled.paymentUrl, null);
      assert.equal(settled.paymentVerified, true);
    }
    assert.equal((await merchant.paymentEvidence(request.saleId)).amountCents, 2100);
  }
  await assert.rejects(merchant.quote({ items: [{ productId: '999', quantity: 1, locationId: '1' }] }));
  await assert.rejects(merchant.quote({ items: [{ productId: '101', quantity: 21, locationId: '1' }] }));
  await assert.rejects(merchant.quote({ items: [{ productId: '101', quantity: true, locationId: '1' }] }));
});
