import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { get } from "node:http";
import { createApp } from "../server/index.mjs";
import { fixtureDatabase } from "./fixture-database.mjs";
async function workspace(t) {
  const directory = await mkdtemp(join(tmpdir(), "minute-book-test-"));
  const dbPath = join(directory, "ledger.sqlite");
  const database = fixtureDatabase();
  let app;
  let base;
  const start = async () => {
    app = await createApp({
      dbPath,
      authEnabled: false,
      ...database.options
    });
    await new Promise((resolve, reject) => {
      app.server.once("error", reject);
      app.server.listen(0, "127.0.0.1", resolve);
    });
    base = `http://127.0.0.1:${app.server.address().port}`;
  };
  await start();
  t.after(async () => {
    await app.close();
    await database.cleanup();
    await rm(directory, {
      recursive: true,
      force: true
    });
  });
  return {
    get base() {
      return base;
    },
    restart: async () => {
      await app.close();
      await start();
    },
    state: async () => (await fetch(`${base}/api/state`)).json(),
    post: async (path, body, headers = {}) => {
      const response = await fetch(`${base}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Minute-Book": "1",
          ...headers
        },
        body: JSON.stringify(body)
      });
      return {
        status: response.status,
        body: await response.json()
      };
    }
  };
}
const expense = (date, overrides = {}) => ({
  merchant: "Test merchant",
  category: "Other",
  amountCents: 1899,
  method: "cash",
  date,
  note: "Test expense",
  idempotencyKey: randomUUID(),
  ...overrides
});
test("expenses persist across a restart and invalid amounts/dates never write", async t => {
  const api = await workspace(t);
  const before = await api.state();
  assert.equal(before.mode, "demo");
  assert.equal(before.products.length, 7);
  const body = expense(before.businessDate);
  const saved = await api.post("/api/expenses", body);
  assert.equal(saved.status, 201);
  assert.equal(saved.body.transaction.amountCents, 1899);
  assert.equal(saved.body.transaction.syncStatus, "not_required");
  await api.restart();
  let state = await api.state();
  assert.equal(state.transactions.length, before.transactions.length + 1);
  assert.equal(state.transactions.find(row => row.id === saved.body.transaction.id).description, "Test merchant");
  const duplicate = await api.post("/api/expenses", body);
  assert.equal(duplicate.body.transaction.id, saved.body.transaction.id);
  assert.equal((await api.post("/api/expenses", {
    ...body,
    amountCents: 1900
  })).status, 409);
  for (const overrides of [{
    amountCents: 1.2
  }, {
    amountCents: 0
  }, {
    amountCents: "1200"
  }, {
    amountCents: 100000001
  }, {
    date: "2025-02-30"
  }, {
    date: "9999-12-31"
  }, {
    category: "Unknown"
  }, {
    merchant: " "
  }, {
    idempotencyKey: "short"
  }]) {
    assert.equal((await api.post("/api/expenses", expense(before.businessDate, overrides))).status, 400, JSON.stringify(overrides));
  }
  state = await api.state();
  assert.equal(state.transactions.length, before.transactions.length + 1);
});
test("cash and e-transfer sales use server prices and persist exactly once", async t => {
  const api = await workspace(t);
  const before = await api.state();
  const product = before.products.find(row => row.id === "notebook");
  const request = {
    items: [{
      productId: product.id,
      quantity: 2
    }],
    method: "cash",
    cashReceivedCents: 5000,
    idempotencyKey: randomUUID()
  };
  const [first, duplicate] = await Promise.all([api.post("/api/sales", request), api.post("/api/sales", request)]);
  assert.equal(first.status, 201);
  assert.equal(first.body.transaction.id, duplicate.body.transaction.id);
  assert.equal(first.body.transaction.amountCents, product.priceCents * 2);
  assert.equal(first.body.transaction.changeCents, 5000 - product.priceCents * 2);
  assert.equal(first.body.transaction.status, "completed");
  let state = await api.state();
  assert.equal(state.products.find(row => row.id === product.id).stock, product.stock - 2);
  assert.equal(state.transactions.length, before.transactions.length + 1);
  assert.equal(state.outbox.length, before.outbox.length + 1);
  assert.equal((await api.post("/api/sales", {
    ...request,
    items: [{
      productId: product.id,
      quantity: 1
    }]
  })).status, 409);
  assert.equal((await api.post("/api/sales", {
    ...request,
    method: "etransfer",
    cashReceivedCents: undefined,
    idempotencyKey: randomUUID()
  })).status, 400);
  const transfer = await api.post("/api/sales", {
    items: [{
      productId: "card",
      quantity: 1
    }],
    method: "etransfer",
    reference: "CONFIRMED-123",
    idempotencyKey: randomUUID()
  });
  assert.equal(transfer.status, 201);
  assert.equal(transfer.body.transaction.reference, "CONFIRMED-123");
  assert.equal(transfer.body.transaction.status, "completed");
  await api.restart();
  state = await api.state();
  assert.equal(state.transactions.length, before.transactions.length + 2);
  assert.equal((await api.post("/api/sales", request)).body.transaction.id, first.body.transaction.id);
  assert.equal(state.outbox.filter(row => row.transactionId === first.body.transaction.id).length, 1);
});
test("insufficient stock, duplicate lines, invalid quantities, and underpayment leave the entire sale untouched", async t => {
  const api = await workspace(t);
  const before = await api.state();
  const products = before.products;
  const cases = [[{
    productId: "card",
    quantity: 2
  }, {
    productId: "tote",
    quantity: products.find(row => row.id === "tote").stock + 1
  }], [{
    productId: "card",
    quantity: 1
  }, {
    productId: "card",
    quantity: 1
  }], [{
    productId: "card",
    quantity: 1.5
  }], [{
    productId: "card",
    quantity: 0
  }], [{
    productId: "card",
    quantity: "2"
  }], [{
    productId: "missing",
    quantity: 1
  }], [{
    productId: "card",
    quantity: 1,
    unitPriceCents: 1
  }]];
  for (const items of cases) {
    const result = await api.post("/api/sales", {
      items,
      method: "cash",
      cashReceivedCents: 1000000,
      idempotencyKey: randomUUID()
    });
    assert.ok([400, 409].includes(result.status), JSON.stringify(items));
  }
  assert.equal((await api.post("/api/sales", {
    items: [{
      productId: "card",
      quantity: 1
    }],
    method: "cash",
    cashReceivedCents: 1,
    idempotencyKey: randomUUID()
  })).status, 400);
  const after = await api.state();
  assert.deepEqual(after.products, products);
  assert.equal(after.transactions.length, before.transactions.length);
  assert.equal(after.outbox.length, before.outbox.length);
  const lastStock = products.find(row => row.id === "card").stock;
  const sale = quantity => api.post("/api/sales", {
    items: [{
      productId: "card",
      quantity
    }],
    method: "cash",
    cashReceivedCents: 1000000,
    idempotencyKey: randomUUID()
  });
  assert.equal((await sale(lastStock - 1)).status, 201);
  const lastUnit = await Promise.all([sale(1), sale(1)]);
  assert.deepEqual(lastUnit.map(result => result.status).sort(), [201, 409]);
  assert.equal((await api.state()).products.find(row => row.id === "card").stock, 0);
});
test("card reservations settle or cancel once, and local inventory delivery is durable and repeat-safe", async t => {
  const api = await workspace(t);
  const before = await api.state();
  const initialStock = before.products.find(row => row.id === "journal").stock;
  const request = {
    items: [{
      productId: "journal",
      quantity: 2
    }],
    method: "card",
    idempotencyKey: randomUUID()
  };
  const pending = await api.post("/api/sales", request);
  const id = pending.body.transaction.id;
  assert.equal(pending.body.transaction.status, "pending");
  assert.equal(pending.body.transaction.syncStatus, "not_required");
  assert.equal((await api.post(`/api/payments/${id}/simulate`, {
    outcome: "unknown",
    idempotencyKey: randomUUID()
  })).status, 400);
  let state = await api.state();
  assert.equal(state.products.find(row => row.id === "journal").stock, initialStock - 2);
  assert.equal(state.outbox.length, before.outbox.length);
  const event = {
    outcome: "succeeded",
    idempotencyKey: randomUUID()
  };
  const settled = await api.post(`/api/payments/${id}/simulate`, event);
  assert.equal(settled.body.transaction.status, "completed");
  assert.equal(settled.body.transaction.syncStatus, "pending");
  assert.equal((await api.post(`/api/payments/${id}/simulate`, event)).body.transaction.id, id);
  assert.equal((await api.post(`/api/payments/${id}/simulate`, {
    ...event,
    idempotencyKey: randomUUID()
  })).status, 200);
  assert.equal((await api.post(`/api/payments/${id}/simulate`, {
    outcome: "cancelled",
    idempotencyKey: randomUUID()
  })).status, 409);
  state = await api.state();
  assert.equal(state.outbox.filter(row => row.transactionId === id).length, 1);
  assert.equal(state.products.find(row => row.id === "journal").stock, initialStock - 2);
  const delivery = {
    idempotencyKey: randomUUID()
  };
  const sync = await api.post("/api/sync", delivery);
  assert.ok(sync.body.delivered > 0);
  assert.deepEqual((await api.post("/api/sync", delivery)).body, sync.body);
  assert.equal((await api.post("/api/sync", {})).body.delivered, 0);
  await api.restart();
  state = await api.state();
  const delivered = state.outbox.find(row => row.transactionId === id);
  assert.equal(delivered.status, "delivered");
  assert.equal(delivered.attempts, 1);
  assert.equal(state.transactions.find(row => row.id === id).syncStatus, "synced");
  const second = await api.post("/api/sales", {
    ...request,
    idempotencyKey: randomUUID()
  });
  const cancelledId = second.body.transaction.id;
  const cancel = {
    outcome: "cancelled",
    idempotencyKey: randomUUID()
  };
  assert.equal((await api.post(`/api/payments/${cancelledId}/simulate`, cancel)).body.transaction.status, "cancelled");
  assert.equal((await api.post(`/api/payments/${cancelledId}/simulate`, cancel)).status, 200);
  assert.equal((await api.post(`/api/payments/${cancelledId}/simulate`, {
    ...cancel,
    idempotencyKey: randomUUID()
  })).status, 200);
  assert.equal((await api.post(`/api/payments/${cancelledId}/simulate`, {
    ...event,
    idempotencyKey: randomUUID()
  })).status, 409);
  state = await api.state();
  assert.equal(state.products.find(row => row.id === "journal").stock, initialStock - 2);
  assert.equal(state.outbox.filter(row => row.transactionId === cancelledId).length, 0);
});
test("inventory outage preserves the paid sale and retries the same durable event exactly once", async t => {
  const api = await workspace(t);
  const paid = await api.post("/api/sales", {
    items: [{
      productId: "notebook",
      quantity: 1
    }],
    method: "cash",
    cashReceivedCents: 2000,
    idempotencyKey: randomUUID()
  });
  const id = paid.body.transaction.id;
  const before = await api.state();
  const event = before.outbox.find(row => row.transactionId === id);
  const failure = {
    simulateFailure: true,
    idempotencyKey: randomUUID()
  };
  assert.equal((await api.post("/api/sync", {
    simulateFailure: "true"
  })).status, 400);
  const failed = await api.post("/api/sync", failure);
  assert.equal(failed.status, 200);
  assert.equal(failed.body.delivered, 0);
  assert.ok(failed.body.failed > 0);
  assert.deepEqual((await api.post("/api/sync", failure)).body, failed.body);
  assert.equal((await api.post("/api/sync", {
    ...failure,
    simulateFailure: false
  })).status, 409);
  await api.restart();
  let state = await api.state();
  assert.deepEqual(state.transactions.find(row => row.id === id), paid.body.transaction);
  assert.deepEqual(state.products, before.products);
  assert.deepEqual(state.outbox.find(row => row.id === event.id), {
    ...event,
    attempts: 1,
    lastError: "Demo inventory is unavailable. Retry when ready."
  });
  const retry = {
    idempotencyKey: randomUUID()
  };
  const delivered = await api.post("/api/sync", retry);
  assert.equal(delivered.body.delivered, failed.body.failed);
  assert.equal(delivered.body.failed, 0);
  assert.deepEqual((await api.post("/api/sync", retry)).body, delivered.body);
  assert.deepEqual((await api.post("/api/sync", {})).body, {
    delivered: 0,
    failed: 0
  });
  state = await api.state();
  assert.deepEqual(state.outbox.filter(row => row.transactionId === id), [{
    ...event,
    status: "delivered",
    attempts: 2,
    lastError: ""
  }]);
  assert.deepEqual(state.transactions.find(row => row.id === id), {
    ...paid.body.transaction,
    syncStatus: "synced"
  });
  assert.deepEqual(state.products, before.products);
});
test("CSV escapes formula cells and quotes while preserving exact recorded cents", async t => {
  const api = await workspace(t);
  const state = await api.state();
  const saved = await api.post("/api/expenses", expense(state.businessDate, {
    merchant: "=2+2",
    note: 'line one\n"quoted", line two',
    reference: "@formula"
  }));
  assert.equal(saved.status, 201);
  const response = await fetch(`${api.base}/api/export`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/csv/);
  const csv = await response.text();
  assert.ok(csv.includes('"\'=2+2"'));
  assert.ok(csv.includes('"\'@formula"'));
  assert.ok(csv.includes('"line one\n""quoted"", line two"'));
  assert.ok(csv.includes('"18.99"'));
  assert.ok(csv.includes(saved.body.transaction.id));
});
test("HTTP boundary rejects foreign hosts/origins, missing mutation headers, bad JSON and oversized bodies", async t => {
  const api = await workspace(t);
  const before = await api.state();
  const body = expense(before.businessDate);
  const response = await new Promise((resolve, reject) => {
    get(`${api.base}/api/state`, {
      headers: {
        Host: "attacker.example"
      }
    }, response => {
      response.resume();
      response.on("end", () => resolve(response));
    }).on("error", reject);
  });
  assert.equal(response.statusCode, 403);
  assert.equal((await api.post("/api/expenses", body, {
    Origin: "https://attacker.example"
  })).status, 403);
  assert.equal((await api.post("/api/expenses", body, {
    "X-Minute-Book": ""
  })).status, 403);
  assert.equal((await api.post("/api/expenses", body, {
    "Content-Type": "text/plain"
  })).status, 415);
  assert.equal((await api.post("/api/expenses", {
    ...body,
    note: "a".repeat(70000)
  })).status, 413);
  assert.equal((await api.post("/api/expenses", [body])).status, 400);
  const malformed = await fetch(`${api.base}/api/expenses`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Minute-Book": "1"
    },
    body: "{"
  });
  assert.equal(malformed.status, 400);
  const allowed = await fetch(`${api.base}/api/state`, {
    headers: {
      Origin: "http://127.0.0.1:4317"
    }
  });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get("access-control-allow-origin"), "http://127.0.0.1:4317");
  assert.equal((await api.state()).transactions.length, before.transactions.length);
});
