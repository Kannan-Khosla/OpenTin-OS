import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { createApp } from "../server/index.mjs";
import { openDatabase } from "../server/database.mjs";
import { fixtureDatabase } from "./fixture-database.mjs";
async function fixture(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), "opentin-secured-"));
  const database = fixtureDatabase();
  const fixtureToken = "Protected fixture setup token for PostgreSQL testing";
  const app = await createApp({
    dbPath: join(directory, "minute-book.sqlite"),
    storeDbPath: join(directory, "store.sqlite"),
    authDbPath: join(directory, "accounts.sqlite"),
    settingsPath: join(directory, "woocommerce.json"),
    seed: false,
    integrationsEnabled: false,
    accountingConnectionsEnabled: false,
    identityEnv: {},
    ...database.options,
    ...(database.options.databaseUrl ? {
      setupToken: fixtureToken
    } : {}),
    ...options
  });
  t.after(async () => {
    await app.close();
    await database.cleanup();
    rmSync(directory, {
      recursive: true,
      force: true
    });
  });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  async function request(path, {
    body,
    cookie,
    headers = {}
  } = {}) {
    if (path === "/api/auth/setup" && database.options.databaseUrl && !options.setupToken) body = {
      ...body,
      setupToken: fixtureToken
    };
    const response = await fetch(base + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(cookie ? {
          Cookie: cookie
        } : {}),
        ...(body === undefined ? {} : {
          "Content-Type": "application/json",
          "X-Minute-Book": "1"
        }),
        ...headers
      },
      ...(body === undefined ? {} : {
        body: JSON.stringify(body)
      })
    });
    const type = response.headers.get("content-type") || "";
    return {
      status: response.status,
      body: type.includes("application/json") ? await response.json() : await response.text(),
      cookie: response.headers.get("set-cookie")?.split(";")[0],
      headers: response.headers
    };
  }
  return {
    request,
    directory,
    databaseOptions: database.options
  };
}
const ownerDetails = {
  username: "owner",
  displayName: "OpenTin owner",
  password: "Owner fixture private phrase 2030"
};
test("cashier state omits saved financial reconciliation diagnostics", async t => {
  const { request, directory, databaseOptions } = await fixture(t);
  const owner = await request("/api/auth/setup", { body: ownerDetails });
  assert.equal(owner.status, 200);
  const added = await request("/api/team", { cookie: owner.cookie, body: {
    username: "cashier", displayName: "Invented cashier", password: ownerDetails.password, role: "cashier"
  } });
  assert.equal(added.status, 201);
  const cashier = await request("/api/auth/login", { body: { username: "cashier", password: ownerDetails.password } });
  assert.equal(cashier.status, 200);
  const marker = "Synthetic private acquisition diagnostic 9182.73";
  const db = await openDatabase({ dbPath: join(directory, "store.sqlite"), ...databaseOptions, namespace: `${databaseOptions.namespacePrefix}_store` });
  try { await db.prepare("UPDATE financial_sync SET last_error=? WHERE id=1").run(marker); }
  finally { await db.close(); }
  const ownerState = await request("/api/state?workspace=store", { cookie: owner.cookie });
  assert.equal(ownerState.status, 200);
  assert.equal(ownerState.body.connection.financial.lastError, marker);
  const state = await request("/api/state?workspace=store", { cookie: cashier.cookie });
  assert.equal(state.status, 200);
  assert.deepEqual(state.body.transactions, []);
  assert.equal(JSON.stringify(state.body).includes(marker), false,
    "A sales-only cashier must not receive saved financial reconciliation diagnostics.");
});
test("cashier receives public persisted catalogue fields while finance roles retain ordinary populated state", async t => {
  const { request, directory, databaseOptions } = await fixture(t, { seed: true });
  const owner = await request("/api/auth/setup", { body: ownerDetails });
  assert.equal(owner.status, 200);
  const cookies = { owner: owner.cookie };
  for (const role of ["staff", "bookkeeper", "cashier", "warehouse"]) {
    assert.equal((await request("/api/team", { cookie: owner.cookie, body: {
      username: role, displayName: role, password: ownerDetails.password, role
    } })).status, 201);
    const login = await request("/api/auth/login", { body: { username: role, password: ownerDetails.password } });
    assert.equal(login.status, 200);
    cookies[role] = login.cookie;
  }
  const marker = "Synthetic saved private catalogue diagnostic 918273";
  const publicProduct = { id: "101", name: "Invented free counter sample", sku: "FREE-0", priceCents: 0,
    stock: 3, category: "Samples", supported: true, available: false, disabledReason: "Inventory setup needed",
    bucketInitialized: false, selectionMode: "location", locations: [{ id: "9", name: "Counter", warehouse: "", available: 3 }] };
  // Persisted future-key controls guard compatibility; only the saved error is a current producer diagnostic.
  const storedProduct = { ...publicProduct, futureFinancial: { amountCents: 918273 }, stockOwnerId: "101", type: "simple",
    realAvailable: 3, fakeAvailable: 0, locations: [{ ...publicProduct.locations[0], futureFinancial: { amountCents: 31 } }] };
  const db = await openDatabase({ dbPath: join(directory, "store.sqlite"), ...databaseOptions, namespace: `${databaseOptions.namespacePrefix}_store` });
  try {
    await db.prepare("INSERT INTO store_metadata(key,value) VALUES(?,?)").run("catalogue", JSON.stringify({
      products: [storedProduct], total: 1, asOf: null, lastRefreshedAt: null,
      settingsRevision: "invented-old-revision", futureFinancial: { amountCents: 27 }
    }));
    await db.prepare("INSERT INTO store_metadata(key,value) VALUES(?,?)").run("catalogue_error", marker);
    await db.prepare("UPDATE financial_sync SET last_error=? WHERE id=1").run(marker);
  } finally { await db.close(); }
  const expense = await request("/api/expenses?workspace=store", { cookie: owner.cookie, body: {
    merchant: "Invented private purchase", category: "Other", amountCents: 1299, method: "card",
    date: "2026-11-30", idempotencyKey: randomUUID()
  } });
  assert.equal(expense.status, 201);
  const ordinary = await request("/api/state?workspace=store", { cookie: owner.cookie });
  assert.equal(ordinary.status, 200);
  assert.equal(ordinary.body.transactions.length, 1);
  assert.equal(ordinary.body.transactions[0].amountCents, 1299);
  assert.equal(ordinary.body.connection.financial.lastError, marker);
  assert.equal(ordinary.body.catalogue.message, marker);
  assert.deepEqual(ordinary.body.products, [storedProduct]);
  for (const role of ["staff", "bookkeeper"]) {
    const result = await request("/api/state?workspace=store", { cookie: cookies[role] });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, ordinary.body, role + " keeps the ordinary finance representation");
  }
  const sales = await request("/api/state?workspace=store", { cookie: cookies.cashier });
  assert.equal(sales.status, 200);
  assert.equal(sales.headers.get("cache-control"), "no-store");
  assert.deepEqual(sales.body, {
    mode: ordinary.body.mode, currency: ordinary.body.currency, taxLabel: ordinary.body.taxLabel,
    businessDate: ordinary.body.businessDate, categories: ordinary.body.categories, products: [publicProduct],
    transactions: [], payments: [], outbox: [],
    connection: { connected: false, inventory: { ready: false }, wooPayments: { testMode: null } }, catalogue: { stale: true }
  });
  assert.equal(JSON.stringify(sales.body).includes(marker), false);
  const demo = await request("/api/state", { cookie: cookies.cashier });
  const ordinaryDemo = await request("/api/state", { cookie: owner.cookie });
  assert.equal(demo.status, 200);
  assert.equal(demo.body.mode, "demo");
  assert.ok(demo.body.products.length > 0);
  assert.deepEqual(demo.body.products, ordinaryDemo.body.products);
  assert.deepEqual(demo.body.categories, ordinaryDemo.body.categories);
  for (const role of ["staff", "bookkeeper"]) assert.deepEqual(
    (await request("/api/state", { cookie: cookies[role] })).body, ordinaryDemo.body);
  assert.equal(Object.hasOwn(demo.body, "connection"), false);
  assert.equal(Object.hasOwn(demo.body, "catalogue"), false);
  const denied = await request("/api/state?workspace=store", { cookie: cookies.warehouse });
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get("cache-control"), "no-store");
});

