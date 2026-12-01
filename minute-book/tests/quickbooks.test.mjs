import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { openDatabase } from "../server/database.mjs";
import { createQuickBooks, initializeQuickBooks } from "../server/quickbooks.mjs";

const KEY = randomBytes(32).toString("base64");
const REALM = "123456789012345";
const USER = "synthetic-owner";
const json = (value, status = 200, headers = {}) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", ...headers } });
const token = (suffix = "one", expires = 3600) => ({ access_token: `synthetic-access-${suffix}`, refresh_token: `synthetic-refresh-${suffix}`, token_type: "bearer", expires_in: expires, x_refresh_token_expires_in: 8640000 });

async function fixture(t, extra = {}) {
  const databaseUrl = process.env.MINUTE_BOOK_TEST_DATABASE_URL;
  const namespace = `mbqbo_${randomBytes(10).toString("hex")}`;
  const database = await openDatabase({ databaseUrl, namespace });
  t.after(async () => {
    try { if (databaseUrl) await database.exec(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`); }
    finally { await database.close(); }
  });
  const requests = [];
  const transport = async (input, init) => {
    const url = new URL(input);
    requests.push({ url: url.toString(), ...init });
    assert.equal(init.redirect, "error");
    assert.ok(init.signal instanceof AbortSignal);
    if (url.pathname === "/oauth2/v1/tokens/bearer") return json(token());
    if (url.pathname.endsWith(`/companyinfo/${REALM}`)) return json({ CompanyInfo: { CompanyName: "Synthetic Canadian Company" } });
    if (url.pathname.endsWith("/preferences")) return json({ Preferences: { CurrencyPrefs: { HomeCurrency: { value: "CAD" } } } });
    if (url.pathname.endsWith("/tokens/revoke")) return new Response(null, { status: 204 });
    if (url.pathname.endsWith("/query")) return json({ QueryResponse: {} });
    if (url.pathname.includes("/reports/")) return json({ Header: { Currency: "CAD" }, Columns: { Column: [] }, Rows: {} });
    throw new Error("Unexpected synthetic endpoint");
  };
  const config = { database, settingsKey: KEY, clientId: "synthetic-client-id", clientSecret: "synthetic-client-secret", publicOrigin: "https://os.opentin.example", connectionsEnabled: true, transport, ...extra };
  const quickbooks = await createQuickBooks(config);
  async function connect(userId = USER) {
    const started = await quickbooks.start(userId);
    const state = new URL(started.url).searchParams.get("state");
    return quickbooks.callback({ userId, state, code: "synthetic-authorization-code", realmId: REALM });
  }
  return { database, databaseUrl, namespace, quickbooks, requests, transport, config, connect };
}

test("QuickBooks schema is idempotent and unconfigured runtime never reaches a transport", async t => {
  let calls = 0;
  const f = await fixture(t, { settingsKey: undefined, clientId: "", clientSecret: "", publicOrigin: undefined, connectionsEnabled: false, transport: async () => { calls++; throw new Error(); } });
  await initializeQuickBooks(f.database);
  const status = await f.quickbooks.status();
  assert.equal(status.configured, false);
  assert.equal(status.connected, false);
  assert.equal(status.connectionsEnabled, false);
  assert.equal(status.financialWritesEnabled, false);
  await assert.rejects(f.quickbooks.start(USER), { status: 423, code: "QBO_CONNECTIONS_DISABLED" });
  await assert.rejects(f.quickbooks.query("Account"), { status: 423 });
  await assert.rejects(f.quickbooks.create("Invoice", {}, "any"), { status: 423, code: "QBO_FINANCIAL_WRITES_DISABLED" });
  assert.equal((await f.quickbooks.disconnect()).connected, false);
  assert.equal(calls, 0);
});

test("configuration rejects hostile callback origins, environments and malformed persistent keys", async t => {
  const f = await fixture(t);
  for (const publicOrigin of ["http://evil.example", "https://example.com/path", "https://user:password@example.com", "https://example.com/?x=1", "https://example.com/#callback"]) {
    await assert.rejects(createQuickBooks({ ...f.config, publicOrigin }));
  }
  await assert.rejects(createQuickBooks({ ...f.config, environment: "other" }));
  await assert.rejects(createQuickBooks({ ...f.config, settingsKey: "temporary-key" }));
  await assert.rejects(createQuickBooks({ ...f.config, environment: "production", publicOrigin: "http://localhost:4359" }));
  const local = await createQuickBooks({ ...f.config, publicOrigin: "http://127.0.0.1:4359" });
  assert.equal(new URL((await local.start(USER)).url).searchParams.get("redirect_uri"), "http://127.0.0.1:4359/api/accounting/oauth/callback");
});

test("authorization uses accounting-only scope and persists only an encrypted, authenticated connection", async t => {
  const f = await fixture(t);
  const started = await f.quickbooks.start(USER);
  const url = new URL(started.url);
  assert.equal(url.origin + url.pathname, "https://appcenter.intuit.com/connect/oauth2");
  assert.equal(url.searchParams.get("scope"), "com.intuit.quickbooks.accounting");
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("redirect_uri"), "https://os.opentin.example/api/accounting/oauth/callback");
  const state = url.searchParams.get("state");
  const flow = await f.database.prepare("SELECT * FROM accounting_oauth_flows").get();
  assert.notEqual(flow.state_hash, state);
  assert.equal(flow.user_id, USER);
  const status = await f.quickbooks.callback({ userId: USER, state, code: "synthetic-code", realmId: REALM });
  assert.equal(status.connected, true);
  assert.equal(status.companyName, "Synthetic Canadian Company");
  assert.equal(status.companyCurrency, "CAD");
  assert.equal(status.realmId, REALM);
  assert.equal(JSON.stringify(status).includes("synthetic-access"), false);
  const row = await f.database.prepare("SELECT * FROM accounting_connection").get();
  assert.equal(JSON.stringify(row).includes("synthetic-"), false);
  assert.equal(JSON.stringify(row).includes(REALM), false);
  assert.equal((await f.database.prepare("SELECT * FROM accounting_oauth_flows").all()).length, 0);
  assert.match(f.requests[0].headers.Authorization, /^Basic /);
  assert.equal(new URLSearchParams(f.requests[0].body).get("redirect_uri"), "https://os.opentin.example/api/accounting/oauth/callback");
  const restarted = await createQuickBooks(f.config);
  assert.equal((await restarted.status()).connected, true);
  const wrongKey = await createQuickBooks({ ...f.config, settingsKey: randomBytes(32).toString("base64") });
  assert.equal((await wrongKey.status()).connected, false);
  assert.equal((await wrongKey.status()).needsReconnect, true);
  const changedClient = await createQuickBooks({ ...f.config, clientId: "other-client" });
  assert.equal((await changedClient.status()).needsReconnect, true);
});

test("OAuth state is user, environment and callback bound and one-use even after provider failure", async t => {
  const f = await fixture(t);
  const state = new URL((await f.quickbooks.start(USER)).url).searchParams.get("state");
  const args = { userId: USER, state, code: "synthetic-code", realmId: REALM };
  await assert.rejects(f.quickbooks.callback({ ...args, userId: "other-owner" }), { code: "QBO_INVALID_STATE" });
  const production = await createQuickBooks({ ...f.config, environment: "production" });
  await assert.rejects(production.callback(args), { code: "QBO_INVALID_STATE" });
  const differentOrigin = await createQuickBooks({ ...f.config, publicOrigin: "https://other.example" });
  await assert.rejects(differentOrigin.callback(args), { code: "QBO_INVALID_STATE" });
  assert.equal(f.requests.length, 0);
  const result = await Promise.allSettled([f.quickbooks.callback(args), f.quickbooks.callback(args)]);
  assert.equal(result.filter(value => value.status === "fulfilled").length, 1);
  assert.equal(result.filter(value => value.status === "rejected" && value.reason.code === "QBO_INVALID_STATE").length, 1);
  assert.equal(f.requests.filter(request => request.url.includes("tokens/bearer")).length, 1);

  const broken = await createQuickBooks({ ...f.config, transport: async () => json({ error: "invalid_grant", error_description: "NEVER EXPOSE THIS SECRET" }, 400) });
  const badState = new URL((await broken.start(USER)).url).searchParams.get("state");
  const badArgs = { ...args, state: badState };
  await assert.rejects(broken.callback(badArgs), error => error.code === "QBO_RECONNECT" && !error.message.includes("SECRET"));
  await assert.rejects(broken.callback(badArgs), { code: "QBO_INVALID_STATE" });
  assert.equal((await f.quickbooks.status()).connected, true);
});

test("expired or replaced OAuth requests cannot authorize a connection", async t => {
  const f = await fixture(t);
  const oldState = new URL((await f.quickbooks.start(USER)).url).searchParams.get("state");
  const newState = new URL((await f.quickbooks.start(USER)).url).searchParams.get("state");
  await assert.rejects(f.quickbooks.callback({ userId: USER, state: oldState, code: "synthetic", realmId: REALM }), { code: "QBO_INVALID_STATE" });
  await f.database.prepare("UPDATE accounting_oauth_flows SET expires_at = ?").run("2000-01-01T00:00:00.000Z");
  await assert.rejects(f.quickbooks.callback({ userId: USER, state: newState, code: "synthetic", realmId: REALM }), { code: "QBO_INVALID_STATE" });
  for (const args of [{ state: "bad" }, { state: newState, realmId: "../123" }, { state: newState, code: "with space" }]) {
    await assert.rejects(f.quickbooks.callback({ userId: USER, code: "synthetic", realmId: REALM, ...args }), { status: 400 });
  }
  assert.equal(f.requests.length, 0);
});

test("queries use fixed allowlists, exact date validation and explicit lookahead pagination", async t => {
  const f = await fixture(t);
  await f.connect();
  let query;
  const qbo = await createQuickBooks({ ...f.config, transport: async (input, init) => {
    const url = new URL(input);
    assert.equal(url.origin, "https://sandbox-quickbooks.api.intuit.com");
    query = url.searchParams.get("query");
    assert.equal(init.headers.Authorization, "Bearer synthetic-access-one");
    return json({ QueryResponse: { Invoice: [{ Id: "1" }, { Id: "2" }, { Id: "3" }] } });
  } });
  const page = await qbo.query("Invoice", { start: 3, limit: 2, from: "2026-01-01", to: "2026-01-31" });
  assert.equal(query, "SELECT * FROM Invoice WHERE TxnDate >= '2026-01-01' AND TxnDate <= '2026-01-31' STARTPOSITION 3 MAXRESULTS 3");
  assert.deepEqual(page, { items: [{ Id: "1" }, { Id: "2" }], hasMore: true, nextStart: 5 });
  assert.deepEqual(await f.quickbooks.query("Account"), { items: [], hasMore: false, nextStart: null });
  for (const [entity, params] of [["Payment", {}], ["Invoice WHERE Id = '1'", {}], ["Invoice", { start: "1" }], ["Invoice", { start: 0 }], ["Invoice", { limit: 101 }], ["Invoice", { unknown: true }], ["Invoice", { from: "2026-02-30" }], ["Invoice", { from: "2026-02-01", to: "2026-01-01" }], ["Account", { from: "2026-01-01" }]]) {
    await assert.rejects(qbo.query(entity, params), { status: 400 });
  }
});

test("direct reference reads are bounded, validate ID, active state and currency, and reject unknown records", async t => {
  const f = await fixture(t);
  await f.connect();
  let calls = 0;
  const record = { Id: "vendor-12", Active: true, CurrencyRef: { value: "CAD" }, DisplayName: "Synthetic Vendor" };
  const qbo = await createQuickBooks({ ...f.config, transport: async (input, init) => {
    calls++;
    assert.equal(new URL(input).href, `https://sandbox-quickbooks.api.intuit.com/v3/company/${REALM}/vendor/vendor-12`);
    assert.equal(init.headers.Authorization, "Bearer synthetic-access-one");
    return json({ Vendor: record });
  } });
  assert.deepEqual(await qbo.read("Vendor", "vendor-12"), record);
  assert.equal(calls, 1);
  for (const [entity, id] of [["Invoice", "1"], ["Vendor", "../1"], ["Vendor", "1?other=1"], ["Vendor", "%2F"], ["Vendor", ""], ["Vendor", 1]]) await assert.rejects(qbo.read(entity, id), { status: 400 });
  assert.equal(calls, 1);
  for (const value of [{ ...record, Id: "other" }, { ...record, Active: "true" }, { Id: record.Id }, { ...record, CurrencyRef: "CAD" }, { ...record, CurrencyRef: { value: "dollars" } }]) {
    const malformed = await createQuickBooks({ ...f.config, transport: async () => json({ Vendor: value }) });
    await assert.rejects(malformed.read("Vendor", record.Id), { status: 502, code: "QBO_INVALID_RESPONSE" });
  }
  const inactive = await createQuickBooks({ ...f.config, transport: async () => json({ Vendor: { ...record, Active: false, CurrencyRef: { value: "USD" } } }) });
  assert.equal((await inactive.read("Vendor", record.Id)).Active, false);
  for (const response of [() => new Response("Missing", { status: 404 }), () => json({ Fault: { Error: [{ code: "610", Message: "SECRET provider details" }] } }, 400)]) {
    const missing = await createQuickBooks({ ...f.config, transport: async () => response() });
    await assert.rejects(missing.read("Vendor", record.Id), error => error.status === 404 && error.code === "QBO_NOT_FOUND" && !error.message.includes("SECRET"));
  }
});

