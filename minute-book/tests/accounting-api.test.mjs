import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../server/index.mjs";
import { fixtureDatabase } from "./fixture-database.mjs";

async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "opentin-accounting-api-"));
  const database = fixtureDatabase();
  let upstream = 0;
  const setupToken = "Synthetic accounting fixture bootstrap token only";
  const app = await createApp({ ...database.options, dbPath: join(directory, "minute-book.sqlite"), seed: false, setupToken,
    quickbooksTransport: async () => { upstream++; throw new Error("No external request is permitted in this fixture."); }, ...options });
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => { await app.close(); await database.cleanup(); await rm(directory, { recursive: true, force: true }); });
  async function request(path, body, cookie, headers = {}) {
    const response = await fetch(origin + path, { method: body === undefined ? "GET" : "POST", redirect: "manual",
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json", "X-Minute-Book": "1", Origin: origin }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, headers: response.headers, body: (response.headers.get("content-type") || "").includes("json") && response.status !== 302 ? await response.json() : await response.text(), cookie: response.headers.get("set-cookie")?.split(";")[0] };
  }
  const owner = await request("/api/auth/setup", { username: "accounting-owner", displayName: "Accounting fixture owner", password: "Only a synthetic fixture password 2030", setupToken });
  assert.equal(owner.status, 200, JSON.stringify(owner.body));
  return { request, cookie: owner.cookie, calls: () => upstream };
}
const draft = { workspace: "demo", kind: "expense", date: "2026-10-27", description: "Synthetic review draft only", netCents: 10000, taxCents: 500, partyId: "", paymentAccountId: "", taxCodeId: "", lines: [], classificationReviewed: false, taxReviewed: false };

test("Accounting uses existing login, isolates drafts and blocks all financial posting before upstream access", async t => {
  const f = await fixture(t);
  assert.equal((await f.request("/api/accounting/state")).status, 401);
  const before = await f.request("/api/report?workspace=demo", undefined, f.cookie);
  const state = await f.request("/api/accounting/state?workspace=demo", undefined, f.cookie);
  assert.equal(state.status, 200, JSON.stringify(state.body));
  assert.equal(state.body.mode, "review_only");
  assert.equal(state.body.financialWritesEnabled, false);
  const saved = await f.request("/api/accounting/documents", draft, f.cookie);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.document.status, "draft");
  assert.equal((await f.request("/api/accounting/documents?workspace=store", undefined, f.cookie)).body.total, 0);
  const preview = await f.request(`/api/accounting/documents/${saved.body.document.id}/preview`, undefined, f.cookie);
  assert.equal(preview.status, 200);
  assert.equal(preview.body.ready, false);
  const attempted = await f.request(`/api/accounting/documents/${saved.body.document.id}/post`, { revision: saved.body.document.revision }, f.cookie);
  assert.equal(attempted.status, 423);
  assert.match(attempted.body.error, /disabled/i);
  const after = await f.request("/api/report?workspace=demo", undefined, f.cookie);
  assert.deepEqual(after.body, before.body);
  assert.equal((await f.request("/api/accounting/documents?workspace=demo", undefined, f.cookie)).body.items[0].revision, saved.body.document.revision);
  assert.equal(f.calls(), 0);
});

test("Accounting boundaries reject role bypass, duplicate filters, hostile origins and unauthorized OAuth callbacks", async t => {
  const f = await fixture(t);
  for (const role of ["staff", "cashier", "warehouse", "bookkeeper"]) {
    const username = `fixture-${role}`;
    const password = `Synthetic ${role} fixture password 2030`;
    const created = await f.request("/api/team", { username, displayName: username, role, password }, f.cookie);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const login = await f.request("/api/auth/login", { username, password });
    const result = await f.request("/api/accounting/state", undefined, login.cookie);
    assert.equal(result.status, role === "bookkeeper" ? 200 : 403, role);
    if (role === "bookkeeper") {
      assert.equal((await f.request("/api/accounting/documents", draft, login.cookie)).status, 200);
      for (const path of ["connection/start", "connection/disconnect", "mappings", "documents/unknown/approve", "documents/unknown/post"]) assert.equal((await f.request(`/api/accounting/${path}`, { revision: 1 }, login.cookie)).status, 403, path);
    }
  }
  for (const path of ["/api/accounting/state?workspace=demo&workspace=store", "/api/accounting/documents?page=0", "/api/accounting/documents?unexpected=value", "/api/accounting/records?entity=Payment", "/api/accounting/reports/NotAReport"]) assert.equal((await f.request(path, undefined, f.cookie)).status, 400, path);
  assert.equal((await f.request("/api/accounting/documents", draft, f.cookie, { Origin: "https://untrusted.invalid" })).status, 403);
  assert.equal((await f.request("/api/accounting/documents", draft, f.cookie, { "X-Minute-Book": "" })).status, 403);
  assert.equal((await f.request("/api/accounting/connection/start", {}, f.cookie)).status, 423);
  const callback = await f.request("/api/accounting/oauth/callback?state=bad&code=bad&realmId=123", undefined, f.cookie);
  assert.equal(callback.status, 302);
  assert.equal(callback.headers.get("location"), "/#accounting?connection=failed");
  assert.equal(f.calls(), 0);
});

