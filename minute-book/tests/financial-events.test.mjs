import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createLedger } from "../server/ledger.mjs";
import { createFinancialEvents } from "../server/financial-events.mjs";
import { fixtureDatabase } from './fixture-database.mjs';

async function fixture(t) {
  const database = fixtureDatabase();
  const ledger = await createLedger({ dbPath: ':memory:', seed: false, ...database.options, namespace: database.options.namespacePrefix + '_demo' });
  t.after(async () => { await ledger.close(); await database.cleanup(); });
  return ledger;
}

test("financial feed posts once, excludes counter orders and never changes the cash drawer", async t => {
  const ledger = await fixture(t);
  await ledger.openCash({ openingCents: 1000, note: "Fixture", idempotencyKey: randomUUID() });
  const base = { cursor: 1, eventId: "wc:101:paid", kind: "payment", orderId: "101", orderNumber: "101", channel: "website", sourceSaleId: null, amountCents: 1000, currency: "CAD", method: "cash", paymentVerified: true, occurredAt: "2026-10-22T18:00:00Z", parentEventId: null };
  const counter = { ...base, cursor: 2, eventId: "wc:102:paid", orderId: "102", channel: "minute_book", sourceSaleId: randomUUID() };
  let events = [base, counter];
  const woo = { getSettings: async () => ({ storeUrl: "https://store.example", connected: true, capabilities: { financialEvents: true } }), financialEvents: async after => ({ events: events.filter(e => e.cursor > after), nextCursor: Math.max(after, events.at(-1)?.cursor || 0), hasMore: false, startAt: "2026-10-01T00:00:00Z" }) };
  const feed = await createFinancialEvents({ database: ledger.database, book: ledger.book, woo });
  const sale = { id: counter.sourceSaleId, type: "sale", source: "woocommerce", description: "Counter sale", category: "Product sales", date: "2026-10-22", createdAt: base.occurredAt, method: "cash", amountCents: 1000, status: "pending", wooOrderId: "102" };
  await ledger.book.record(sale);
  await assert.rejects(feed.reconcile, /no matching posted Minute Book payment/);
  assert.equal((await feed.state()).cursor, 0);
  assert.equal((await ledger.database.prepare('SELECT COUNT(*) AS count FROM external_financial_events').get()).count, 0);
  assert.equal((await ledger.report()).totals.grossSalesCents, 0);
  await ledger.book.record({ ...sale, status: "completed" });
  await feed.reconcile(); await feed.reconcile();
  const restarted = await createFinancialEvents({ database: ledger.database, book: ledger.book, woo });
  await restarted.reconcile();
  assert.equal((await ledger.report()).totals.grossSalesCents, 2000);
  assert.equal((await ledger.cashState()).active.expectedCents, 2000);
  events.push({ ...base, cursor: 3, eventId: "wc:201:refund", kind: "refund", amountCents: 400, parentEventId: base.eventId });
  await feed.reconcile();
  assert.equal((await ledger.report()).totals.netSalesCents, 1600);
  events.push({ ...base, cursor: 4, eventId: "wc:202:refund", kind: "refund", amountCents: 700, parentEventId: base.eventId });
  await assert.rejects(() => feed.reconcile(), /does not reconcile/);
  assert.equal((await feed.state()).cursor, 3);
  assert.equal((await ledger.report()).totals.netSalesCents, 1600);
  events = events.slice(0, 3).concat({ ...base, cursor: 4, eventId: base.eventId, amountCents: 999 });
  await assert.rejects(() => feed.reconcile(), /changed/);
  events[3] = { ...counter, cursor: 4, eventId: "wc:203:refund", kind: "refund", amountCents: 100, parentEventId: counter.eventId };
  await assert.rejects(feed.reconcile, /no matching posted Minute Book refund/);
  assert.equal((await feed.state()).cursor, 3);
  assert.equal(await ledger.database.prepare('SELECT event_id FROM external_financial_events WHERE event_id=?').get('wc:203:refund'), undefined);
  await ledger.book.record({ ...sale, id: `refund_${sale.id}_203`, type: "refund", amountCents: 100, status: "completed", originalTransactionId: sale.id, remoteRefundId: "203" });
  await feed.reconcile();
  assert.equal((await feed.state()).cursor, 4);
  assert.equal((await ledger.report()).totals.netSalesCents, 1500);
});