test("reports validate names, real calendar ranges and supported accounting bases", async t => {
  const f = await fixture(t);
  await f.connect();
  const report = await f.quickbooks.report("ProfitAndLoss", { from: "2026-01-01", to: "2026-07-05", basis: "Cash" });
  assert.deepEqual(report, { Header: { Currency: "CAD" }, Columns: { Column: [] }, Rows: {} });
  const request = new URL(f.requests.at(-1).url);
  assert.equal(request.pathname, `/v3/company/${REALM}/reports/ProfitAndLoss`);
  assert.equal(request.searchParams.get("accounting_method"), "Cash");
  const endpoints = { ProfitAndLoss: "ProfitAndLoss", BalanceSheet: "BalanceSheet", TrialBalance: "TrialBalance", CashFlow: "CashFlow", GeneralLedger: "GeneralLedger", APAgingSummary: "AgedPayables", ARAgingSummary: "AgedReceivables" };
  for (const [name, endpoint] of Object.entries(endpoints)) {
    await f.quickbooks.report(name, { from: "2026-01-01", to: "2026-01-31" });
    const requested = new URL(f.requests.at(-1).url);
    assert.equal(requested.pathname, `/v3/company/${REALM}/reports/${endpoint}`);
    if (name === "APAgingSummary" || name === "ARAgingSummary") {
      assert.equal(requested.searchParams.get("report_date"), "2026-01-31");
      assert.equal(requested.searchParams.get("aging_method"), "Report_Date");
      assert.equal(requested.searchParams.has("accounting_method"), false);
      assert.equal(requested.searchParams.has("start_date"), false);
    } else {
      assert.equal(requested.searchParams.get("start_date"), "2026-01-01");
      assert.equal(requested.searchParams.get("end_date"), "2026-01-31");
    }
  }
  for (const [name, params] of [["TaxFiling", {}], ["ProfitAndLoss", {}], ["ProfitAndLoss", { from: "2026-01-01", to: "2026-07-06" }], ["ProfitAndLoss", { from: "2026-02-29", to: "2026-03-01" }], ["ProfitAndLoss", { from: "2026-01-01", to: "2026-01-02", basis: "other" }], ["ProfitAndLoss", { from: "2026-01-01", to: "2026-01-02", extra: "yes" }]]) {
    await assert.rejects(f.quickbooks.report(name, params), { status: 400 });
  }
});

