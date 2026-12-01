import test from "node:test";
import assert from "node:assert/strict";
import { salesState } from "../server/sales-state.mjs";
import { checkoutItems } from "../src/checkoutItems.js";

const wire = value => JSON.parse(JSON.stringify(value));

test("sales state exposes only public checkout fields, including inside persisted products and locations", () => {
  const product = {
    id: "101", name: "Invented free sample", sku: "SAMPLE-0", priceCents: 0,
    stock: 4, category: "Samples", supported: true, available: false,
    disabledReason: "Choose a stock location", bucketInitialized: false, selectionMode: "location",
    locations: [{ id: "9", name: "Front counter", warehouse: "", available: 0 }]
  };
  const expected = {
    mode: "store", currency: "CAD", taxLabel: "Store tax", businessDate: "2026-11-30",
    categories: ["Other"], products: [product], transactions: [], payments: [], outbox: [],
    connection: { connected: true, inventory: { ready: false }, wooPayments: { testMode: true } },
    catalogue: { stale: true }
  };
  // Forward-compatibility controls: these unknown keys are not claims about today's producer.
  const future = { unknownFutureAdminObject: { privateAmountCents: 918273 } };
  const input = {
    ...expected, ...future, historyLimit: 1000, historyTruncated: true,
    transactions: [{ privateAmountCents: 71 }], payments: [{ privateAmountCents: 72 }], outbox: [{ lastError: "private" }],
    products: [{ ...product, ...future, stockOwnerId: "101", type: "simple", realAvailable: 3, fakeAvailable: 1,
      locations: [{ ...product.locations[0], ...future, acquisitionCostCents: 99 }] }],
    connection: { ...expected.connection, ...future, configured: true, storeUrl: "https://invented.invalid",
      settingsRevision: "private-revision", consumerKeyConfigured: true, consumerSecretConfigured: true,
      integrationsEnabled: true, lastError: "private connection error", lastCheckedAt: "private-time",
      financial: { cursor: 42, startAt: "private-start", lastError: "private financial error" },
      capabilities: { financialEvents: true }, catalogue: { message: "private diagnostic" },
      inventory: { ...expected.connection.inventory, ...future, authority: "private-authority", mappingRequired: true },
      wooPayments: { ...expected.connection.wooPayments, ...future, enabled: true } },
    catalogue: { ...expected.catalogue, ...future, total: 900, settingsRevision: "private", message: "private saved error", asOf: "private-time" }
  };
  const before = structuredClone(input);
  const actual = wire(salesState(input));
  assert.deepEqual(actual, expected);
  assert.deepEqual(input, before, "projection must not mutate ordinary finance state");
});

test("sales state preserves public demo metadata and absent store fields", () => {
  assert.deepEqual(wire(salesState({
    mode: "demo", currency: "CAD", taxLabel: "Demo · tax not configured", businessDate: "2026-11-30",
    categories: ["Other"], products: [{ id: "sample", name: "Sample", sku: "", priceCents: 250, stock: 2, category: "Other" }],
    historyTruncated: false, unknownFinancialObject: { amountCents: 999 }
  })), {
    mode: "demo", currency: "CAD", taxLabel: "Demo · tax not configured", businessDate: "2026-11-30",
    categories: ["Other"], products: [{ id: "sample", name: "Sample", sku: "", priceCents: 250, stock: 2, category: "Other" }],
    transactions: [], payments: [], outbox: []
  });
});

test("sales state keeps null, empty, false and zero values without inventing money or readiness", () => {
  for (const value of [null, undefined]) {
    const result = salesState({ products: value, categories: [], connection: value, catalogue: value });
    assert.equal(result.products, value);
    assert.equal(result.connection, value);
    assert.equal(result.catalogue, value);
  }
  for (const testMode of [true, false, null]) {
    for (const connected of [true, false]) {
      for (const ready of [true, false, null]) {
        for (const stale of [true, false]) {
          const result = wire(salesState({ products: [{ id: "1", priceCents: 0, stock: 0, supported: false, available: true, disabledReason: "", bucketInitialized: false, selectionMode: "bucket", locations: null }],
            connection: { connected, inventory: { ready }, wooPayments: { testMode } }, catalogue: { stale } }));
          assert.deepEqual(result.connection, { connected, inventory: { ready }, wooPayments: { testMode } });
          assert.deepEqual(result.catalogue, { stale });
          assert.deepEqual(result.products, [{ id: "1", priceCents: 0, stock: 0, supported: false, available: true, disabledReason: "", bucketInitialized: false, selectionMode: "bucket", locations: null }]);
        }
      }
    }
  }
  const missing = wire(salesState({ products: [{ id: "1" }], connection: { inventory: {}, wooPayments: {} }, catalogue: {} }));
  assert.equal(Object.hasOwn(missing.products[0], "priceCents"), false);
  assert.deepEqual(missing.connection, { inventory: {}, wooPayments: {} });
  assert.deepEqual(missing.catalogue, {});
  assert.deepEqual(wire(salesState({ products: [], connection: { inventory: null, wooPayments: null } })).connection,
    { inventory: null, wooPayments: null });
});

test("projected persisted locations still drive the actual checkout item selection", () => {
  const product = salesState({ products: [{ id: "101", name: "Invented counter item", priceCents: 0,
    selectionMode: "location", locations: [
      { id: "7", name: "Counter", warehouse: "Store", available: 2, privateCost: 59 },
      { id: "8", name: "Shelf", warehouse: "Store", available: 0, privateCost: 61 }
    ] }] }).products[0];
  assert.deepEqual(checkoutItems([{ ...product, quantity: 2 }], { store: true, locations: { "101": "7" } }),
    [{ productId: "101", quantity: 2, locationId: "7" }]);
  assert.throws(() => checkoutItems([{ ...product, quantity: 1 }], { store: true, locations: { "101": "8" } }), /not have enough/);
  assert.deepEqual(checkoutItems([{ id: "102", quantity: 1, selectionMode: "bucket" }], { store: true, bucket: "real" }),
    [{ productId: "102", quantity: 1, bucket: "real" }]);
});
