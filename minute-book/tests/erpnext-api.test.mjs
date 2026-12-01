import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../server/index.mjs";
import { fixtureDatabase } from "./fixture-database.mjs";
import { fixtureERPNext } from "./erpnext-fixture.mjs";

async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "opentin-erpnext-api-"));
  const database = fixtureDatabase(), upstream = fixtureERPNext();
  const setupToken = "Synthetic ERPNext setup token only";
  const app = await createApp({ ...database.options, ...upstream.options, dbPath: join(directory, "minute-book.sqlite"), seed: false, setupToken, ...options });
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => { await app.close(); await database.cleanup(); await rm(directory, { recursive: true, force: true }); });
  async function request(path, body, cookie, headers = {}) {
    const response = await fetch(origin + path, { method: body === undefined ? "GET" : "POST", redirect: "manual", headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json", "X-Minute-Book": "1", Origin: origin }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: (response.headers.get("content-type") || "").includes("json") ? await response.json() : await response.text(), cookie: response.headers.get("set-cookie")?.split(";")[0] };
  }
  const owner = await request("/api/auth/setup", { username: "erpnext-owner", displayName: "ERPNext fixture owner", password: "Synthetic ERPNext owner password 2030", setupToken });
  assert.equal(owner.status, 200, JSON.stringify(owner.body));
  return { request, cookie: owner.cookie, upstream };
}
const draft = { workspace: "demo", kind: "expense", date: "2026-10-28", description: "Synthetic office supplies", netCents: 1000, taxCents: 50, partyId: "Fixture Supplier", paymentAccountId: "Bank - OF", taxCodeId: "purchase:GST 5% - OF", lines: [], classificationReviewed: true, taxReviewed: true };

test("ERPNext connects using the existing owner login, reads reports and keeps financial requests locked", async t => {
  const f = await fixture(t);
  assert.equal((await f.request("/api/accounting/state")).status, 401);
  const disconnected = await f.request("/api/accounting/state?workspace=demo", undefined, f.cookie);
  assert.equal(disconnected.body.provider, "erpnext");
  assert.equal(disconnected.body.connection.configured, true);
  assert.equal(disconnected.body.connection.connected, false);
  assert.equal(f.upstream.calls.length, 0);
  const connected = await f.request("/api/accounting/connection/start", {}, f.cookie);
  assert.equal(connected.status, 200, JSON.stringify(connected.body));
  assert.equal(connected.body.connected, true);
  assert.equal(connected.body.url, undefined);
  const state = await f.request("/api/accounting/state", undefined, f.cookie);
  assert.equal(state.body.connection.companyCurrency, "CAD");
  const mappings = await f.request("/api/accounting/mappings", { revision: 0, expenseAccountId: "Office Expense - OF", paymentAccountId: "Bank - OF", purchaseItemId: "OpenTin service", salesItemId: "OpenTin service" }, f.cookie);
  assert.equal(mappings.status, 200, JSON.stringify(mappings.body));
  const saved = await f.request("/api/accounting/documents", draft, f.cookie);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const preview = await f.request(`/api/accounting/documents/${saved.body.document.id}/preview`, undefined, f.cookie);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.ready, true, JSON.stringify(preview.body));
  assert.equal(preview.body.payload.doctype, "Journal Entry");
  const approved = await f.request(`/api/accounting/documents/${saved.body.document.id}/approve`, { revision: 1 }, f.cookie);
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.document.status, "ready");
  const before = f.upstream.calls.length;
  assert.equal((await f.request(`/api/accounting/documents/${saved.body.document.id}/post`, { revision: 2 }, f.cookie)).status, 423);
  assert.equal(f.upstream.calls.length, before);
  const records = await f.request("/api/accounting/records?entity=Bill&from=2026-10-01&to=2026-10-28", undefined, f.cookie);
  assert.equal(records.status, 200, JSON.stringify(records.body));
  assert.equal(records.body.items[0].Id, "PINV-FIXTURE-1");
  assert.equal(records.body.items[0].VendorRef?.name, "Fixture Supplier");
  const invoices = await f.request("/api/accounting/records?entity=Invoice&from=2026-10-01&to=2026-10-28", undefined, f.cookie);
  assert.equal(invoices.status, 200, JSON.stringify(invoices.body));
  assert.equal(invoices.body.items[0].CustomerRef?.name, "Fixture Customer");
  const report = await f.request("/api/accounting/reports/ProfitAndLoss?from=2026-10-01&to=2026-10-28&basis=Accrual", undefined, f.cookie);
  assert.equal(report.status, 200, JSON.stringify(report.body));
  assert.equal(report.body.Header.Currency, "CAD");
  assert.ok(report.body.Rows.Row.length > 0);
  const rpc = f.upstream.calls.find(call => call.path.includes("query_report"));
  assert.equal(JSON.parse(rpc.search.filters).company, f.upstream.company);
  assert.equal((await f.request("/api/accounting/reports/ProfitAndLoss?from=2026-10-01&to=2026-10-28&basis=Cash", undefined, f.cookie)).status, 400);
  assert.equal((await f.request("/api/accounting/connection/disconnect", {}, f.cookie)).status, 200);
  assert.equal((await f.request("/api/accounting/state", undefined, f.cookie)).body.connection.connected, false);
  assert.equal((await f.request("/api/accounting/documents?workspace=demo", undefined, f.cookie)).body.items[0].status, "ready");
  assert.ok(f.upstream.calls.every(call => call.method === "GET"));
  const audit = await f.request("/api/audit", undefined, f.cookie);
  assert.doesNotMatch(JSON.stringify([audit.body, state.body]), /synthetic-key|synthetic-secret/);
});

test("ERPNext API rejects credential injection, hostile origins, role bypass and QuickBooks callbacks", async t => {
  const f = await fixture(t);
  const initial = f.upstream.calls.length;
  assert.equal((await f.request("/api/accounting/connection/start", { apiKey: "injected" }, f.cookie)).status, 400);
  assert.equal((await f.request("/api/accounting/connection/start", {}, f.cookie, { Origin: "https://hostile.invalid" })).status, 403);
  assert.equal((await f.request("/api/accounting/oauth/callback?code=x&state=x&realmId=x", undefined, f.cookie)).status, 404);
  assert.equal(f.upstream.calls.length, initial);
  for (const role of ["bookkeeper", "cashier"]) {
    const password = `Synthetic ERPNext ${role} password 2030`;
    assert.equal((await f.request("/api/team", { username: `erp-${role}`, displayName: `Fixture ${role}`, role, password }, f.cookie)).status, 201);
    const login = await f.request("/api/auth/login", { username: `erp-${role}`, password });
    assert.equal((await f.request("/api/accounting/state", undefined, login.cookie)).status, role === "bookkeeper" ? 200 : 403);
    for (const endpoint of ["connection/start", "connection/disconnect", "mappings", "documents/unknown/approve", "documents/unknown/post"]) assert.equal((await f.request(`/api/accounting/${endpoint}`, {}, login.cookie)).status, 403);
  }
  assert.equal(f.upstream.calls.length, initial);
});

test("ERPNext configuration is optional and disabled connections cannot reach a provider", async t => {
  const f = await fixture(t, { accountingConnectionsEnabled: false });
  assert.equal((await f.request("/api/accounting/state", undefined, f.cookie)).body.provider, "erpnext");
  assert.equal((await f.request("/api/accounting/connection/start", {}, f.cookie)).status, 423);
  assert.equal((await f.request("/api/accounting/documents/unknown/post", { revision: 1 }, f.cookie)).status, 423);
  assert.equal(f.upstream.calls.length, 0);
});