test("rotating refresh tokens are serialized across independent connector instances", async t => {
  let refreshes = 0;
  const f = await fixture(t);
  const transport = async (input, init) => {
    const url = new URL(input);
    if (url.pathname === "/oauth2/v1/tokens/bearer") {
      const body = new URLSearchParams(init.body);
      if (body.get("grant_type") === "authorization_code") return json(token("expired", 1));
      refreshes++;
      assert.equal(body.get("refresh_token"), "synthetic-refresh-expired");
      await new Promise(done => setTimeout(done, 10));
      return json(token("rotated"));
    }
    if (url.pathname.endsWith("/query")) {
      assert.equal(init.headers.Authorization, "Bearer synthetic-access-rotated");
      return json({ QueryResponse: {} });
    }
    return f.transport(input, init);
  };
  const first = await createQuickBooks({ ...f.config, transport });
  const otherDatabase = f.databaseUrl ? await openDatabase({ databaseUrl: f.databaseUrl, namespace: f.namespace }) : f.database;
  if (otherDatabase !== f.database) t.after(() => otherDatabase.close());
  const second = await createQuickBooks({ ...f.config, database: otherDatabase, transport });
  const state = new URL((await first.start(USER)).url).searchParams.get("state");
  await first.callback({ userId: USER, state, code: "synthetic", realmId: REALM });
  await Promise.all([first.query("Account"), second.query("Account"), first.query("TaxCode")]);
  assert.equal(refreshes, 1);
  const restarted = await createQuickBooks({ ...f.config, transport });
  await restarted.query("Vendor");
  assert.equal(refreshes, 1);
});