test('financial feed rejects a malformed page atomically and retries the same cursor', async t => {
  const ledger = await fixture(t);
  const base = { cursor: 1, eventId: 'wc:101:paid', kind: 'payment', orderId: '101', orderNumber: '101', channel: 'website', sourceSaleId: null, amountCents: 1000, currency: 'CAD', method: 'card', paymentVerified: true, occurredAt: '2026-10-22T18:00:00Z', parentEventId: null };
  let events = [base, { ...base, cursor: 2, eventId: 'wc:102:paid', orderId: '102', paymentVerified: false }];
  let startAt = '2026-10-22T18:00:00.000Z';
  const woo = { getSettings: async () => ({ storeUrl: 'https://store.example', connected: true, capabilities: { financialEvents: true } }), financialEvents: async after => ({ events: events.filter(e => e.cursor > after), nextCursor: Math.max(after, ...events.map(e => e.cursor)), hasMore: false, startAt }) };
  const feed = await createFinancialEvents({ database: ledger.database, book: ledger.book, woo });
  await assert.rejects(feed.reconcile, /could not be verified/);
  assert.equal((await ledger.report()).totals.grossSalesCents, 0);
  assert.equal((await feed.state()).cursor, 0);
  events[1].paymentVerified = true;
  await Promise.all([feed.reconcile(), feed.reconcile()]);
  assert.equal((await ledger.report()).totals.grossSalesCents, 2000);
  assert.equal((await feed.state()).cursor, 2);
  events.push({ ...base, cursor: 3, eventId: 'another-payment-for-same-order' });
  await assert.rejects(feed.reconcile, /could not be verified/);
  events = events.slice(0, 2); startAt = '2026-10-01T00:00:00Z';
  await assert.rejects(feed.reconcile, /start date changed/);
  assert.equal((await feed.state()).cursor, 2);
});

test('Minute Book feed association rejects a mismatched or unposted local entry without acknowledgement', async t => {
  for (const mismatch of [{ amountCents: 999 }, { method: 'cash' }, { wooOrderId: '999' }, { source: 'local' }, { status: 'pending' }]) {
    await t.test(JSON.stringify(mismatch), async t => {
      const ledger = await fixture(t);
      const sourceSaleId = randomUUID();
      const event = { cursor: 1, eventId: 'wc:101:paid', kind: 'payment', orderId: '101', orderNumber: '101', channel: 'minute_book', sourceSaleId, amountCents: 1000, currency: 'CAD', method: 'card', paymentVerified: true, occurredAt: '2026-10-22T18:00:00Z', parentEventId: null };
      await ledger.book.record({ id: sourceSaleId, type: 'sale', source: 'woocommerce', description: 'Synthetic local sale', category: 'Product sales', date: '2026-10-22', createdAt: event.occurredAt, method: 'card', amountCents: 1000, status: 'completed', wooOrderId: '101', ...mismatch });
      const before = (await ledger.report()).totals;
      const woo = { getSettings: async () => ({ storeUrl: 'https://store.example', connected: true, capabilities: { financialEvents: true } }), financialEvents: async () => ({ events: [event], nextCursor: 1, hasMore: false, startAt: '2026-10-01T00:00:00Z' }) };
      const feed = await createFinancialEvents({ database: ledger.database, book: ledger.book, woo });
      await assert.rejects(feed.reconcile, /no matching posted Minute Book payment/);
      assert.equal((await feed.state()).cursor, 0);
      assert.equal((await ledger.database.prepare('SELECT COUNT(*) AS count FROM external_financial_events').get()).count, 0);
      assert.deepEqual((await ledger.report()).totals, before);
    });
  }
});