test("Synthetic owner OAuth, report reads and disconnect are audited without any financial request", async t => {
  const calls = [];
  const realm = "123456789";
  const json = value => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
  const f = await fixture(t, { accountingConnectionsEnabled: true, quickbooksClientId: "synthetic-client", quickbooksClientSecret: "synthetic-secret",
    accountingOrigin: "https://os.opentin.example", quickbooksTransport: async (input, init) => {
      const url = new URL(input); calls.push({ path: url.pathname, method: init.method || "GET" });
      if (url.pathname === "/oauth2/v1/tokens/bearer") return json({ access_token: "synthetic-access", refresh_token: "synthetic-refresh", token_type: "bearer", expires_in: 3600, x_refresh_token_expires_in: 8640000 });
      if (url.pathname.endsWith(`/companyinfo/${realm}`)) return json({ CompanyInfo: { CompanyName: "Synthetic API fixture company" } });
      if (url.pathname.endsWith("/preferences")) return json({ Preferences: { CurrencyPrefs: { HomeCurrency: { value: "CAD" } } } });
      if (url.pathname.includes("/reports/")) return json({ Header: { ReportName: "ProfitAndLoss", Currency: "CAD" }, Columns: { Column: [] }, Rows: {} });
      if (url.pathname.endsWith("/tokens/revoke")) return new Response(null, { status: 204 });
      throw new Error("Unexpected upstream request is blocked.");
    } });
  const started = await f.request("/api/accounting/connection/start", {}, f.cookie);
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const nonce = new URL(started.body.url).searchParams.get("state");
  const callback = await f.request(`/api/accounting/oauth/callback?${new URLSearchParams({ state: nonce, code: "synthetic-code", realmId: realm })}`, undefined, f.cookie);
  assert.equal(callback.status, 302);
  assert.equal(callback.headers.get("location"), "/#accounting?connection=connected");
  const state = await f.request("/api/accounting/state", undefined, f.cookie);
  assert.equal(state.body.connection.connected, true);
  assert.equal(state.body.connection.financialWritesEnabled, false);
  const report = await f.request("/api/accounting/reports/ProfitAndLoss?from=2026-10-01&to=2026-10-27&basis=Accrual", undefined, f.cookie);
  assert.equal(report.status, 200);
  assert.equal(report.body.Header.Currency, "CAD");
  assert.equal((await f.request("/api/accounting/documents/unknown/post", { revision: 1 }, f.cookie)).status, 423);
  const disconnected = await f.request("/api/accounting/connection/disconnect", {}, f.cookie);
  assert.equal(disconnected.status, 200);
  assert.equal(disconnected.body.connected, false);
  const audit = await f.request("/api/audit", undefined, f.cookie);
  const events = audit.body.events || audit.body;
  for (const action of ["accounting.connection.start", "accounting.connection.authorize", "accounting.connection.disconnect"]) assert.ok(events.some(event => event.action === action), action);
  for (const secret of ["synthetic-secret", "synthetic-access", "synthetic-refresh", "synthetic-code", nonce]) assert.equal(JSON.stringify(audit.body).includes(secret), false);
  assert.deepEqual(calls.filter(call => call.method !== "GET").map(call => call.path), ["/oauth2/v1/tokens/bearer", "/v2/oauth2/tokens/revoke"]);
});