test("an unauthorized API response triggers one serialized refresh and no unbounded retry", async t => {
  const f = await fixture(t);
  await f.connect();
  let refreshes = 0;
  let reads = 0;
  const qbo = await createQuickBooks({ ...f.config, transport: async (input, init) => {
    const url = new URL(input);
    if (url.pathname.endsWith("tokens/bearer")) { refreshes++; return json(token("renewed")); }
    reads++;
    if (init.headers.Authorization === "Bearer synthetic-access-one") return new Response("Not authorized", { status: 401, headers: { "content-type": "text/html" } });
    return json({ QueryResponse: {} });
  } });
  await qbo.query("Account");
  assert.equal(refreshes, 1);
  assert.equal(reads, 2);
  const denied = await createQuickBooks({ ...f.config, transport: async input => new URL(input).pathname.endsWith("tokens/bearer") ? json(token("denied")) : json({ error: "not_authorized" }, 401) });
  await assert.rejects(denied.query("Account"), { code: "QBO_RECONNECT" });
  assert.equal((await denied.status()).needsReconnect, true);
  await assert.rejects(denied.query("Account"), { code: "QBO_RECONNECT" });
});

test("permanent refresh failures persist reconnect status without leaking tokens or provider details", async t => {
  const f = await fixture(t);
  const transport = async (input, init) => {
    if (new URL(input).pathname.endsWith("tokens/bearer")) {
      if (new URLSearchParams(init.body).get("grant_type") === "authorization_code") return json(token("expired", 1));
      return json({ error: "invalid_grant", error_description: "SECRET: synthetic-refresh-expired" }, 400);
    }
    return f.transport(input, init);
  };
  const qbo = await createQuickBooks({ ...f.config, transport });
  const state = new URL((await qbo.start(USER)).url).searchParams.get("state");
  await qbo.callback({ userId: USER, state, code: "synthetic", realmId: REALM });
  await assert.rejects(qbo.query("Account"), error => error.code === "QBO_RECONNECT" && !error.message.includes("SECRET"));
  assert.equal((await qbo.status()).needsReconnect, true);
  assert.equal((await qbo.status()).connected, false);
});