test("cashier state preserves actual bridge readiness, test-mode labels and current store sale amounts", async t => {
  let testMode = true;
  let ready = true;
  let quoted;
  const calls = [];
  const product = { id: "101", name: "Invented store item", sku: "STORE-101", priceCents: 1299, stock: 3,
    category: "Samples", stockOwnerId: "101", type: "simple", realAvailable: 3, fakeAvailable: 0,
    supported: true, disabledReason: "", bucketInitialized: true, selectionMode: "location",
    locations: [{ id: "9", name: "Counter", warehouse: "Store", available: 3 }] };
  // Every bridge operation terminates in this in-process fixture; no external transport is used.
  const wooTransport = async (_settings, request) => {
    const path = new URL(request.path, "https://opentin.ca").pathname.replace("/wp-json/wc/v3/minute-book", "");
    calls.push(path);
    if (path === "/status") return {
      version: "0.1.0", currency: "CAD", storeCountry: "CA", taxBasis: "store_base_address",
      wooPayments: { enabled: true, testMode }, inventory: { authority: "opentin-inventory-preview", ready },
      capabilities: { catalogue: true, quote: true, createSales: ready, completeSales: ready }
    };
    if (path === "/catalogue") return { products: [product, { ...product, id: "102", sku: "FREE-0", priceCents: 0 }],
      total: 2, totalPages: 1, page: 1, perPage: 100, currency: "CAD", asOf: new Date().toISOString() };
    if (path === "/quote") {
      assert.deepEqual(request.body.items, [{ productId: "101", quantity: 1, locationId: "9" }]);
      quoted = { currency: "CAD", subtotalCents: 1299, taxCents: 65, totalCents: 1364, roundingAdjustmentCents: 0,
        taxBasis: "store_base_address", quoteFingerprint: "invented_fingerprint_0123456789",
        expiresAt: new Date(Date.now() + 60000).toISOString(), asOf: new Date().toISOString(), items: [{
          productId: "101", name: product.name, sku: product.sku, stockOwnerId: "101", quantity: 1, locationId: "9",
          unitPriceCents: 1299, lineSubtotalCents: 1299, lineTaxCents: 65, lineTotalCents: 1364
        }] };
      return quoted;
    }
    if (path === "/sales") return { ...quoted, saleId: request.body.saleId, orderId: "902", orderNumber: "902",
      method: "cash", paymentStatus: "paid", paymentVerified: true, refunds: [], refundedCents: 0,
      fulfillmentStatus: "reserved", createdAt: new Date().toISOString(), reference: "", paymentUrl: null, lastError: "" };
    assert.fail("Unexpected synthetic bridge operation: " + path);
  };
  const { request } = await fixture(t, { integrationsEnabled: true, wooTransport });
  const owner = await request("/api/auth/setup", { body: ownerDetails });
  assert.equal(owner.status, 200);
  assert.equal((await request("/api/team", { cookie: owner.cookie, body: {
    username: "cashier", displayName: "cashier", password: ownerDetails.password, role: "cashier"
  } })).status, 201);
  const cashier = await request("/api/auth/login", { body: { username: "cashier", password: ownerDetails.password } });
  assert.equal(cashier.status, 200);
  const state = async () => {
    const result = await request("/api/state?workspace=store", { cookie: cashier.cookie });
    assert.equal(result.status, 200);
    assert.equal(result.headers.get("cache-control"), "no-store");
    return result.body;
  };
  assert.deepEqual((await state()).connection, { connected: false, inventory: { ready: false }, wooPayments: { testMode: null } });
  assert.equal((await request("/api/woocommerce/settings", { cookie: owner.cookie, body: {
    storeUrl: "https://opentin.ca", consumerKey: "ck_" + "a".repeat(40), consumerSecret: "cs_" + "b".repeat(40)
  } })).status, 200);
  assert.equal((await state()).connection.connected, false);
  assert.equal((await request("/api/woocommerce/refresh", { cookie: owner.cookie, body: {} })).status, 200);
  const connected = await state();
  assert.deepEqual(connected.connection, { connected: true, inventory: { ready: true }, wooPayments: { testMode: true } });
  assert.deepEqual(connected.catalogue, { stale: false });
  assert.equal(connected.products.find(item => item.id === "102").priceCents, 0);
  assert.deepEqual(connected.products[0].locations, product.locations);
  assert.equal(Object.hasOwn(connected.products[0], "stockOwnerId"), false);
  for (const value of [false, true]) {
    testMode = value;
    assert.equal((await request("/api/woocommerce/test", { cookie: owner.cookie, body: {} })).status, 200);
    assert.equal((await state()).connection.wooPayments.testMode, value);
  }
  const items = [{ productId: "101", quantity: 1, locationId: "9" }];
  const quote = await request("/api/quote?workspace=store", { cookie: cashier.cookie, body: { items } });
  assert.equal(quote.status, 200);
  assert.equal(quote.body.totalCents, 1364);
  const sale = await request("/api/sales?workspace=store", { cookie: cashier.cookie, body: {
    items, method: "cash", quoteFingerprint: quote.body.quoteFingerprint, cashReceivedCents: 2000, idempotencyKey: randomUUID()
  } });
  assert.equal(sale.status, 201);
  for (const [key, value] of Object.entries({ subtotalCents: 1299, taxCents: 65, amountCents: 1364, cashReceivedCents: 2000, changeCents: 636 })) {
    assert.equal(sale.body.transaction[key], value, key);
  }
  assert.equal(sale.body.transaction.paymentVerified, true);
  assert.equal(sale.body.transaction.fulfillmentStatus, "reserved");
  assert.deepEqual((await state()).catalogue, { stale: true });
  ready = false;
  assert.equal((await request("/api/woocommerce/test", { cookie: owner.cookie, body: {} })).status, 200);
  assert.deepEqual((await state()).connection, { connected: true, inventory: { ready: false }, wooPayments: { testMode: true } });
  assert.ok(calls.includes("/quote") && calls.includes("/sales"));
});

