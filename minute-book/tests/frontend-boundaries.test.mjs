import test from "node:test";
import assert from "node:assert/strict";

test("another tab changing the saved preference cannot redirect an active book request", async () => {
  const originalStorage = globalThis.localStorage,
    originalFetch = globalThis.fetch;
  let preference = "store";
  const calls = [];
  globalThis.localStorage = {
    getItem: () => preference,
    setItem: (_, value) => {
      preference = value;
    },
  };
  globalThis.fetch = async (path) => {
    calls.push(path);
    return { ok: true, status: 200, json: async () => ({}) };
  };
  try {
    const { workspace, selectWorkspace, api } = await import(
      "../src/ledger.js"
    );
    assert.equal(workspace(), "store");
    preference = "demo";
    await api("/expenses", { merchant: "fixture" });
    assert.equal(calls[0], "/api/expenses?workspace=store");
    selectWorkspace("demo");
    await api("/expenses", { merchant: "fixture" });
    assert.equal(calls[1], "/api/expenses?workspace=demo");
    await api("/expenses/receipt/receipts", { mime: "fixture" }, "store");
    assert.equal(calls[2], "/api/expenses/receipt/receipts?workspace=store");
  } finally {
    globalThis.localStorage = originalStorage;
    globalThis.fetch = originalFetch;
  }
});

for (const [preference, expected] of [[null, "store"], ["demo", "demo"], ["store", "store"]]) {
  test(`workspace preference ${preference ?? "unset"} opens ${expected} before its first request`, async () => {
    const originalStorage = globalThis.localStorage, originalFetch = globalThis.fetch;
    const calls = [];
    globalThis.localStorage = { getItem: () => preference };
    globalThis.fetch = async path => { calls.push(path); return { ok: true, status: 200, json: async () => ({}) }; };
    try {
      const { workspace, api } = await import(`../src/ledger.js?preference=${preference}`);
      assert.equal(workspace(), expected);
      await api("/state");
      assert.equal(calls[0], `/api/state?workspace=${expected}`);
    } finally {
      globalThis.localStorage = originalStorage;
      globalThis.fetch = originalFetch;
    }
  });
}