test("redirects, malformed provider data, excessive bodies and rate limits are handled safely", async t => {
  const f = await fixture(t);
  await f.connect();
  const responses = [
    () => new Response(null, { status: 302, headers: { location: "https://attacker.example" } }),
    () => new Response("not-json", { headers: { "content-type": "application/json" } }),
    () => json({ QueryResponse: { Account: [{ Name: "no id" }] } }),
    () => json({ QueryResponse: { Account: "not an array" } }),
    () => json({ QueryResponse: {} }, 200, { "content-length": "999999999" }),
    () => json({ QueryResponse: { Account: [{ Id: "1", Name: "x".repeat(2 * 1024 * 1024) }] } }),
    () => json({ error: "too_many_requests", error_description: "SECRET" }, 429, { "retry-after": "120" }),
    () => { throw new Error("SECRET access token provider error"); }
  ];
  for (let index = 0; index < responses.length; index++) {
    const qbo = await createQuickBooks({ ...f.config, transport: async () => responses[index]() });
    await assert.rejects(qbo.query("Account"), error => {
      assert.equal(error.message.includes("SECRET"), false);
      if (index === 6) { assert.equal(error.status, 429); assert.equal(error.retryAfter, 120); }
      else assert.equal(error.status, 502);
      return true;
    });
  }
  const invalidReport = await createQuickBooks({ ...f.config, transport: async () => json({ Header: {}, Columns: [], Rows: {} }) });
  await assert.rejects(invalidReport.report("TrialBalance", { from: "2026-01-01", to: "2026-01-31" }), { code: "QBO_INVALID_RESPONSE" });
  const htmlRateLimit = await createQuickBooks({ ...f.config, transport: async () => new Response("Please wait", { status: 429, headers: { "content-type": "text/html", "retry-after": "9000" } }) });
  await assert.rejects(htmlRateLimit.query("Account"), { status: 429, code: "QBO_RATE_LIMIT", retryAfter: 3600 });
});

