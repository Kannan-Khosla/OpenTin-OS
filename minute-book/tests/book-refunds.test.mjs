import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID, createHash } from "node:crypto";
import { createStoreLedger } from "../server/store-ledger.mjs";
import { wooError } from "../server/woocommerce.mjs";
async function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "minute-book-refunds-"));
  const dbPath = join(directory, "store.sqlite");
  const databaseUrl = process.env.MINUTE_BOOK_TEST_DATABASE_URL;
  const namespace = "minute_book_refund_test_" + randomUUID().replaceAll("-", "");
  const orders = new Map(),
    quotes = new Map(),
    reads = [];
  let failAfterCreate = false;
  const settings = {
    storeUrl: "https://opentin.ca",
    configured: true,
    connected: true,
    inventory: {
      ready: true
    },
    capabilities: {
      catalogue: true,
      quote: true,
      createSales: true,
      completeSales: true
    },
    wooPayments: {
      enabled: true,
      testMode: true
    }
  };
  const woo = {
    getSettings: () => ({
      ...settings
    }),
    saveSettings: body => Object.assign(settings, {
      storeUrl: body.storeUrl || settings.storeUrl
    }),
    testConnection: async () => settings,
    catalogue: async () => ({
      products: [],
      total: 0,
      asOf: new Date().toISOString(),
      lastRefreshedAt: new Date().toISOString()
    }),
    quote: async body => {
      const items = body.items.map(item => ({
        ...item,
        name: "Store paper",
        sku: "PAPER",
        stockOwnerId: item.productId,
        unitPriceCents: 1000,
        lineSubtotalCents: item.quantity * 1000,
        lineTaxCents: item.quantity * 50,
        lineTotalCents: item.quantity * 1050
      }));
      const subtotalCents = items.reduce((sum, item) => sum + item.lineSubtotalCents, 0);
      const quoteFingerprint = createHash("sha256").update(JSON.stringify(items)).digest("hex");
      const result = {
        items,
        currency: "CAD",
        subtotalCents,
        taxCents: subtotalCents / 20,
        totalCents: subtotalCents * 1.05,
        roundingAdjustmentCents: 0,
        quoteFingerprint,
        taxBasis: "store_base_address",
        expiresAt: new Date(Date.now() + 300000).toISOString(),
        asOf: new Date().toISOString()
      };
      quotes.set(quoteFingerprint, result);
      return result;
    },
    createSale: async body => {
      if (!orders.has(body.saleId)) {
        const quote = quotes.get(body.quoteFingerprint),
          paid = body.method !== "card";
        const orderId = String(200 + orders.size);
        orders.set(body.saleId, {
          ...quote,
          saleId: body.saleId,
          orderId,
          orderNumber: orderId,
          method: body.method,
          paymentStatus: paid ? "paid" : "pending",
          paymentVerified: paid,
          fulfillmentStatus: "reserved",
          paymentUrl: paid ? null : `https://opentin.ca/checkout/order-pay/${orderId}/?key=synthetic`,
          refunds: [],
          refundedCents: 0,
          reference: body.reference || "",
          createdAt: new Date().toISOString(),
          lastError: "",
          orderAdminUrl: `https://opentin.ca/wp-admin/admin.php?page=wc-orders&action=edit&id=${orderId}`
        });
      }
      if (failAfterCreate) {
        failAfterCreate = false;
        throw wooError("Interrupted after creating the order.");
      }
      return structuredClone(orders.get(body.saleId));
    },
    getSale: async id => {
      reads.push(id);
      if (!orders.has(id)) throw wooError("Not found.", {
        code: "not_found",
        status: 404,
        remoteStatus: 404
      });
      return structuredClone(orders.get(id));
    },
    completeSale: async id => {
      const sale = orders.get(id);
      sale.fulfillmentStatus = "completed";
      return structuredClone(sale);
    }
  };
  const options = { dbPath, databaseUrl, namespace, woo };
  let book = await createStoreLedger(options);
  t.after(async () => {
    if (databaseUrl) await book.database.exec(`DROP SCHEMA "${namespace}" CASCADE`);
    await book.close();
    rmSync(directory, {
      force: true,
      recursive: true
    });
  });
  return {
    orders,
    reads,
    woo,
    get book() {
      return book;
    },
    failNextCreate() {
      failAfterCreate = true;
    },
    async restart() {
      await book.close();
      book = await createStoreLedger(options);
      return book;
    },
    async request(method = "cash") {
      await book.refresh();
      const items = [{
        productId: "101",
        quantity: 1,
        bucket: "real"
      }];
      const quote = await book.quote({
        items
      });
      return {
        items,
        quoteFingerprint: quote.quoteFingerprint,
        method,
        ...(method === "cash" ? {
          cashReceivedCents: 2000
        } : {}),
        idempotencyKey: randomUUID()
      };
    }
  };
}
const cashOpen = () => ({
  openingCents: 2000,
  note: "Counted float",
  idempotencyKey: randomUUID()
});
const refund = (id, amountCents, date = new Date().toISOString()) => ({
  id,
  amountCents,
  date,
  reason: "Customer return"
});
test("verified partial and full refunds append offsets without removing the paid sale; restart and repeated refresh dedupe", async t => {
  const api = await fixture(t);
  const request = await api.request();
  await api.book.openCash(cashOpen());
  const sale = (await api.book.sale(request)).transaction;
  const remote = api.orders.get(sale.id);
  assert.equal((await api.book.cashState()).active.expectedCents, 3050);
  remote.refunds = [refund("601", 400)];
  remote.refundedCents = 400;
  remote.paymentStatus = "partially_refunded";
  const partial = (await api.book.refreshSale(sale.id)).transaction;
  assert.equal(partial.status, "completed");
  assert.equal(partial.refundedCents, 400);
  assert.equal(partial.orderAdminUrl, remote.orderAdminUrl);
  assert.equal((await api.book.report()).totals.grossSalesCents, 1050);
  assert.equal((await api.book.report()).totals.netSalesCents, 650);
  assert.equal((await api.book.cashState()).active.expectedCents, 2650);
  await api.book.refreshSale(sale.id);
  assert.equal((await api.book.history({
    type: "refund"
  })).total, 1);
  const restarted = await api.restart();
  assert.equal((await restarted.report()).totals.refundsCents, 400);
  remote.refunds.push(refund("602", 650));
  remote.refundedCents = 1050;
  remote.paymentStatus = "refunded";
  await restarted.refreshSale(sale.id);
  await restarted.refreshSale(sale.id);
  assert.equal((await restarted.report()).totals.grossSalesCents, 1050);
  assert.equal((await restarted.report()).totals.refundsCents, 1050);
  assert.equal((await restarted.report()).totals.netSalesCents, 0);
  assert.equal((await restarted.transaction(sale.id)).signedAmountCents, 1050);
  assert.equal((await restarted.history({
    type: "refund"
  })).total, 2);
  assert.equal((await restarted.cashState()).active.expectedCents, 2000);
  const rows = (await restarted.history({
    type: "refund"
  })).transactions;
  assert.ok(rows.every(row => row.originalTransactionId === sale.id && row.signedAmountCents < 0));
  assert.match(await restarted.csv({
    type: "refund"
  }), /WooCommerce order ID/);
  assert.equal((await restarted.csv({
    type: "refund"
  })).split("\r\n").length, 4);
  assert.equal((await restarted.closeCash({
    sessionId: (await restarted.cashState()).active.id,
    countedCents: 2000,
    idempotencyKey: randomUUID()
  })).session.varianceCents, 0);
  assert.equal((await (await api.restart()).history()).total, 3);
});
test("changed or missing refund evidence cannot rewrite money; insufficient proof cannot append a new refund", async t => {
  const api = await fixture(t);
  const sale = (await api.book.sale(await api.request())).transaction;
  const remote = api.orders.get(sale.id);
  remote.refunds = [refund("701", 500)];
  remote.refundedCents = 500;
  remote.paymentStatus = "partially_refunded";
  await api.book.refreshSale(sale.id);
  remote.refunds[0].amountCents = 600;
  remote.refundedCents = 600;
  await assert.rejects(async () => await api.book.refreshSale(sale.id), error => error.code === "immutable_conflict" && error.requiresReconciliation);
  assert.equal((await api.book.report()).totals.refundsCents, 500);
  assert.equal((await api.book.transaction(sale.id)).refundedCents, 500);
  remote.refunds = [];
  remote.refundedCents = 0;
  await assert.rejects(async () => await api.book.refreshSale(sale.id), /changed or disappeared/);
  assert.equal((await api.book.history({
    type: "refund"
  })).total, 1);
  remote.refunds = [refund("701", 500, (await api.book.history({
    type: "refund"
  })).transactions[0].remoteDate), refund("702", 100)];
  remote.refundedCents = 600;
  remote.paymentVerified = false;
  remote.paymentStatus = "needs_attention";
  const attention = (await api.book.refreshSale(sale.id)).transaction;
  assert.equal(attention.status, "completed");
  assert.equal(attention.requiresReconciliation, true);
  assert.equal((await api.book.report()).totals.grossSalesCents, 1050);
  assert.equal((await api.book.report()).totals.refundsCents, 500);
  assert.equal((await api.book.history({
    type: "refund"
  })).total, 1);
});
test("uncertain cash intent blocks closing across restart; reconciliation records its cash exactly once", async t => {
  const api = await fixture(t);
  const body = await api.request();
  await api.book.openCash(cashOpen());
  api.failNextCreate();
  let id;
  await assert.rejects(async () => await api.book.sale(body), error => {
    id = error.transaction.id;
    return error.requiresReconciliation;
  });
  assert.equal((await api.book.history()).total, 1);
  assert.equal((await api.book.report()).totals.grossSalesCents, 0);
  assert.match((await api.book.cashState()).active.closeBlockedReason, /unresolved/);
  const reopened = await api.restart();
  await assert.rejects(async () => await reopened.closeCash({
    sessionId: (await reopened.cashState()).active.id,
    countedCents: 3050,
    idempotencyKey: randomUUID()
  }), /unresolved/);
  await reopened.refreshSale(id);
  assert.equal((await reopened.cashState()).active.expectedCents, 3050);
  assert.equal((await reopened.cashState()).active.closeBlockedReason, "");
  assert.equal((await reopened.sale(body)).transaction.id, id);
  assert.equal((await reopened.report()).totals.grossSalesCents, 1050);
  assert.equal((await reopened.closeCash({
    sessionId: (await reopened.cashState()).active.id,
    countedCents: 3050,
    idempotencyKey: randomUUID()
  })).session.varianceCents, 0);
});
test("background checks rotate over more than 100 historical orders and only read remote sales", async t => {
  const api = await fixture(t);
  const initial = (await api.book.sale(await api.request())).transaction;
  await api.book.completeSale(initial.id);
  const db = api.book.database;
  const source = await db.prepare("SELECT * FROM store_sales WHERE id=?").get(initial.id);
  const columns = Object.keys(source).filter(column => column !== "rowid");
  const insert = db.prepare("INSERT INTO store_sales(" + columns.join(",") + ") VALUES(" + columns.map(() => "?").join(",") + ")");
  let last;
  await db.transaction(async () => {
    for (let index = 0; index < 112; index++) {
      const id = randomUUID(),
        orderId = String(400 + index);
      const remote = {
        ...structuredClone(api.orders.get(initial.id)),
        saleId: id,
        orderId,
        orderNumber: orderId
      };
      api.orders.set(id, remote);
      const saved = {
        ...source,
        id,
        client_key: randomUUID(),
        request_json: JSON.stringify({
          ...JSON.parse(source.request_json),
          saleId: id
        }),
        result_json: JSON.stringify(remote),
        created_at: "2020-01-01T12:00:00.000Z",
        updated_at: "2020-01-01T12:00:00.000Z"
      };
      await insert.run(...columns.map(column => saved[column]));
      last = id;
    }
  });
  await api.restart();
  const remote = api.orders.get(last);
  remote.refunds = [refund("888", 1050)];
  remote.refundedCents = 1050;
  remote.paymentStatus = "refunded";
  api.reads.length = 0;
  for (let index = 0; index < 6; index++) await api.book.refresh();
  assert.equal(new Set(api.reads).size, 60);
  await api.restart(); // The round-robin cursor persists rather than starting again at the first orders.
  for (let index = 0; index < 6; index++) await api.book.refresh();
  assert.equal(new Set(api.reads).size, 113);
  assert.equal((await api.book.report()).totals.grossSalesCents, 113 * 1050);
  assert.equal((await api.book.report()).totals.refundsCents, 1050);
  assert.equal((await api.book.history({
    type: "refund"
  })).transactions[0].originalTransactionId, last);
  assert.equal(api.orders.size, 113);
});
test("local cash does not bind a merchant and expenses use the same database and methods", async t => {
  const api = await fixture(t);
  assert.equal(api.book.database, api.book.ledger.database);
  await api.book.openCash(cashOpen());
  assert.equal(await api.book.database.prepare("SELECT value FROM store_metadata WHERE key='store_url'").get(), undefined);
  await api.book.saveSettings({
    storeUrl: "https://different-shop.ca"
  });
  const original = (await api.book.expense({
    merchant: "Local postage",
    category: "Shipping & postage",
    amountCents: 200,
    method: "cash",
    date: "2020-01-01",
    idempotencyKey: randomUUID()
  })).transaction;
  const reverse = await api.book.reverseExpense(original.id, {
    reason: "Incorrect receipt",
    idempotencyKey: randomUUID()
  });
  assert.equal(reverse.original.reversedBy, reverse.transaction.id);
  assert.equal((await api.book.report()).totals.netExpensesCents, 0);
  assert.equal((await api.book.cashState()).active.expectedCents, 2000);
  assert.equal((await api.book.data()).mode, "store");
});
