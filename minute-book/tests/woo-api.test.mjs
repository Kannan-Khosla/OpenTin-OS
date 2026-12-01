import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createApp } from "../server/index.mjs";
import { createWooCommerce, wooError } from "../server/woocommerce.mjs";
import { createStoreLedger } from "../server/store-ledger.mjs";
import { openDatabase } from "../server/database.mjs";
import { fixtureDatabase } from "./fixture-database.mjs";
const credentials = {
  storeUrl: "https://opentin.ca",
  consumerKey: "ck_" + "a".repeat(40),
  consumerSecret: "cs_" + "b".repeat(40)
};
const status = {
  version: "0.1.0",
  currency: "CAD",
  storeCountry: "CA",
  wooPayments: {
    enabled: true,
    testMode: true
  },
  inventory: {
    authority: "opentin-inventory-preview",
    ready: true
  },
  capabilities: {
    catalogue: true,
    quote: true,
    createSales: true,
    completeSales: true
  },
  taxBasis: "store_base_address"
};
const product = id => ({
  id: String(id),
  name: "Store item " + id,
  sku: "STORE-" + id,
  priceCents: 1000,
  stock: 20,
  category: "Supplies",
  stockOwnerId: String(id),
  bucketInitialized: true,
  type: "simple",
  realAvailable: 12,
  fakeAvailable: 8,
  supported: true,
  disabledReason: ""
});
function bridge() {
  const fixture = {
    calls: [],
    products: [product(101), product(102)],
    orders: new Map(),
    quotes: new Map(),
    failAfterCreate: false,
    failAfterComplete: false,
    failBeforeCreate: false,
    failPage: 0,
    rejectCreate: "",
    completed: 0
  };
  fixture.transport = async (_settings, request) => {
    fixture.calls.push(structuredClone(request));
    const url = new URL(request.path, credentials.storeUrl);
    const path = url.pathname.replace("/wp-json/wc/v3/minute-book", "");
    if (path === "/status") return status;
    if (path === "/catalogue") {
      const page = Number(url.searchParams.get("page"));
      if (page === fixture.failPage) throw wooError("Catalogue connection failed.");
      return {
        products: fixture.products.slice((page - 1) * 100, page * 100),
        total: fixture.products.length,
        totalPages: Math.max(1, Math.ceil(fixture.products.length / 100)),
        page,
        perPage: 100,
        currency: "CAD",
        asOf: new Date().toISOString()
      };
    }
    if (path === "/quote") {
      const items = request.body.items.map(item => {
        const source = fixture.products.find(product => product.id === item.productId);
        if (!source) throw wooError("Product not found.", {
          status: 409,
          code: "unsupported_product"
        });
        const subtotal = source.priceCents * item.quantity;
        return {
          ...item,
          name: source.name,
          sku: source.sku,
          stockOwnerId: source.stockOwnerId,
          unitPriceCents: source.priceCents,
          lineSubtotalCents: subtotal,
          lineTaxCents: subtotal / 20,
          lineTotalCents: subtotal * 1.05
        };
      });
      const subtotalCents = items.reduce((total, item) => total + item.lineSubtotalCents, 0);
      const taxCents = items.reduce((total, item) => total + item.lineTaxCents, 0);
      const quoteFingerprint = createHash("sha256").update(JSON.stringify(items)).digest("hex");
      const result = {
        currency: "CAD",
        subtotalCents,
        taxCents,
        totalCents: subtotalCents + taxCents,
        roundingAdjustmentCents: 0,
        taxBasis: "store_base_address",
        quoteFingerprint,
        expiresAt: new Date(Date.now() + 300000).toISOString(),
        items,
        asOf: new Date().toISOString()
      };
      fixture.quotes.set(quoteFingerprint, result);
      return result;
    }
    if (path === "/sales") {
      if (fixture.rejectCreate) throw wooError("Prepare a new quote.", {
        status: 409,
        code: fixture.rejectCreate
      });
      if (fixture.failBeforeCreate) {
        fixture.failBeforeCreate = false;
        throw wooError("Connection failed before any response.");
      }
      const body = request.body;
      if (!fixture.orders.has(body.saleId)) {
        const quote = fixture.quotes.get(body.quoteFingerprint);
        const orderId = String(900 + fixture.orders.size);
        fixture.orders.set(body.saleId, {
          saleId: body.saleId,
          orderId,
          orderNumber: orderId,
          currency: "CAD",
          subtotalCents: quote.subtotalCents,
          taxCents: quote.taxCents,
          totalCents: quote.totalCents,
          roundingAdjustmentCents: quote.roundingAdjustmentCents,
          method: body.method,
          paymentStatus: body.method === "card" ? "pending" : "paid",
          paymentVerified: body.method !== "card",
          refunds: [],
          refundedCents: 0,
          fulfillmentStatus: "reserved",
          paymentUrl: body.method === "card" ? "https://opentin.ca/checkout/order-pay/" + orderId + "/?key=synthetic" : null,
          reference: body.reference || "",
          items: quote.items,
          createdAt: new Date().toISOString(),
          lastError: ""
        });
      }
      if (fixture.failAfterCreate) {
        fixture.failAfterCreate = false;
        throw wooError("Connection interrupted after order creation.");
      }
      return structuredClone(fixture.orders.get(body.saleId));
    }
    const id = path.split("/")[2];
    const sale = fixture.orders.get(id);
    if (!sale) throw wooError("Sale not found.", {
      status: 404,
      remoteStatus: 404,
      code: "not_found"
    });
    if (path.endsWith("/complete")) {
      if (sale.paymentStatus !== "paid") throw wooError("Not paid.", {
        status: 409,
        code: "unpaid"
      });
      if (sale.fulfillmentStatus !== "completed") fixture.completed++;
      sale.fulfillmentStatus = "completed";
      if (fixture.failAfterComplete) {
        fixture.failAfterComplete = false;
        throw wooError("Connection interrupted after stock handoff.");
      }
    }
    return structuredClone(sale);
  };
  return fixture;
}
async function app(t, fixture = bridge(), options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "minute-book-woo-api-"));
  const database = fixtureDatabase();
  const paths = {
    dbPath: join(directory, "demo.sqlite"),
    storeDbPath: join(directory, "store.sqlite"),
    settingsPath: join(directory, "woocommerce.json")
  };
  let current;
  let base;
  let integrationsEnabled = options.integrationsEnabled ?? true;
  const start = async () => {
    current = await createApp({
      ...paths,
      ...database.options,
      integrationsEnabled,
      wooTransport: fixture.transport,
      authEnabled: false
    });
    await new Promise((resolve, reject) => {
      current.server.once("error", reject);
      current.server.listen(0, "127.0.0.1", resolve);
    });
    base = "http://127.0.0.1:" + current.server.address().port;
  };
  await start();
  t.after(async () => {
    await current.close();
    await database.cleanup();
    await rm(directory, {
      recursive: true,
      force: true
    });
  });
  const api = {
    fixture,
    ...paths,
    openStoreDatabase: () => openDatabase({
      dbPath: paths.storeDbPath,
      databaseUrl: database.options.databaseUrl,
      namespace: database.options.namespacePrefix + "_store"
    }),
    get base() {
      return base;
    },
    restart: async (options = {}) => {
      await current.close();
      if (Object.hasOwn(options, "integrationsEnabled")) integrationsEnabled = options.integrationsEnabled;
      await start();
    },
    get: async (path, workspace = "store") => (await fetch(base + path + "?workspace=" + workspace)).json(),
    post: async (path, body = {}, workspace = "store") => {
      const response = await fetch(base + path + "?workspace=" + workspace, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Minute-Book": "1"
        },
        body: JSON.stringify(body)
      });
      return {
        status: response.status,
        body: await response.json()
      };
    },
    connect: async () => {
      assert.equal((await api.post("/api/woocommerce/settings", credentials)).status, 200);
      assert.equal((await api.post("/api/woocommerce/refresh")).status, 200);
    },
    quote: async () => {
      const result = await api.post("/api/quote", {
        items: [{
          productId: "101",
          quantity: 1,
          bucket: "real"
        }]
      });
      assert.equal(result.status, 200);
      return result.body;
    }
  };
  return api;
}
const sale = quote => ({
  items: [{
    productId: "101",
    quantity: 1,
    bucket: "real"
  }],
  method: "cash",
  cashReceivedCents: 2000,
  quoteFingerprint: quote.quoteFingerprint,
  note: "Local note",
  idempotencyKey: randomUUID()
});
test("unconfigured store is empty and expenses, demo sales and payment simulations cannot cross workspaces", async t => {
  const api = await app(t);
  const demo = await api.get("/api/state", "demo");
  const store = await api.get("/api/state");
  assert.equal(store.mode, "store");
  assert.equal(store.connection.configured, false);
  assert.equal(store.catalogue.stale, true);
  assert.equal(store.products.length, 0);
  assert.equal(store.transactions.length, 0);
  assert.equal(fixtureCalls(api), 0);
  assert.equal((await api.post("/api/expenses", {
    merchant: "Store expense",
    amountCents: 1500,
    category: "Other",
    method: "cash",
    date: store.businessDate,
    idempotencyKey: randomUUID()
  })).status, 201);
  assert.equal((await api.get("/api/state", "demo")).transactions.length, demo.transactions.length);
  assert.equal((await api.post("/api/sales", {
    items: [{
      productId: "notebook",
      quantity: 1
    }],
    method: "cash",
    cashReceivedCents: 2000,
    idempotencyKey: randomUUID()
  }, "demo")).status, 201);
  assert.equal((await api.post("/api/payments/11111111-1111-4111-8111-111111111111/simulate", {
    outcome: "succeeded",
    idempotencyKey: randomUUID()
  })).status, 409);
  assert.equal((await api.post("/api/sync")).status, 409);
  assert.equal(fixtureCalls(api), 0);
  assert.equal((await api.get("/api/state")).transactions.length, 1);
  assert.equal((await api.post("/api/woocommerce/settings", {
    ...credentials,
    storeUrl: "https://another-store.ca"
  })).status, 200);
});
test("offline Business records survive restart without binding a merchant before the first connection", async t => {
  const api = await app(t, bridge(), { integrationsEnabled: false });
  const initial = await api.get("/api/state");
  const demo = await api.get("/api/state", "demo");
  const opening = await api.post("/api/cash/open", { openingCents: 10000, note: "Local float", idempotencyKey: randomUUID() });
  assert.equal(opening.status, 201);
  const expense = await api.post("/api/expenses", { merchant: "Local supplies", amountCents: 1500, category: "Other", method: "cash", date: initial.businessDate, idempotencyKey: randomUUID() });
  assert.equal(expense.status, 201);
  const id = expense.body.transaction.id;
  const receipt = await api.post(`/api/expenses/${id}/receipts`, { name: "local.pdf", mime: "application/pdf", base64: Buffer.from("%PDF-1.4 synthetic local receipt").toString("base64") });
  assert.equal(receipt.status, 201);
  const correction = await api.post(`/api/expenses/${id}/reverse`, { reason: "Duplicate local receipt", idempotencyKey: randomUUID() });
  assert.equal(correction.status, 201);
  const closed = await api.post("/api/cash/close", { sessionId: opening.body.session.id, countedCents: 10000, note: "Local close", idempotencyKey: randomUUID() });
  assert.equal(closed.status, 200);
  const items = [{ productId: "101", quantity: 1, bucket: "real" }];
  assert.equal((await api.post("/api/quote", { items })).status, 409);
  for (const method of ["cash", "card"]) {
    assert.equal((await api.post("/api/sales", { ...sale({ quoteFingerprint: "a".repeat(64) }), method, ...(method === "card" ? { cashReceivedCents: undefined } : {}) })).status, 409);
  }
  assert.equal(fixtureCalls(api), 0);
  await api.restart();
  const restarted = await api.get("/api/state");
  assert.equal(restarted.connection.integrationsEnabled, false);
  assert.equal(restarted.transactions.find(entry => entry.id === id).reversedBy, correction.body.transaction.id);
  assert.equal((await api.get(`/api/expenses/${id}/receipts`)).receipts[0].id, receipt.body.receipt.id);
  assert.equal((await api.get("/api/cash")).recent[0].id, opening.body.session.id);
  assert.equal((await api.get("/api/state", "demo")).transactions.length, demo.transactions.length);
  const db = await api.openStoreDatabase();
  try { assert.equal(await db.prepare("SELECT value FROM store_metadata WHERE key='store_url'").get(), undefined); }
  finally { await db.close(); }
  assert.equal(fixtureCalls(api), 0);
  await api.restart({ integrationsEnabled: true });
  const configured = await api.post("/api/woocommerce/settings", { ...credentials, storeUrl: "https://first-local-merchant.ca" });
  assert.equal(configured.status, 200, JSON.stringify(configured.body));
  assert.equal(configured.body.connected, false);
  assert.equal(fixtureCalls(api), 0);
  assert.equal((await api.post("/api/woocommerce/refresh")).status, 200);
  assert.equal((await api.get("/api/state")).transactions.length, restarted.transactions.length);
});
test("legacy local-only placeholder binding permits a first merchant connection without changing its records", async t => {
  const api = await app(t);
  const state = await api.get("/api/state");
  const expense = await api.post("/api/expenses", { merchant: "Legacy local supplies", amountCents: 1200, category: "Other", method: "cash", date: state.businessDate, idempotencyKey: randomUUID() });
  const db = await api.openStoreDatabase();
  try {
    await db.prepare("INSERT INTO store_metadata(key,value) VALUES('store_url',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(state.connection.storeUrl);
  } finally { await db.close(); }
  await api.restart();
  const configured = await api.post("/api/woocommerce/settings", { ...credentials, storeUrl: "https://first-legacy-merchant.ca" });
  assert.equal(configured.status, 200, JSON.stringify(configured.body));
  assert.deepEqual((await api.get("/api/state")).transactions, [expense.body.transaction]);
  assert.equal(fixtureCalls(api), 0);
});
for (const evidence of ["receiving", "financial source", "financial event"]) {
  test(`legacy binding with ${evidence} evidence cannot be reassigned`, async t => {
    const api = await app(t);
    const state = await api.get("/api/state");
    const expense = await api.post("/api/expenses", { merchant: "Historic supplies", amountCents: 1200, category: "Other", method: "cash", date: state.businessDate, idempotencyKey: randomUUID() });
    const db = await api.openStoreDatabase();
    try {
      await db.prepare("INSERT INTO store_metadata(key,value) VALUES('store_url',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(state.connection.storeUrl);
      if (evidence === "receiving") await db.prepare("INSERT INTO expense_receiving_links VALUES(?,?)").run("123", expense.body.transaction.id);
      if (evidence === "financial source") await db.prepare("UPDATE financial_sync SET store_url=?,start_at=? WHERE id=1").run(state.connection.storeUrl, "2026-01-01T00:00:00Z");
      if (evidence === "financial event") await db.prepare("INSERT INTO external_financial_events VALUES(?,?,?,?,?,?)").run("wc:123:paid", 1, "synthetic-hash", JSON.stringify({ channel: "website", orderId: "123" }), null, "posted");
      const before = await db.prepare("SELECT * FROM " + (evidence === "receiving" ? "expense_receiving_links" : evidence === "financial source" ? "financial_sync" : "external_financial_events")).all();
      const changed = await api.post("/api/woocommerce/settings", { ...credentials, storeUrl: "https://different-merchant.ca" });
      assert.equal(changed.status, 409);
      assert.deepEqual(await db.prepare("SELECT * FROM " + (evidence === "receiving" ? "expense_receiving_links" : evidence === "financial source" ? "financial_sync" : "external_financial_events")).all(), before);
      assert.equal((await db.prepare("SELECT value FROM store_metadata WHERE key='store_url'").get()).value, state.connection.storeUrl);
    } finally { await db.close(); }
    assert.equal(fixtureCalls(api), 0);
  });
}
function fixtureCalls(api) {
  return api.fixture.calls.length;
}
test("catalogue refresh is complete before commit; failed pagination preserves the old snapshot and blocks new quotes", async t => {
  const api = await app(t);
  await api.connect();
  let state = await api.get("/api/state");
  assert.equal(state.products.length, 2);
  assert.equal(state.catalogue.stale, false);
  assert.equal(state.connection.capabilities.createSales, true);
  api.fixture.products = Array.from({
    length: 101
  }, (_, index) => product(index + 101));
  api.fixture.failPage = 2;
  assert.equal((await api.post("/api/woocommerce/refresh")).status, 502);
  state = await api.get("/api/state");
  assert.equal(state.products.length, 2);
  assert.equal(state.catalogue.stale, true);
  assert.equal((await api.post("/api/quote", {
    items: [{
      productId: "101",
      quantity: 1,
      bucket: "real"
    }]
  })).status, 409);
  api.fixture.failPage = 0;
  api.fixture.products[100] = {
    ...api.fixture.products[100],
    stockOwnerId: "0",
    supported: false,
    disabledReason: "Inventory is not initialized."
  };
  assert.equal((await api.post("/api/woocommerce/refresh")).status, 200);
  state = await api.get("/api/state");
  assert.equal(state.products.length, 101);
  assert.equal(state.products[100].supported, false);
});
test("card payment is verified from Woo and inventory completion is explicit, paid-only and repeat-safe", async t => {
  const api = await app(t);
  await api.connect();
  const quote = await api.quote();
  const request = {
    ...sale(quote),
    method: "card",
    cashReceivedCents: undefined
  };
  const result = await api.post("/api/sales", request);
  assert.equal(result.status, 201);
  const transaction = result.body.transaction;
  assert.equal(transaction.status, "pending");
  assert.equal(transaction.source, "woocommerce");
  assert.equal(transaction.paymentStatus, "pending");
  assert.equal(transaction.amountCents, 1050);
  assert.equal(transaction.taxCents, 50);
  assert.equal((await api.get("/api/state")).catalogue.stale, true);
  assert.match(transaction.paymentUrl, /opentin.ca\/checkout\/order-pay/);
  assert.equal(api.fixture.completed, 0);
  assert.equal((await api.post("/api/sales/" + transaction.id + "/complete")).status, 409);
  api.fixture.orders.get(transaction.id).paymentStatus = "paid";
  api.fixture.orders.get(transaction.id).paymentVerified = true;
  api.fixture.orders.get(transaction.id).paymentUrl = null;
  const paid = await api.post("/api/payments/" + transaction.id + "/refresh");
  assert.equal(paid.body.transaction.paymentStatus, "paid");
  assert.equal(paid.body.transaction.fulfillmentStatus, "reserved");
  assert.equal(api.fixture.completed, 0);
  assert.equal((await api.post("/api/sales/" + transaction.id + "/complete")).body.transaction.fulfillmentStatus, "completed");
  assert.equal((await api.get("/api/state")).catalogue.stale, true);
  assert.equal((await api.post("/api/sales/" + transaction.id + "/complete")).status, 200);
  assert.equal(api.fixture.completed, 1);
  assert.equal((await api.post("/api/sales", request)).body.transaction.id, transaction.id);
  assert.equal(api.fixture.orders.size, 1);
  const csv = await (await fetch(api.base + "/api/export?workspace=store")).text();
  assert.ok(csv.includes('"WooCommerce order ID"'));
  assert.ok(csv.includes('"' + transaction.wooOrderId + '"'));
  assert.ok(csv.includes('"paid"'));
  assert.ok(csv.includes('"10.50"'));
});
async function postingCount(api, id) {
  const db = await api.openStoreDatabase();
  try {
    return (await db.prepare("SELECT COUNT(*) AS count FROM book_postings WHERE transaction_id=?").get(id)).count;
  } finally {
    await db.close();
  }
}
test("card checkout survives lost create response, reopening and lost handoff response with one order and one receipt", async t => {
  const api = await app(t);
  await api.connect();
  const request = { ...sale(await api.quote()), method: "card", cashReceivedCents: undefined };
  api.fixture.failAfterCreate = true;
  const interrupted = await api.post("/api/sales", request);
  assert.equal(interrupted.status, 502);
  const id = interrupted.body.transaction.id;
  const remote = api.fixture.orders.get(id);
  const orderId = remote.orderId;
  const paymentUrl = remote.paymentUrl;
  assert.equal(remote.paymentStatus, "pending");
  assert.equal(await postingCount(api, id), 0);
  await api.restart();
  const replay = await api.post("/api/sales", request);
  assert.equal(replay.status, 201);
  assert.equal(replay.body.transaction.id, id);
  assert.equal(replay.body.transaction.wooOrderId, orderId);
  assert.equal(replay.body.transaction.paymentUrl, paymentUrl);
  assert.equal(replay.body.transaction.requiresReconciliation, false);
  const callsBeforeReopen = api.fixture.calls.length;
  for (let read = 0; read < 2; read++) {
    const state = await api.get("/api/state");
    assert.equal(state.transactions.filter(item => item.id === id).length, 1);
    assert.equal(state.transactions.find(item => item.id === id).paymentUrl, paymentUrl);
  }
  assert.equal(api.fixture.calls.length, callsBeforeReopen, "reopening the saved transaction performs no remote write");
  assert.equal((await api.post("/api/woocommerce/test")).status, 200);
  const pending = await api.post(`/api/payments/${id}/refresh`);
  assert.equal(pending.status, 200);
  assert.equal(pending.body.transaction.paymentStatus, "pending");
  assert.equal(pending.body.transaction.paymentUrl, paymentUrl);
  assert.equal((await api.post(`/api/sales/${id}/complete`)).status, 409);
  assert.equal(api.fixture.completed, 0);
  Object.assign(remote, { paymentStatus: "paid", paymentVerified: true, paymentUrl: null, reference: "pi_synthetic_verified" });
  for (let read = 0; read < 2; read++) {
    const paid = await api.post(`/api/payments/${id}/refresh`);
    assert.equal(paid.body.transaction.paymentVerified, true);
    assert.equal(paid.body.transaction.paymentUrl, null);
    assert.equal(paid.body.transaction.fulfillmentStatus, "reserved");
  }
  assert.equal(await postingCount(api, id), 1);
  assert.equal(api.fixture.completed, 0, "server payment observation never hands over stock");
  api.fixture.failAfterComplete = true;
  const uncertain = await api.post(`/api/sales/${id}/complete`);
  assert.equal(uncertain.status, 502, JSON.stringify(uncertain.body));
  assert.equal(uncertain.body.requiresReconciliation, true);
  assert.equal(api.fixture.completed, 1);
  await api.restart();
  assert.equal((await api.post("/api/woocommerce/test")).status, 200);
  const recovered = await api.post(`/api/sales/${id}/complete`);
  assert.equal(recovered.status, 200);
  assert.equal(recovered.body.transaction.fulfillmentStatus, "completed");
  assert.equal(recovered.body.transaction.requiresReconciliation, false);
  assert.equal((await api.post("/api/sales", request)).body.transaction.id, id);
  assert.equal((await api.post(`/api/sales/${id}/complete`)).status, 200);
  assert.equal(await postingCount(api, id), 1);
  assert.equal(api.fixture.orders.size, 1);
  assert.equal(api.fixture.completed, 1);
  assert.equal(api.fixture.calls.filter(call => call.path.endsWith("/complete")).length, 1);
  const creates = api.fixture.calls.filter(call => call.path.endsWith("/sales"));
  assert.equal(creates.length, 2);
  assert.deepEqual(creates[0].body, creates[1].body);
});
test("unverified paid response and terminal card states never authorize a stock handoff", async t => {
  for (const paymentStatus of ["paid", "cancelled", "needs_attention", "failed"]) {
    await t.test(paymentStatus, async t => {
      const api = await app(t);
      await api.connect();
      const request = { ...sale(await api.quote()), method: "card", cashReceivedCents: undefined };
      const created = await api.post("/api/sales", request);
      const id = created.body.transaction.id;
      Object.assign(api.fixture.orders.get(id), { paymentStatus, paymentVerified: false, paymentUrl: null, fulfillmentStatus: "needs_attention" });
      const refreshed = await api.post(`/api/payments/${id}/refresh`);
      assert.equal(refreshed.status, ["paid", "failed"].includes(paymentStatus) ? 502 : 200);
      const completed = await api.post(`/api/sales/${id}/complete`);
      assert.equal(completed.status, ["paid", "failed"].includes(paymentStatus) ? 502 : 409);
      assert.equal(api.fixture.completed, 0);
      assert.equal(api.fixture.orders.size, 1);
      assert.equal(api.fixture.calls.filter(call => call.path.endsWith("/complete")).length, 0);
      assert.equal(await postingCount(api, id), 0);
    });
  }
});
test("a mismatched order-pay link is quarantined before the checkout URL reaches the application", async t => {
  const fixture = bridge();
  const normal = fixture.transport;
  fixture.transport = async (settings, request) => {
    const result = await normal(settings, request);
    return request.path.endsWith("/sales") ? { ...result, paymentUrl: "https://opentin.ca/checkout/order-pay/99999/?key=synthetic" } : result;
  };
  const api = await app(t, fixture);
  await api.connect();
  const result = await api.post("/api/sales", { ...sale(await api.quote()), method: "card", cashReceivedCents: undefined });
  assert.equal(result.status, 502);
  assert.equal(result.body.requiresReconciliation, true);
  assert.equal(result.body.transaction.paymentUrl, null);
  assert.equal(result.body.transaction.paymentVerified, false);
  assert.equal(api.fixture.completed, 0);
  assert.equal(api.fixture.orders.size, 1, "an invalid response does not recreate the claimed order");
});
test("disabled integrations cannot refresh, create or complete even a previously configured checkout", async t => {
  const api = await app(t);
  await api.connect();
  const request = { ...sale(await api.quote()), method: "card", cashReceivedCents: undefined };
  const created = await api.post("/api/sales", request);
  const id = created.body.transaction.id;
  const calls = api.fixture.calls.length;
  await api.restart({ integrationsEnabled: false });
  const state = await api.get("/api/state");
  assert.equal(state.connection.integrationsEnabled, false);
  assert.equal(state.connection.connected, false);
  assert.equal(state.transactions.find(entry => entry.id === id).wooOrderId, created.body.transaction.wooOrderId);
  assert.equal(state.transactions.find(entry => entry.id === id).paymentVerified, false);
  for (const [path, body] of [
    ["/api/woocommerce/settings", credentials],
    ["/api/woocommerce/test", {}],
    ["/api/woocommerce/refresh", {}],
    ["/api/quote", { items: request.items }],
    ["/api/sales", { ...request, idempotencyKey: randomUUID() }],
    [`/api/payments/${id}/refresh`, {}],
    [`/api/sales/${id}/complete`, {}],
    [`/api/payments/${id}/simulate`, { outcome: "succeeded", idempotencyKey: randomUUID() }]
  ]) assert.equal((await api.post(path, body)).status, 409, path);
  assert.equal(api.fixture.calls.length, calls);
  assert.equal(api.fixture.orders.size, 1);
  assert.equal(api.fixture.completed, 0);
  assert.equal(await postingCount(api, id), 0);
  await api.restart({ integrationsEnabled: true });
  assert.equal((await api.post("/api/woocommerce/settings", { ...credentials, storeUrl: "https://different-merchant.ca" })).status, 409);
  assert.equal((await api.get("/api/state")).transactions.find(entry => entry.id === id).wooOrderId, created.body.transaction.wooOrderId);
});
test("open checkouts paginate pending, paid awaiting handoff and uncertain sales across restart", async t => {
  const api = await app(t);
  await api.connect();
  const ids = [];
  for (let index = 0; index < 25; index++) {
    if (index) assert.equal((await api.post("/api/woocommerce/refresh")).status, 200);
    const created = await api.post("/api/sales", { ...sale(await api.quote()), method: "card", cashReceivedCents: undefined });
    assert.equal(created.status, 201);
    ids.push(created.body.transaction.id);
  }
  const changes = [
    { paymentStatus: "paid", paymentVerified: true, paymentUrl: null },
    { paymentStatus: "needs_attention", paymentUrl: null, fulfillmentStatus: "needs_attention" },
    { paymentStatus: "cancelled", paymentUrl: null, fulfillmentStatus: "unallocated" },
    { paymentStatus: "refunded", paymentVerified: true, paymentUrl: null, fulfillmentStatus: "completed", refundedCents: 1050, refunds: [{ id: "9999", amountCents: 1050, date: "2026-10-23T12:00:00Z", reason: "Synthetic refund" }] },
    { paymentStatus: "paid", paymentVerified: true, paymentUrl: null, fulfillmentStatus: "completed" }
  ];
  for (const [index, change] of changes.entries()) {
    Object.assign(api.fixture.orders.get(ids[index]), change);
    assert.equal((await api.post(`/api/payments/${ids[index]}/refresh`)).status, 200);
  }
  assert.equal((await api.post("/api/woocommerce/refresh")).status, 200);
  const rejectedRequest = { ...sale(await api.quote()), method: "card", cashReceivedCents: undefined };
  api.fixture.rejectCreate = "quote_expired";
  const rejected = await api.post("/api/sales", rejectedRequest);
  assert.equal(rejected.status, 409);
  api.fixture.rejectCreate = "";
  const expected = new Set(ids.filter((_, index) => ![2, 3, 4].includes(index)));
  assert.equal((await api.post("/api/woocommerce/refresh")).status, 200);
  const uncertainRequest = { ...sale(await api.quote()), method: "card", cashReceivedCents: undefined };
  api.fixture.failAfterCreate = true;
  const uncertain = await api.post("/api/sales", uncertainRequest);
  assert.equal(uncertain.status, 502);
  const uncertainId = uncertain.body.transaction.id;
  expected.add(uncertainId);
  const calls = api.fixture.calls.length;
  const pages = async () => {
    const transactions = [];
    for (const page of [1, 2, 3]) {
      const response = await fetch(`${api.base}/api/sales/open?workspace=store&page=${page}`);
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(result.total, 23);
      assert.equal(result.page, page);
      assert.equal(result.pageSize, 20);
      assert.equal(result.transactions.length, page === 1 ? 20 : page === 2 ? 3 : 0);
      transactions.push(...result.transactions);
    }
    assert.deepEqual(new Set(transactions.map(transaction => transaction.id)), expected);
    assert.equal(transactions.length, expected.size, "pagination has no duplicate records");
    assert.equal(transactions.find(transaction => transaction.id === ids[0]).paymentVerified, true);
    assert.equal(transactions.find(transaction => transaction.id === ids[0]).fulfillmentStatus, "reserved");
    assert.equal(transactions.find(transaction => transaction.id === ids[1]).requiresReconciliation, true);
    assert.equal(transactions.find(transaction => transaction.id === ids[5]).paymentUrl, api.fixture.orders.get(ids[5]).paymentUrl);
    assert.equal(transactions.find(transaction => transaction.id === uncertainId).requiresReconciliation, true);
    assert.equal(transactions.find(transaction => transaction.id === uncertainId).wooOrderId, null);
    assert.equal(transactions.find(transaction => transaction.id === uncertainId).paymentUrl, null);
    return transactions.map(transaction => transaction.id);
  };
  const before = await pages();
  await api.restart();
  assert.deepEqual(await pages(), before);
  assert.equal(api.fixture.calls.length, calls, "opening the operational queue does not contact WooCommerce");
  for (const query of ["page=0", "page=-1", "page=1.5", "page=100001", "page=1&page=2", "page=1&unexpected=1"]) {
    assert.equal((await fetch(`${api.base}/api/sales/open?workspace=store&${query}`)).status, 400, query);
  }
  assert.equal((await fetch(`${api.base}/api/sales/open?workspace=demo&page=1`)).status, 409);
});
test("an interrupted create persists its intent and retries the same order after restart and quote expiry", async t => {
  const api = await app(t);
  await api.connect();
  const quote = await api.quote();
  const request = sale(quote);
  api.fixture.failAfterCreate = true;
  const first = await api.post("/api/sales", request);
  assert.equal(first.status, 502);
  assert.equal(first.body.requiresReconciliation, true);
  const id = first.body.transaction.id;
  assert.equal((await api.get("/api/state")).transactions[0].id, id);
  assert.equal(api.fixture.orders.size, 1);
  const sql = await api.openStoreDatabase();
  try {
    await sql.prepare("DELETE FROM store_quotes").run();
  } finally {
    await sql.close();
  }
  await api.restart();
  const replay = await api.post("/api/sales", request);
  assert.equal(replay.status, 201);
  assert.equal(replay.body.transaction.id, id);
  assert.equal(replay.body.transaction.paymentStatus, "paid");
  assert.equal(replay.body.transaction.requiresReconciliation, false);
  assert.equal(api.fixture.orders.size, 1);
  const sent = api.fixture.calls.filter(call => call.path.endsWith("/sales")).map(call => call.body);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0], sent[1]);
  const conflict = await api.post("/api/sales", {
    ...request,
    cashReceivedCents: 3000
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.requiresReconciliation, true);
});
test("background refresh is read-only; explicit missing-sale reconciliation replays the saved UUID", async t => {
  const api = await app(t);
  await api.connect();
  const request = sale(await api.quote());
  api.fixture.failBeforeCreate = true;
  const first = await api.post("/api/sales", request);
  const id = first.body.transaction.id;
  assert.equal(first.body.requiresReconciliation, true);
  assert.equal(api.fixture.orders.size, 0);
  assert.equal((await api.post("/api/woocommerce/refresh")).status, 200);
  assert.equal(api.fixture.calls.filter(call => call.path.endsWith("/sales")).length, 1);
  assert.equal(api.fixture.orders.size, 0);
  const reconciled = await api.post("/api/payments/" + id + "/refresh");
  assert.equal(reconciled.status, 200);
  assert.equal(reconciled.body.transaction.id, id);
  assert.equal(api.fixture.orders.size, 1);
  assert.equal(api.fixture.completed, 0);
});
test("origin binding protects existing books and key rotation invalidates connected catalogue state", async t => {
  const api = await app(t);
  await api.connect();
  const created = await api.post("/api/sales", sale(await api.quote()));
  const original = (await api.get("/api/state")).transactions.find(entry => entry.id === created.body.transaction.id);
  const changed = await api.post("/api/woocommerce/settings", {
    ...credentials,
    storeUrl: "https://other-shop.ca"
  });
  assert.equal(changed.status, 409);
  assert.equal((await api.get("/api/woocommerce/settings")).storeUrl, credentials.storeUrl);
  const rotated = await api.post("/api/woocommerce/settings", {
    ...credentials,
    consumerKey: "ck_" + "c".repeat(40)
  });
  assert.equal(rotated.status, 200);
  assert.equal(rotated.body.connected, false);
  assert.equal(rotated.body.catalogue.stale, true);
  assert.equal((await api.post("/api/woocommerce/test")).status, 200);
  assert.equal((await api.get("/api/state")).catalogue.stale, true);
  assert.equal((await api.post("/api/woocommerce/refresh")).status, 200);
  assert.equal((await api.get("/api/state")).catalogue.stale, false);
  assert.deepEqual((await api.get("/api/state")).transactions.find(entry => entry.id === original.id), original);
});
test("confirmed pre-claim quote rejection allows requote without claiming a payment occurred", async t => {
  const api = await app(t);
  await api.connect();
  const request = sale(await api.quote());
  api.fixture.rejectCreate = "quote_expired";
  const result = await api.post("/api/sales", request);
  assert.equal(result.status, 409);
  assert.equal(result.body.requiresReconciliation, false);
  assert.equal(result.body.transaction.status, "cancelled");
  assert.equal(result.body.transaction.wooOrderId, null);
  assert.equal(api.fixture.orders.size, 0);
});
test("an in-flight catalogue snapshot cannot become fresh after a stock-changing sale", async t => {
  const fixture = bridge();
  const normal = fixture.transport;
  let hold = false;
  let reached;
  let release;
  const snapshotReached = new Promise(resolve => {
    reached = resolve;
  });
  const released = new Promise(resolve => {
    release = resolve;
  });
  fixture.transport = async (settings, request) => {
    const result = structuredClone(await normal(settings, request));
    if (hold && request.path.includes("/catalogue")) {
      hold = false;
      reached();
      await released;
    }
    return result;
  };
  const api = await app(t, fixture);
  await api.connect();
  const request = sale(await api.quote());
  hold = true;
  const refresh = api.post("/api/woocommerce/refresh");
  await snapshotReached;
  assert.equal((await api.post("/api/sales", request)).status, 201);
  fixture.products[0].stock = 19;
  fixture.products[0].realAvailable = 11;
  release();
  assert.equal((await refresh).status, 200);
  assert.equal((await api.get("/api/state")).catalogue.stale, true);
  assert.equal((await api.post("/api/woocommerce/refresh")).status, 200);
  const fresh = await api.get("/api/state");
  assert.equal(fresh.catalogue.stale, false);
  assert.equal(fresh.products.find(item => item.id === "101").stock, 19);
});
test("more than100 terminal sales cannot starve a newer unresolved payment during refresh", async t => {
  const api = await app(t);
  await api.connect();
  const request = {
    ...sale(await api.quote()),
    method: "card",
    cashReceivedCents: undefined
  };
  const created = await api.post("/api/sales", request);
  const id = created.body.transaction.id;
  const db = await api.openStoreDatabase();
  try {
    await db.transaction(async () => {
      const original = await db.prepare("SELECT * FROM store_sales WHERE id=?").get(id);
      const columns = Object.keys(original).filter(key => key !== "rowid");
      const insert = db.prepare("INSERT INTO store_sales(" + columns.join(",") + ") VALUES(" + columns.map(() => "?").join(",") + ")");
      for (let index = 0; index < 101; index++) {
        const terminalId = randomUUID();
        const terminal = {
          ...original,
          id: terminalId,
          client_key: randomUUID(),
          created_at: "2000-01-01T00:00:00.000Z",
          updated_at: "2000-01-01T00:00:00.000Z",
          requires_reconciliation: 0,
          request_json: JSON.stringify({
            ...JSON.parse(original.request_json),
            saleId: terminalId
          }),
          result_json: JSON.stringify({
            ...JSON.parse(original.result_json),
            saleId: terminalId,
            paymentStatus: "paid",
            paymentVerified: true,
            paymentUrl: null,
            fulfillmentStatus: "completed"
          })
        };
        await insert.run(...columns.map(key => terminal[key]));
      }
    });
  } finally {
    await db.close();
  }
  api.fixture.orders.get(id).paymentStatus = "paid";
  api.fixture.orders.get(id).paymentVerified = true;
  api.fixture.orders.get(id).paymentUrl = null;
  const before = api.fixture.calls.length;
  assert.equal((await api.post("/api/woocommerce/refresh")).status, 200);
  const reads = api.fixture.calls.slice(before).filter(call => /\/sales\//.test(call.path));
  assert.ok(reads.some(call => call.path === "/wp-json/wc/v3/minute-book/sales/" + id));
  assert.equal(reads.length, 11); // One unresolved order plus a bounded historical reconciliation batch.
  assert.equal((await api.get("/api/state")).transactions.find(item => item.id === id).paymentStatus, "paid");
});
test("changed immutable line prices block physical completion even if the aggregate total is unchanged", async t => {
  const api = await app(t);
  await api.connect();
  const result = await api.post("/api/sales", sale(await api.quote()));
  const id = result.body.transaction.id;
  api.fixture.orders.get(id).items[0].unitPriceCents = 999;
  const complete = await api.post("/api/sales/" + id + "/complete");
  assert.equal(complete.status, 502);
  assert.equal(complete.body.requiresReconciliation, true);
  assert.equal(api.fixture.completed, 0);
});
async function sharedStores(t) {
  const directory = await mkdtemp(join(tmpdir(), "minute-book-shared-store-"));
  const databaseUrl = process.env.MINUTE_BOOK_TEST_DATABASE_URL;
  const suffix = randomUUID().replaceAll("-", "");
  const namespace = "minute_book_woo_store_" + suffix;
  const settingsNamespace = "minute_book_woo_auth_" + suffix;
  const dbOptions = {
    dbPath: join(directory, "settings.sqlite"),
    databaseUrl,
    namespace: settingsNamespace
  };
  const settingsDatabase = await openDatabase(dbOptions);
  const otherSettingsDatabase = await openDatabase(dbOptions);
  const settingsKey = randomBytes(32).toString("base64");
  const fixture = bridge();
  const base = fixture.transport;
  let intercept = async (settings, request) => base(settings, request);
  const wooA = await createWooCommerce({
    settingsDatabase,
    settingsKey,
    transport: (...args) => intercept(...args)
  });
  const wooB = await createWooCommerce({
    settingsDatabase: otherSettingsDatabase,
    settingsKey,
    transport: base
  });
  const options = {
    dbPath: join(directory, "store.sqlite"),
    databaseUrl,
    namespace
  };
  const a = await createStoreLedger({
    ...options,
    woo: wooA
  });
  const b = await createStoreLedger({
    ...options,
    woo: wooB
  });
  t.after(async () => {
    await b.close();
    if (a.database.dialect === "postgres") await a.database.exec(`DROP SCHEMA "${namespace}" CASCADE`);
    await a.close();
    await otherSettingsDatabase.close();
    if (settingsDatabase.dialect === "postgres") await settingsDatabase.exec(`DROP SCHEMA "${settingsNamespace}" CASCADE`);
    await settingsDatabase.close();
    await rm(directory, {
      recursive: true,
      force: true
    });
  });
  await a.saveSettings(credentials);
  await a.refresh();
  return {
    a,
    b,
    fixture,
    base,
    intercept: fn => {
      intercept = fn;
    }
  };
}
function deferred() {
  let resolve;
  const promise = new Promise(done => {
    resolve = done;
  });
  return {
    promise,
    resolve
  };
}
test("shared store instances commit intent before remote work and serialize the same sale", async t => {
  const {
    a,
    b,
    fixture,
    base,
    intercept
  } = await sharedStores(t);
  const quote = await a.quote({
    items: [{
      productId: "101",
      quantity: 1,
      bucket: "real"
    }]
  });
  const request = sale(quote),
    started = deferred(),
    release = deferred();
  let id;
  intercept(async (settings, input) => {
    if (input.path.endsWith("/sales")) {
      id = input.body.saleId;
      // A second connection sees both intent and its ledger projection before Woo is called.
      assert.ok(await b.database.prepare("SELECT id FROM store_sales WHERE id=?").get(id));
      assert.equal((await b.transaction(id)).status, "pending");
      const result = await base(settings, input);
      started.resolve();
      await release.promise;
      return result;
    }
    return base(settings, input);
  });
  const first = a.sale(request);
  await started.promise;
  await assert.rejects(b.sale(request), error => error.code === "sale_busy" && error.transaction.id === id);
  release.resolve();
  const recorded = await first;
  assert.equal(recorded.transaction.status, "completed");
  assert.equal((await b.sale(request)).transaction.id, id);
  assert.equal(fixture.orders.size, 1);
  assert.equal((await b.database.prepare("SELECT COUNT(*) AS count FROM book_postings WHERE transaction_id=?").get(id)).count, 1);
});
test("shared store lease takeover fences a late remote response from rewriting verified money", async t => {
  const {
    a,
    b,
    base,
    intercept
  } = await sharedStores(t);
  const request = sale(await a.quote({
    items: [{
      productId: "101",
      quantity: 1,
      bucket: "real"
    }]
  }));
  const started = deferred(),
    release = deferred();
  let id;
  intercept(async (settings, input) => {
    const result = await base(settings, input);
    if (input.path.endsWith("/sales")) {
      id = input.body.saleId;
      started.resolve();
      await release.promise;
      return {
        ...result,
        paymentStatus: "pending",
        paymentVerified: false
      };
    }
    return result;
  });
  const original = a.sale(request);
  const rejected = assert.rejects(original, error => error.code === "sale_busy");
  await started.promise;
  await b.database.transaction(() => b.database.prepare("UPDATE store_operations SET expires_at=0 WHERE sale_id=?").run(id));
  assert.equal((await b.refreshSale(id)).transaction.paymentVerified, true);
  release.resolve();
  await rejected;
  const saved = await b.transaction(id);
  assert.equal(saved.paymentVerified, true);
  assert.equal(saved.status, "completed");
  assert.equal((await b.database.prepare("SELECT COUNT(*) AS count FROM book_postings WHERE transaction_id=?").get(id)).count, 1);
});
test("shared catalogue refresh fences older snapshots and concurrent stock changes", async t => {
  const {
    a,
    b,
    fixture,
    base,
    intercept
  } = await sharedStores(t);
  let started = deferred(),
    release = deferred();
  intercept(async (settings, input) => {
    const result = await base(settings, input);
    if (input.path.includes("/catalogue?")) {
      started.resolve();
      await release.promise;
    }
    return structuredClone(result);
  });
  const older = a.refresh();
  await started.promise;
  fixture.products[0] = {
    ...fixture.products[0],
    stock: 17,
    realAvailable: 9
  };
  await b.refresh();
  release.resolve();
  await older;
  assert.equal((await a.state()).products[0].stock, 17);
  assert.equal((await a.state()).catalogue.stale, false);
  const request = sale(await b.quote({
    items: [{
      productId: "101",
      quantity: 1,
      bucket: "real"
    }]
  }));
  started = deferred();
  release = deferred();
  const overlap = a.refresh();
  await started.promise;
  await b.sale(request);
  release.resolve();
  await overlap;
  assert.equal((await a.state()).catalogue.stale, true);
  assert.match((await a.state()).catalogue.message, /Stock changed during refresh/);
});