test("financial create is disabled before validation or transport; synthetic enabled creates preserve request identity", async t => {
  const f = await fixture(t);
  await f.connect();
  const before = f.requests.length;
  await assert.rejects(f.quickbooks.create("Untrusted", null, null), { status: 423, code: "QBO_FINANCIAL_WRITES_DISABLED" });
  assert.equal(f.requests.length, before);
  let creates = 0;
  const qbo = await createQuickBooks({ ...f.config, financialWritesEnabled: true, transport: async (input, init) => {
    const url = new URL(input);
    assert.equal(url.pathname, `/v3/company/${REALM}/invoice`);
    assert.equal(url.searchParams.get("requestid"), "synthetic-intent-001");
    assert.equal(init.method, "POST");
    assert.deepEqual(JSON.parse(init.body), { TxnDate: "2026-10-27", CurrencyRef: { value: "CAD" }, Line: [] });
    creates++;
    return json({ Invoice: { Id: "synthetic-created-invoice", TotalAmt: 0 } });
  } });
  const payload = { TxnDate: "2026-10-27", CurrencyRef: { value: "CAD" }, Line: [] };
  const created = await qbo.create("Invoice", payload, "synthetic-intent-001", { realmId: REALM });
  assert.equal(created.id, "synthetic-created-invoice");
  assert.equal(creates, 1);
  await assert.rejects(qbo.create("Invoice", payload, "synthetic-intent-001", { realmId: "987654321" }), { status: 409, code: "QBO_COMPANY_CHANGED" });
  await assert.rejects(qbo.create("Invoice", payload, "synthetic-intent-001", { realmId: REALM, environment: "production" }), { status: 409, code: "QBO_COMPANY_CHANGED" });
  assert.equal(creates, 1);
  for (const [entity, body, id] of [["Payment", payload, "id"], ["Item", payload, "id"], ["Invoice", { Id: "existing" }, "id"], ["Invoice", { sparse: true }, "id"], ["Invoice", payload, "bad/key"], ["Invoice", payload, "x".repeat(51)]]) {
    await assert.rejects(qbo.create(entity, body, id), { status: 400 });
  }
  assert.equal(creates, 1);
  const lostResponse = await createQuickBooks({ ...f.config, financialWritesEnabled: true, transport: async () => { throw new Error("synthetic dropped response"); } });
  await assert.rejects(lostResponse.create("Invoice", payload, "synthetic-intent-002"), { uncertain: true, code: "QBO_UNAVAILABLE" });
});

test("upstream timeout is bounded, cancels the request and marks synthetic write outcome uncertain", async t => {
  const f = await fixture(t);
  await f.connect();
  let signal;
  let calls = 0;
  const qbo = await createQuickBooks({ ...f.config, financialWritesEnabled: true, transport: async (_input, init) => {
    calls++;
    signal = init.signal;
    return new Promise(() => {});
  } });
  const started = Date.now();
  await assert.rejects(qbo.create("Invoice", {}, "synthetic-timeout"), { status: 504, code: "QBO_TIMEOUT", uncertain: true });
  assert.ok(Date.now() - started < 12000);
  assert.equal(signal.aborted, true);
  assert.equal(calls, 1);
});

test("disconnect clears local authority and pending flows even if provider revocation fails", async t => {
  const f = await fixture(t);
  await f.connect();
  await f.quickbooks.start(USER);
  const qbo = await createQuickBooks({ ...f.config, transport: async (input, init) => {
    assert.equal(new URL(input).href, "https://developer.api.intuit.com/v2/oauth2/tokens/revoke");
    assert.equal(JSON.parse(init.body).token, "synthetic-refresh-one");
    throw new Error("synthetic provider offline");
  } });
  const status = await qbo.disconnect();
  assert.equal(status.connected, false);
  assert.match(status.reason, /not confirmed/);
  assert.equal((await f.database.prepare("SELECT encrypted_settings FROM accounting_connection").get()).encrypted_settings, "");
  assert.equal((await f.database.prepare("SELECT * FROM accounting_oauth_flows").all()).length, 0);
  await assert.rejects(qbo.query("Account"), { code: "QBO_RECONNECT" });
});