test("cashier sale totals and populated open-sale recovery survive finance, source, attachment and admin guards", async t => {
  const receiving = { reference: { id: "42", number: "INVENTED-42", supplier: "Invented supplier", currency: "CAD", receivedAt: "2026-11-30T12:00:00Z", amountCents: 1299 } };
  const { request, directory, databaseOptions } = await fixture(t, { seed: true, receivingLookup: async () => receiving });
  const owner = await request("/api/auth/setup", { body: ownerDetails });
  assert.equal(owner.status, 200);
  const cookies = { owner: owner.cookie };
  for (const role of ["staff", "bookkeeper", "cashier", "warehouse"]) {
    assert.equal((await request("/api/team", { cookie: owner.cookie, body: {
      username: role, displayName: role, password: ownerDetails.password, role
    } })).status, 201);
    const login = await request("/api/auth/login", { body: { username: role, password: ownerDetails.password } });
    assert.equal(login.status, 200);
    cookies[role] = login.cookie;
    const session = await request("/api/auth/session", { cookie: login.cookie });
    for (const key of ["financeRead", "financeWrite", "sales", "cash", "inventory", "administration", "export", "corrections", "accounting"]) {
      assert.equal(typeof session.body.capabilities[key], "boolean", role + key);
    }
  }
  const expense = await request("/api/expenses", { cookie: owner.cookie, body: { merchant: "Invented linked receipt", category: "Other",
    amountCents: 1299, method: "card", date: "2026-11-30", receivingId: "42", idempotencyKey: randomUUID() } });
  assert.equal(expense.status, 201);
  const id = expense.body.transaction.id;
  const upload = await request(`/api/expenses/${id}/receipts`, { cookie: owner.cookie, body: {
    name: "invented-private.pdf", mime: "application/pdf", base64: Buffer.from("%PDF-1.4 invented private receipt").toString("base64")
  } });
  assert.equal(upload.status, 201);
  const financialReads = ["/api/report", "/api/history", `/api/transactions/${id}`, `/api/expenses/${id}/receipts`,
    `/api/receipts/${upload.body.receipt.id}`, "/api/workspace/records/receiving/42", "/api/workspace/records/order/42", "/api/workspace/reconciliation"];
  for (const role of ["owner", "staff", "bookkeeper", "cashier", "warehouse"]) {
    for (const path of financialReads) {
      const result = await request(path, { cookie: cookies[role] });
      assert.equal(result.status, ["cashier", "warehouse"].includes(role) ? 403 : 200, role + path);
      assert.equal(result.headers.get("cache-control"), "no-store", role + path);
    }
    assert.equal((await request("/api/export", { cookie: cookies[role] })).status, ["owner", "bookkeeper"].includes(role) ? 200 : 403, role + " export");
    for (const path of ["/api/team", "/api/audit", "/api/operations", "/api/auth/identities", "/api/woocommerce/settings", "/api/woocommerce"]) {
      assert.equal((await request(path, { cookie: cookies[role] })).status, role === "owner" ? 200 : 403, role + path);
    }
    for (const path of ["/api/accounting/state", "/api/accounting/sources"]) {
      assert.equal((await request(path, { cookie: cookies[role] })).status, ["owner", "bookkeeper"].includes(role) ? 200 : 403, role + path);
    }
  }
  const state = (await request("/api/state", { cookie: cookies.cashier })).body;
  const product = state.products[0];
  const current = await request("/api/sales", { cookie: cookies.cashier, body: { items: [{ productId: product.id, quantity: 2 }],
    method: "cash", cashReceivedCents: product.priceCents * 2 + 500, idempotencyKey: randomUUID() } });
  assert.equal(current.status, 201);
  assert.equal(current.body.transaction.amountCents, product.priceCents * 2);
  assert.equal(Object.hasOwn(current.body.transaction, "subtotalCents"), false);
  assert.equal(Object.hasOwn(current.body.transaction, "taxCents"), false);
  assert.equal(current.body.transaction.cashReceivedCents, product.priceCents * 2 + 500);
  assert.equal(current.body.transaction.changeCents, 500);
  const recoveryIds = { cash: randomUUID(), card: randomUUID() };
  const quote = { currency: "CAD", subtotalCents: 1299, taxCents: 65, totalCents: 1364, roundingAdjustmentCents: 0,
    items: [{ productId: "101", name: "Invented recovery item", sku: "RECOVER-101", quantity: 1, bucket: "real",
      stockOwnerId: "101", unitPriceCents: 1299, lineSubtotalCents: 1299, lineTaxCents: 65, lineTotalCents: 1364 }] };
  const db = await openDatabase({ dbPath: join(directory, "store.sqlite"), ...databaseOptions, namespace: `${databaseOptions.namespacePrefix}_store` });
  try {
    for (const method of ["cash", "card"]) {
      const remote = { ...quote, orderId: method === "cash" ? "900" : "901", orderNumber: method === "cash" ? "900" : "901",
        paymentStatus: method === "cash" ? "paid" : "pending", paymentVerified: method === "cash", fulfillmentStatus: "reserved",
        paymentUrl: method === "cash" ? null : "https://invented.invalid/checkout/order-pay/901/?key=synthetic", lastError: "", reference: "" };
      await db.prepare("INSERT INTO store_sales(id,client_key,request_hash,request_json,quote_json,note,result_json,created_at,updated_at,requires_reconciliation) VALUES(?,?,?,?,?,?,?,?,?,?)")
        .run(recoveryIds[method], randomUUID(), "invented-hash", JSON.stringify({ method, ...(method === "cash" ? { cashReceivedCents: 2000 } : {}) }),
          JSON.stringify(quote), "Invented open counter sale", JSON.stringify(remote), "2026-11-30T12:00:00Z", "2026-11-30T12:00:00Z", 0);
    }
  } finally { await db.close(); }
  for (const role of ["owner", "staff", "cashier", "bookkeeper", "warehouse"]) {
    const result = await request("/api/sales/open?workspace=store", { cookie: cookies[role] });
    assert.equal(result.status, ["bookkeeper", "warehouse"].includes(role) ? 403 : 200, role + " open sales");
    assert.equal(result.headers.get("cache-control"), "no-store");
    if (result.status !== 200) continue;
    assert.equal(result.body.total, 2);
    for (const method of ["cash", "card"]) {
      const sale = result.body.transactions.find(row => row.id === recoveryIds[method]);
      assert.ok(sale);
      assert.equal(sale.subtotalCents, 1299);
      assert.equal(sale.taxCents, 65);
      assert.equal(sale.amountCents, 1364);
      assert.equal(sale.fulfillmentStatus, "reserved");
      assert.equal(sale.paymentVerified, method === "cash");
      assert.equal(sale.paymentStatus, method === "cash" ? "paid" : "pending");
      if (method === "cash") {
        assert.equal(sale.cashReceivedCents, 2000);
        assert.equal(sale.changeCents, 636);
      } else assert.equal(sale.paymentUrl, "https://invented.invalid/checkout/order-pay/901/?key=synthetic");
    }
  }
  assert.deepEqual((await request("/api/state?workspace=store", { cookie: cookies.cashier })).body.transactions, []);
  const linked = await request("/api/workspace/records/receiving/42", { cookie: owner.cookie });
  assert.equal(linked.body.transaction.id, id);
  assert.equal(linked.body.reference.amountCents, 1299);
});
test("secured operating flow enforces roles, keeps receipts private and reconciles cash/corrections/reporting", async t => {
  const {
    request
  } = await fixture(t);
  assert.equal((await request("/api/state")).status, 401);
  assert.equal((await request("/api/auth/session")).body.configured, false);
  const setup = await request("/api/auth/setup", {
    body: ownerDetails
  });
  assert.equal(setup.status, 200);
  assert.match(setup.headers.get("set-cookie"), /HttpOnly/);
  assert.match(setup.headers.get("set-cookie"), /SameSite=Strict/);
  const cookie = setup.cookie;
  assert.equal((await request("/api/auth/setup", {
    body: ownerDetails
  })).status, 409);
  const state = (await request("/api/state", {
    cookie
  })).body;
  const opening = await request("/api/cash/open", {
    cookie,
    body: {
      openingCents: 10000,
      note: "Start",
      idempotencyKey: randomUUID()
    }
  });
  assert.equal(opening.status, 201, JSON.stringify(opening.body));
  const expense = await request("/api/expenses", {
    cookie,
    body: {
      merchant: "Packing supplies",
      category: "Other",
      amountCents: 1250,
      method: "cash",
      date: state.businessDate,
      note: "Receipt attached",
      idempotencyKey: randomUUID()
    }
  });
  assert.equal(expense.status, 201);
  const id = expense.body.transaction.id;
  const upload = await request(`/api/expenses/${id}/receipts`, {
    cookie,
    body: {
      name: "packing.pdf",
      mime: "application/pdf",
      base64: Buffer.from("%PDF-1.4 receipt fixture").toString("base64")
    }
  });
  assert.equal(upload.status, 201, JSON.stringify(upload.body));
  assert.equal((await request(`/api/receipts/${upload.body.receipt.id}`)).status, 401);
  assert.match((await request(`/api/receipts/${upload.body.receipt.id}`, {
    cookie
  })).headers.get("content-disposition"), /^attachment/);
  const team = await request("/api/team", {
    cookie,
    body: {
      username: "cashier",
      displayName: "Cashier",
      password: "Cashier fixture private phrase 2030",
      role: "staff"
    }
  });
  assert.equal(team.status, 201);
  const staff = (await request("/api/auth/login", {
    body: {
      username: "cashier",
      password: "Cashier fixture private phrase 2030"
    }
  })).cookie;
  for (const path of ["/api/team", "/api/audit", "/api/export", "/api/woocommerce/settings", "/api/woocommerce/bridge-download"]) assert.equal((await request(path, {
    cookie: staff
  })).status, 403, path);
  assert.equal((await request(`/api/expenses/${id}/reverse`, {
    cookie: staff,
    body: {
      reason: "Wrong amount",
      idempotencyKey: randomUUID()
    }
  })).status, 403);
  assert.equal((await request("/api/cash/close", {
    cookie: staff,
    body: {
      sessionId: opening.body.session.id,
      countedCents: 8750,
      note: "Counted",
      idempotencyKey: randomUUID()
    }
  })).status, 403);
  assert.equal((await request("/api/cash", {
    cookie: staff
  })).body.active.expectedCents, 8750);
  const reverseBody = {
    reason: "Duplicate receipt entry",
    idempotencyKey: randomUUID()
  };
  const correction = await request(`/api/expenses/${id}/reverse`, {
    cookie,
    body: reverseBody
  });
  assert.equal(correction.status, 201, JSON.stringify(correction.body));
  assert.equal((await request(`/api/expenses/${id}/reverse`, {
    cookie,
    body: reverseBody
  })).body.transaction.id, correction.body.transaction.id);
  const report = (await request("/api/report", {
    cookie
  })).body;
  assert.equal(report.totals.grossExpensesCents, 1250);
  assert.equal(report.totals.expenseReversalsCents, 1250);
  assert.equal(report.totals.netCents, 0);
  assert.equal((await request("/api/history?type=expenses", {
    cookie
  })).body.total, 2);
  const closed = await request("/api/cash/close", {
    cookie,
    body: {
      sessionId: opening.body.session.id,
      countedCents: 9900,
      note: "One dollar short",
      idempotencyKey: randomUUID()
    }
  });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  assert.equal(closed.body.session.varianceCents, -100);
  assert.equal((await request("/api/team/" + team.body.user.id, {
    cookie,
    body: {
      disabled: true
    }
  })).status, 200);
  assert.equal((await request("/api/state", {
    cookie: staff
  })).status, 401);
  const audit = (await request("/api/audit", {
    cookie
  })).body.events;
  assert.ok(audit.some(event => event.action === "expense.reverse"));
  assert.ok(!JSON.stringify(audit).includes(ownerDetails.password));
  assert.equal((await request("/data/accounts.sqlite")).status, 404);
  assert.equal((await request("/api/auth/logout", {
    cookie,
    body: {}
  })).status, 200);
  assert.equal((await request("/api/state", {
    cookie
  })).status, 401);
});
test("hosted setup requires bootstrap proof and exact HTTPS origin; cookie and public static boundary are protected", async t => {
  const setupToken = "isolated-setup-token-at-least-thirty-two-bytes";
  const {
    request
  } = await fixture(t, {
    publicOrigin: "https://book.example",
    setupToken
  });
  assert.equal((await request("/api/auth/setup", {
    body: ownerDetails
  })).status, 403);
  assert.equal((await request("/api/auth/setup", {
    body: ownerDetails,
    headers: {
      Origin: "https://book.example"
    }
  })).status, 403);
  const setup = await request("/api/auth/setup", {
    body: {
      ...ownerDetails,
      setupToken
    },
    headers: {
      Origin: "https://book.example"
    }
  });
  assert.equal(setup.status, 200);
  assert.match(setup.headers.get("set-cookie"), /^__Host-opentin_session=/);
  assert.match(setup.headers.get("set-cookie"), /; Secure/);
  assert.equal((await request("/api/state", {
    cookie: setup.cookie,
    headers: {
      Origin: "https://foreign.example"
    }
  })).status, 403);
  const root = await request("/");
  assert.equal(root.status, 200);
  assert.match(root.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.equal((await request("/server/auth.mjs")).status, 404);
  assert.deepEqual((await request("/api/health")).body, {
    status: "ok",
    version: "0.5.0"
  });
});

test("workspace roles deny direct finance/admin calls and disabled integrations cannot save keys", async t => {
  const { request } = await fixture(t);
  const owner = await request('/api/auth/setup', { body: ownerDetails });
  for (const role of ['cashier', 'warehouse', 'bookkeeper']) {
    const added = await request('/api/team', { cookie: owner.cookie, body: { username: role, displayName: role, password: ownerDetails.password, role } });
    assert.equal(added.status, 201);
    const login = await request('/api/auth/login', { body: { username: role, password: ownerDetails.password } });
    assert.equal(login.status, 200);
    const cookie = login.cookie;
    for (const path of ['/api/team', '/api/audit', '/api/auth/identities', '/api/woocommerce/settings']) assert.equal((await request(path, { cookie })).status, 403, role + path);
    for (const path of ['/api/woocommerce/refresh', '/api/workspace/reconcile', '/api/backup']) assert.equal((await request(path, { cookie, body: {} })).status, 403, role + path);
    for (const path of ['/api/report', '/api/history', '/api/export']) assert.equal((await request(path, { cookie })).status, role === 'bookkeeper' ? 200 : 403, role + path);
    assert.equal((await request('/api/sales', { cookie, body: {} })).status, role === 'cashier' ? 400 : 403);
    const state = await request('/api/state', { cookie });
    assert.equal(state.status, role === 'warehouse' ? 403 : 200);
    if (role === 'cashier') assert.deepEqual(state.body.transactions, []);
    const openSales = await request('/api/sales/open?workspace=store', { cookie });
    assert.equal(openSales.status, role === 'cashier' ? 200 : 403);
    if (role === 'cashier') {
      assert.deepEqual(openSales.body, { transactions: [], total: 0, page: 1, pageSize: 20 });
      assert.equal((await request('/api/sales/open?workspace=store&page=0', { cookie })).status, 400);
      assert.equal((await request('/api/sales/open?workspace=store&page=1&page=2', { cookie })).status, 400);
      assert.equal((await request('/api/sales/open?workspace=store&status=completed', { cookie })).status, 400);
    }
    assert.equal((await request('/api/expenses', { cookie, body: { merchant: 'Synthetic permission check', amountCents: 100, method: 'card', category: 'Other', date: '2026-10-23', idempotencyKey: randomUUID() } })).status, role === 'warehouse' ? 403 : 201);
    assert.equal((await request('/api/workspace', { cookie })).status, 200);
    await request('/api/team/' + added.body.user.id, { cookie: owner.cookie, body: { disabled: true } });
    assert.equal((await request('/api/workspace', { cookie })).status, 401);
  }
  assert.equal((await request('/api/woocommerce/settings', { cookie: owner.cookie, body: { storeUrl: 'https://opentin.ca', consumerKey: 'ck_'+'a'.repeat(40), consumerSecret: 'cs_'+'b'.repeat(40) } })).status, 409);
});
