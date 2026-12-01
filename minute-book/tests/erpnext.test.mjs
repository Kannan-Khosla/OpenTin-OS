import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { openDatabase } from "../server/database.mjs";
const module = await import("../server/erpnext.mjs").catch(error => {
  if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
  return {};
});
const { createERPNext, initializeERPNext } = module;
const COMPANY = "Société synthétique — CA";
const USER = "synthetic-owner";
const company = { name: COMPANY, company_name: COMPANY, default_currency: "CAD", default_receivable_account: "Receivable - SYN", default_payable_account: "Payable - SYN", default_income_account: "Sales - SYN", default_expense_account: "Expense - SYN", cost_center: "Main - SYN", secret_field: "must-not-escape" };
const json = (value, status = 200, headers = {}) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", ...headers } });

test("failed ERPNext identity and currency reverification invalidate previous authority", async t => {
  for (const failure of ["identity", "currency"]) await t.test(failure, async t => {
    const f = await fixture(t);
    let invalid = false;
    const peer = await createERPNext({ ...f.config, transport: async (input, init) => {
      const url = new URL(input);
      if (invalid && failure === "identity" && url.pathname.endsWith("get_logged_user")) return json({ error: "Synthetic expired key" }, 401);
      if (invalid && failure === "currency" && url.pathname.includes("/Company/")) return json({ data: { ...company, default_currency: "USD" } });
      return f.transport(input, init);
    } });
    await peer.start(USER);
    invalid = true;
    await assert.rejects(peer.start(USER));
    const status = await peer.status();
    assert.equal(status.connected, false);
    assert.equal(status.needsReconnect, true);
    await assert.rejects(peer.query("Account"), error => error.status === 409);
  });
});

test("failed reverification cannot invalidate a newer successful connection", async t => {
  const f = await fixture(t);
  await f.connect();
  let entered;
  const pending = new Promise(resolve => { entered = resolve; });
  let release;
  const response = new Promise(resolve => { release = resolve; });
  const stale = await createERPNext({ ...f.config, transport: async () => { entered(); return response; } });
  const failed = stale.start(USER);
  await pending;
  const newer = f.connect();
  release(json({ error: "Synthetic failed verification" }, 401));
  await assert.rejects(failed);
  await newer;
  assert.equal((await f.erpnext.status()).connected, true);
  assert.equal((await f.erpnext.status()).needsReconnect, false);
});

test("disconnect serializes behind an in-flight ERPNext verification on every database", async t => {
  const f = await fixture(t);
  await f.connect();
  let entered, release;
  const pending = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const peer = await createERPNext({ ...f.config, transport: async (input, init) => {
    if (new URL(input).pathname.endsWith("get_logged_user")) { entered(); await gate; }
    return f.transport(input, init);
  } });
  const verifying = peer.start(USER);
  await pending;
  let returned = false;
  const disconnecting = f.erpnext.disconnect().then(value => { returned = true; return value; });
  try {
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(returned, false, "Disconnect must participate in the same database mutation lock as verification");
  } finally { release(); await verifying; await disconnecting; }
  assert.equal((await f.erpnext.status()).connected, false);
});
async function fixture(t, extra = {}) {
  assert.equal(typeof createERPNext, "function", "ERPNext connector factory must exist");
  const databaseUrl = process.env.MINUTE_BOOK_TEST_DATABASE_URL;
  const namespace = `mberp_${randomBytes(10).toString("hex")}`;
  const database = await openDatabase({ databaseUrl, namespace });
  t.after(async () => {
    try { if (databaseUrl) await database.exec(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`); }
    finally { await database.close(); }
  });
  const requests = [];
  const transport = async (input, init) => {
    const url = new URL(input);
    requests.push({ url, ...init });
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(init.headers.Authorization, "token synthetic-key:synthetic-secret");
    if (url.pathname === "/api/method/frappe.auth.get_logged_user") return json({ message: "synthetic-erp-user" });
    if (url.pathname === `/api/resource/Company/${encodeURIComponent(COMPANY)}`) return json({ data: company });
    throw new Error("Unexpected synthetic endpoint");
  };
  const config = { database, baseUrl: "https://erp.synthetic.example", company: COMPANY, apiKey: "synthetic-key", apiSecret: "synthetic-secret", connectionsEnabled: true, transport, ...extra };
  const erpnext = await createERPNext(config);
  const connect = () => erpnext.start(USER);
  return { database, config, transport, requests, erpnext, connect };
}

test("ERPNext has an additive schema and disconnected metadata without reaching a provider", async t => {
  assert.equal(typeof initializeERPNext, "function", "ERPNext schema initializer must exist");
  const f = await fixture(t, { baseUrl: "", company: "", apiKey: "", apiSecret: "", connectionsEnabled: false });
  await initializeERPNext(f.database);
  const status = await f.erpnext.status();
  assert.equal(f.erpnext.provider, "erpnext");
  assert.equal(f.erpnext.label, "ERPNext");
  assert.equal(f.erpnext.externalUrl, "");
  assert.equal(status.configured, false);
  assert.equal(status.connected, false);
  assert.equal(status.needsReconnect, false);
  assert.equal(status.financialWritesEnabled, false);
  assert.equal(status.capabilities.connectionMode, "server_token");
  assert.deepEqual(status.capabilities.reportBases, ["Accrual"]);
  assert.equal(status.capabilities.recordLabels?.Purchase, "Paid purchase invoices");
  await assert.rejects(f.erpnext.start(USER), { status: 423 });
  await assert.rejects(f.erpnext.query("Account"), { status: 423 });
  await assert.rejects(f.erpnext.create("Anything", null), { status: 423, code: "ERPNEXT_FINANCIAL_WRITES_DISABLED" });
  assert.equal((await f.erpnext.disconnect()).connected, false);
  assert.equal(f.requests.length, 0);
});

test("configuration accepts only complete server credentials and exact safe origins", async t => {
  const f = await fixture(t);
  for (const override of [
    { baseUrl: "http://evil.example" }, { baseUrl: "https://user:pass@erp.example" }, { baseUrl: "https://erp.example/path" }, { baseUrl: "https://erp.example?x=1" }, { baseUrl: "https://erp.example#x" }, { baseUrl: " https://erp.example" }, { baseUrl: "https://erp.example\\other" },
    { baseUrl: "http://localhost:8000" }, { baseUrl: "http://127.1:8000" }, { baseUrl: "http://2130706433" }, { baseUrl: "http://127.0.0.1:8000", environment: "production" },
    { apiKey: "" }, { apiSecret: "" }, { company: "" }, { baseUrl: "" }, { apiKey: "bad:key" }, { apiSecret: "bad secret" }, { apiKey: "bad\u0085key" },
    { company: "x".repeat(141) }, { company: "bad\nname" }, { environment: "other" }, { connectionsEnabled: "true" }, { transport: null }
  ]) await assert.rejects(createERPNext({ ...f.config, ...override }), `must reject ${JSON.stringify(override)}`);
  for (const baseUrl of ["http://127.0.0.1:8000", "http://[::1]:8000", "https://erp.example/"]) {
    assert.equal((await createERPNext({ ...f.config, baseUrl })).externalUrl, new URL(baseUrl).origin);
  }
  assert.equal(f.requests.length, 0);
});

test("verified connection authority survives restart, contains no secrets and binds the full configuration", async t => {
  const f = await fixture(t);
  assert.equal((await f.erpnext.status()).connected, false);
  let started;
  await assert.doesNotReject(async () => { started = await f.connect(); });
  assert.deepEqual(started, { connected: true });
  const status = await f.erpnext.status();
  assert.equal(status.connected, true);
  assert.equal(status.companyName, COMPANY);
  assert.equal(status.companyCurrency, "CAD");
  assert.equal(status.companyDefaults.default_expense_account, "Expense - SYN");
  assert.equal(status.companyDefaults.secret_field, undefined);
  assert.ok(status.realmId);
  assert.equal(f.requests.length, 2);
  const row = await f.database.prepare("SELECT * FROM erpnext_connection").get();
  for (const value of ["synthetic-key", "synthetic-secret", "must-not-escape"]) assert.equal(JSON.stringify(row).includes(value), false);
  assert.equal((await createERPNext(f.config).then(c => c.status())).connected, true);
  assert.equal(f.requests.length, 2, "status and restart must be offline");
  for (const override of [{ apiKey: "changed" }, { apiSecret: "changed" }, { company: "Other company" }, { baseUrl: "https://other.example" }, { environment: "production" }]) {
    const changed = await createERPNext({ ...f.config, ...override });
    const next = await changed.status();
    assert.equal(next.connected, false);
    assert.equal(next.needsReconnect, true);
    await assert.rejects(changed.query("Account"), { status: 409 });
  }
  const disabled = await createERPNext({ ...f.config, connectionsEnabled: false });
  assert.equal((await disabled.status()).connected, false);
  await assert.rejects(disabled.query("Account"), { status: 423 });
  const before = f.requests.length;
  assert.equal((await f.erpnext.disconnect()).connected, false);
  assert.equal(f.requests.length, before, "disconnect must only clear local authority");
  assert.equal((await f.database.prepare("SELECT * FROM erpnext_connection").all()).length, 0);
  await assert.rejects(f.erpnext.query("Account"), { status: 409 });
});

test("verification rejects anonymous users, wrong companies and non-CAD before saving authority", async t => {
  const f = await fixture(t);
  for (const user of ["", null, "bad\nowner", "x".repeat(201)]) await assert.rejects(f.erpnext.start(user), { status: 400 });
  assert.equal(f.requests.length, 0);
  for (const override of [
    { loggedUser: "Guest" }, { loggedUser: null }, { loggedUser: {} }, { loggedUser: "Guest " }, { loggedUser: "bad\nuser" },
    { company: { ...company, name: "Other company" } }, { company: { ...company, default_currency: "USD" } }, { company: {} }
  ]) {
    const broken = await createERPNext({ ...f.config, transport: async input => new URL(input).pathname.includes("get_logged_user") ? json({ message: Object.hasOwn(override, "loggedUser") ? override.loggedUser : "synthetic-user" }) : json({ data: override.company || company }) });
    await assert.rejects(broken.start(USER), error => [409, 422, 502].includes(error.status));
    assert.equal((await broken.status()).connected, false);
  }
});

test("transport rejects redirects, malformed bodies, provider errors and oversized data without leaking upstream details", async t => {
  const f = await fixture(t);
  const cases = [
    [() => new Response(null, { status: 302, headers: { location: "https://attacker.example" } }), 502, "ERPNEXT_INVALID_RESPONSE"],
    [() => ({ status: 200, redirected: true }), 502, "ERPNEXT_INVALID_RESPONSE"],
    [() => ({ status: 200, url: "https://attacker.example/api/method/frappe.auth.get_logged_user" }), 502, "ERPNEXT_INVALID_RESPONSE"],
    [() => new Response("not json", { headers: { "content-type": "application/json" } }), 502, "ERPNEXT_INVALID_RESPONSE"],
    [() => new Response("{}", { headers: { "content-type": "text/html" } }), 502, "ERPNEXT_INVALID_RESPONSE"],
    [() => json([]), 502, "ERPNEXT_INVALID_RESPONSE"],
    [() => json({ message: "synthetic", exception: "SECRET traceback" }), 422, "ERPNEXT_PROVIDER_ERROR"],
    [() => json({ message: "synthetic" }, 500), 502, "ERPNEXT_PROVIDER_ERROR"],
    [() => json({ exc: "SECRET traceback" }, 403), 403, "ERPNEXT_PERMISSION"],
    [() => json({ exc: "SECRET traceback" }, 401), 409, "ERPNEXT_RECONNECT"],
    [() => json({}, 404), 404, "ERPNEXT_NOT_FOUND"],
    [() => json({}, 429, { "retry-after": "999999" }), 429, "ERPNEXT_RATE_LIMIT"],
    [() => json({}, 200, { "content-length": "2097153" }), 502, "ERPNEXT_INVALID_RESPONSE"],
    [() => new Response(JSON.stringify({ message: "x".repeat(2097152) }), { headers: { "content-type": "application/json" } }), 502, "ERPNEXT_INVALID_RESPONSE"],
    [() => { throw new Error("SECRET network credentials"); }, 502, "ERPNEXT_UNAVAILABLE"]
  ];
  for (const [response, status, code] of cases) {
    const c = await createERPNext({ ...f.config, transport: async () => response() });
    await assert.rejects(c.start(USER), error => error.status === status && error.code === code && !error.message.includes("SECRET"));
  }
  const limited = await createERPNext({ ...f.config, transport: async () => json({}, 429, { "retry-after": "999999" }) });
  await assert.rejects(limited.start(USER), { retryAfter: 3600 });
});

test("provider request timeout is bounded and aborts a transport that never settles", async t => {
  const f = await fixture(t);
  let signal;
  const c = await createERPNext({ ...f.config, transport: async (_input, init) => { signal = init.signal; return new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error("synthetic slow transport")), 11000); signal.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("synthetic abort")); }, { once: true }); }); } });
  const started = Date.now();
  let timer;
  const result = await Promise.race([c.start(USER).catch(error => error), new Promise(resolve => { timer = setTimeout(() => resolve({ status: "still waiting" }), 11000); })]);
  clearTimeout(timer);
  assert.equal(result.status, 504);
  assert.equal(result.code, "ERPNEXT_TIMEOUT");
  assert.ok(Date.now() - started < 12000);
  assert.equal(signal.aborted, true);
});

const account = (name = "Sales — café / GST - SYN") => ({ name, account_name: name, company: COMPANY, root_type: "Income", account_type: "Income Account", account_currency: "CAD", is_group: 0, disabled: 0 });
const item = { name: "Service — café / unité", item_code: "Service — café / unité", item_name: "Synthetic service", disabled: 0, is_stock_item: 0, stock_uom: "Unit", is_purchase_item: 1, is_sales_item: 1, item_defaults: [{ company: COMPANY, expense_account: "Expense - SYN", income_account: "Sales - SYN", buying_cost_center: "Main - SYN", selling_cost_center: "Main - SYN", secret: "omit" }, { company: "Other company", expense_account: "Other expense" }] };
const taxes = [{ charge_type: "On Net Total", account_head: "GST - SYN", description: "Synthetic GST", rate: 5, row_id: "", category: "Total", add_deduct_tax: "Add", included_in_print_rate: 0, secret: "omit" }];

test("reference reads encode native names and retain only safe company-scoped accounting details", async t => {
  const f = await fixture(t);
  await f.connect();
  const records = new Map([
    ["Account", account()], ["Item", item],
    ["Supplier", { name: "Fournisseur / café", supplier_name: "Synthetic Supplier", disabled: 0, default_currency: "CAD" }],
    ["Customer", { name: "Client / café", customer_name: "Synthetic Customer", disabled: 0, default_currency: "" }],
    ["Purchase Taxes and Charges Template", { name: "GST / 5%", company: COMPANY, disabled: 0, taxes }],
    ["Sales Taxes and Charges Template", { name: "GST / 5%", company: COMPANY, disabled: 0, taxes }]
  ]);
  const requests = [];
  const c = await createERPNext({ ...f.config, transport: async (input, init) => {
    const url = new URL(input);
    requests.push(url);
    assert.equal(init.method, "GET");
    assert.equal(url.origin, f.erpnext.externalUrl);
    const [, , , doctype, id] = url.pathname.split("/");
    const row = records.get(decodeURIComponent(doctype));
    assert.equal(decodeURIComponent(id), row.name);
    return json({ data: { ...row, secret_field: "must-not-escape" } });
  } });
  assert.equal(typeof c.read, "function", "read must implement the shared connector interface");
  const acc = await c.read("Account", account().name);
  assert.equal(acc.Id, account().name);
  assert.equal(acc.Active, true);
  assert.equal(acc.AccountType, "Income");
  assert.equal(acc.CurrencyRef.value, "CAD");
  assert.equal(acc.Native.company, COMPANY);
  const service = await c.read("Item", item.name);
  assert.equal(service.Type, "Service");
  assert.equal(service.Native.stock_uom, "Unit");
  assert.equal(service.Native.is_purchase_item, 1);
  assert.equal(service.Native.item_defaults.length, 1);
  assert.equal(service.Native.item_defaults[0].secret, undefined);
  assert.equal((await c.read("Vendor", "Fournisseur / café")).DisplayName, "Synthetic Supplier");
  assert.equal((await c.read("Customer", "Client / café")).CurrencyRef.value, "CAD");
  for (const prefix of ["purchase", "sales"]) {
    const tax = await c.read("TaxCode", `${prefix}:GST / 5%`);
    assert.equal(tax.Id, `${prefix}:GST / 5%`);
    assert.equal(tax.Native.doctype, `${prefix === "purchase" ? "Purchase" : "Sales"} Taxes and Charges Template`);
    assert.equal(tax.Native.taxes[0].rate, 5);
    assert.equal(tax.Native.taxes[0].secret, undefined);
    assert.equal(JSON.stringify(tax).includes("must-not-escape"), false);
  }
  const before = requests.length;
  for (const [entity, id] of [["Invoice", "1"], ["Account", ""], ["Account", "x".repeat(141)], ["Account", ".."], ["Account", "bad\nname"], ["TaxCode", "GST / 5%"], ["TaxCode", "other:GST"]]) await assert.rejects(c.read(entity, id), { status: 400 });
  assert.equal(requests.length, before);
});

test("unsafe references and cross-company or foreign-currency details fail closed", async t => {
  const f = await fixture(t);
  await f.connect();
  assert.equal(typeof f.erpnext.read, "function");
  for (const [entity, row] of [
    ["Account", { ...account(), company: "Other" }], ["Account", { ...account(), disabled: 1 }], ["Account", { ...account(), is_group: 1 }], ["Account", { ...account(), account_currency: "USD" }],
    ["Item", { ...item, is_stock_item: 1 }], ["Item", { ...item, disabled: 1 }],
    ["Vendor", { name: "Supplier", disabled: 0, default_currency: "USD" }],
    ["TaxCode", { name: "GST", company: "Other", disabled: 0, taxes }]
  ]) {
    const c = await createERPNext({ ...f.config, transport: async () => json({ data: row }) });
    await assert.rejects(c.read(entity, entity === "TaxCode" ? `sales:${row.name}` : row.name), { status: 422 });
  }
  for (const row of [{}, { ...account(), name: "Other" }, { ...account(), is_group: "no" }, { ...account(), disabled: undefined }]) {
    const c = await createERPNext({ ...f.config, transport: async () => json({ data: row }) });
    await assert.rejects(c.read("Account", account().name), { status: 502 });
  }
});

test("record queries scope company and submitted native types, with deterministic lookahead pagination", async t => {
  const f = await fixture(t);
  await f.connect();
  const requests = [];
  const financials = { Purchase: ["Purchase Invoice", { is_paid: 1, is_return: 0 }], Bill: ["Purchase Invoice", { is_paid: 0, is_return: 0 }], Invoice: ["Sales Invoice", { is_pos: 0, is_return: 0 }], SalesReceipt: ["Sales Invoice", { is_pos: 1, is_return: 0 }], RefundReceipt: ["Sales Invoice", { is_pos: 1, is_return: 1 }], CreditMemo: ["Sales Invoice", { is_pos: 0, is_return: 1 }], JournalEntry: ["Journal Entry", {}] };
  let rows;
  const c = await createERPNext({ ...f.config, transport: async input => {
    const url = new URL(input);
    requests.push(url);
    return json({ data: rows });
  } });
  for (const [entity, [doctype, classification]] of Object.entries(financials)) {
    rows = ["A", "B", "C"].map(name => ({ name, company: COMPANY, docstatus: 1, currency: "CAD", posting_date: "2026-01-20", grand_total: 105, outstanding_amount: 20, total_debit: 105, ...classification }));
    let page;
    await assert.doesNotReject(async () => { page = await c.query(entity, { start: 3, limit: 2, from: "2026-01-01", to: "2026-01-31" }); });
    assert.equal(page?.items?.length, 2, "financial queries must return normalized rows");
    assert.equal(page.hasMore, true);
    assert.equal(page.nextStart, 5);
    assert.equal(page.items[0].Id, "A");
    assert.equal(page.items[0].TxnDate, "2026-01-20");
    assert.equal(page.items[0].TotalAmt, 105);
    assert.equal(page.items[0].CurrencyRef.value, "CAD");
    const url = requests.at(-1);
    assert.equal(decodeURIComponent(url.pathname), `/api/resource/${doctype}`);
    assert.equal(url.searchParams.get("limit_start"), "2");
    assert.equal(url.searchParams.get("limit_page_length"), "3");
    assert.equal(url.searchParams.get("order_by"), "posting_date desc, name desc");
    const filters = JSON.parse(url.searchParams.get("filters"));
    for (const clause of [["company", "=", COMPANY], ["docstatus", "=", 1], ["posting_date", ">=", "2026-01-01"], ["posting_date", "<=", "2026-01-31"], ...Object.entries(classification).map(([key,value]) => [key,"=",value])]) assert.ok(filters.some(value => JSON.stringify(value) === JSON.stringify(clause)), JSON.stringify(clause));
  }
  rows = [];
  assert.deepEqual(await c.query("Account"), { items: [], hasMore: false, nextStart: null });
  const before = requests.length;
  for (const [entity, values] of [["Payment", {}], ["Invoice", { start: "1" }], ["Invoice", { start: 0 }], ["Invoice", { limit: 101 }], ["Invoice", { unknown: true }], ["Invoice", { from: "2026-02-30" }], ["Invoice", { from: "2026-02-01", to: "2026-01-01" }], ["Account", { from: "2026-01-01" }]]) await assert.rejects(c.query(entity, values), { status: 400 });
  assert.equal(requests.length, before);
  for (const override of [{ company: "Other" }, { docstatus: 0 }, { currency: "USD" }, { grand_total: null }, { is_pos: 1 }, { posting_date: "2026-02-30" }]) {
    rows = [{ name: "A", company: COMPANY, docstatus: 1, currency: "CAD", posting_date: "2026-01-20", grand_total: 105, outstanding_amount: 20, is_pos: 0, is_return: 0, ...override }];
    await assert.rejects(c.query("Invoice"), { status: 502 });
  }
});

test("tax catalog keeps purchase and sales template identities distinct and hydrates native details", async t => {
  const f = await fixture(t);
  await f.connect();
  const c = await createERPNext({ ...f.config, transport: async input => {
    const url = new URL(input);
    const [, , , type, id] = url.pathname.split("/");
    const doctype = decodeURIComponent(type);
    assert.ok(["Purchase Taxes and Charges Template", "Sales Taxes and Charges Template"].includes(doctype));
    if (id) return json({ data: { name: decodeURIComponent(id), company: COMPANY, disabled: 0, taxes } });
    assert.ok(JSON.parse(url.searchParams.get("filters")).some(clause => clause[0] === "company" && clause[2] === COMPANY));
    const all = ["GST", "VAT"].map(name => ({ name, company: COMPANY, disabled: 0 }));
    return json({ data: all.slice(Number(url.searchParams.get("limit_start")), Number(url.searchParams.get("limit_start")) + Number(url.searchParams.get("limit_page_length"))) });
  } });
  let first;
  await assert.doesNotReject(async () => { first = await c.query("TaxCode", { limit: 2 }); });
  assert.equal(first?.items?.length, 2, "tax catalog returns purchase templates first");
  assert.deepEqual(first.items.map(row => row.Id), ["purchase:GST", "purchase:VAT"]);
  assert.equal(first.nextStart, 3);
  assert.equal(first.items[0].Native.taxes[0].account_head, "GST - SYN");
  const second = await c.query("TaxCode", { start: 3, limit: 2 });
  assert.deepEqual(second.items.map(row => row.Id), ["sales:GST", "sales:VAT"]);
  assert.equal(second.hasMore, false);
  assert.equal(second.nextStart, null);
});

test("seven fixed reports use read-only RPC, company filters and native fiscal-year metadata", async t => {
  const f = await fixture(t);
  await f.connect();
  const requests = [];
  const c = await createERPNext({ ...f.config, transport: async (input, init) => {
    const url = new URL(input);
    requests.push(url);
    assert.equal(init.method, "GET");
    assert.equal(init.body, undefined);
    if (decodeURIComponent(url.pathname) === "/api/resource/Fiscal Year") return json({ data: [{ name: "FY 2026", year_start_date: "2026-01-01", year_end_date: "2026-12-31" }] });
    if (decodeURIComponent(url.pathname) === "/api/resource/Fiscal Year/FY 2026") return json({ data: { name: "FY 2026", year_start_date: "2026-01-01", year_end_date: "2026-12-31", disabled: 0, companies: [{ company: COMPANY }] } });
    assert.equal(url.pathname, "/api/method/frappe.desk.query_report.run");
    return json({ message: { columns: [{ fieldname: "account", label: "Account", fieldtype: "Link" }, { fieldname: "amount", label: "Amount", fieldtype: "Currency" }], result: [{ account: "Sales - SYN", amount: 105, company: COMPANY }, { account: "Unknown", amount: null }] } });
  } });
  assert.equal(typeof c.report, "function", "report must implement the shared connector interface");
  const reports = { ProfitAndLoss: "Profit and Loss Statement", BalanceSheet: "Balance Sheet", TrialBalance: "Trial Balance", CashFlow: "Cash Flow", GeneralLedger: "General Ledger", APAgingSummary: "Accounts Payable Summary", ARAgingSummary: "Accounts Receivable Summary" };
  for (const [name, nativeName] of Object.entries(reports)) {
    const result = await c.report(name, { from: "2026-01-01", to: "2026-01-31" });
    assert.equal(result.Header.ReportName, name);
    assert.equal(result.Header.Currency, "CAD");
    assert.equal(result.Header.ReportBasis, "Accrual");
    assert.equal(result.Columns.Column[0].ColTitle, "Account");
    assert.deepEqual(result.Rows.Row[0].ColData.map(value => value.value), ["Sales - SYN", "105"]);
    assert.equal(result.Rows.Row[1].ColData[1].value, "", "unknown values stay blank, never zero");
    assert.equal(result.partial, false);
    assert.equal(result.status, "complete");
    const url = requests.at(-1);
    assert.equal(url.searchParams.get("report_name"), nativeName);
    assert.equal(url.searchParams.get("ignore_prepared_report"), "1", "read-only synchronous report execution cannot enqueue a prepared report");
    const filters = JSON.parse(url.searchParams.get("filters"));
    assert.equal(filters.company, COMPANY);
    assert.equal(filters.presentation_currency, "CAD");
    assert.equal(filters.docstatus, 1);
    assert.equal(filters.show_cancelled_entries, 0);
    if (["ProfitAndLoss", "BalanceSheet", "CashFlow"].includes(name)) {
      assert.equal(filters.filter_based_on, "Date Range");
      assert.equal(filters.period_start_date, "2026-01-01");
      assert.equal(filters.period_end_date, "2026-01-31");
      assert.equal(filters.periodicity, "Monthly");
    } else if (name.endsWith("AgingSummary")) {
      assert.equal(filters.report_date, "2026-01-31");
      assert.equal(filters.ageing_based_on, "Due Date");
      assert.equal(filters.range, "30, 60, 90, 120");
    } else {
      assert.equal(filters.from_date, "2026-01-01");
      assert.equal(filters.to_date, "2026-01-31");
      if (name === "TrialBalance") assert.equal(filters.fiscal_year, "FY 2026");
    }
  }
  const before = requests.length;
  for (const [name, options] of [["Custom SQL", {}], ["ProfitAndLoss", {}], ["ProfitAndLoss", { from: "2026-02-30", to: "2026-03-01" }], ["GeneralLedger", { from: "2026-01-01", to: "2026-07-06" }], ["GeneralLedger", { from: "2026-01-01", to: "2026-01-02", basis: "Cash" }], ["GeneralLedger", { from: "2026-01-01", to: "2026-01-02", company: "Other" }]]) await assert.rejects(c.report(name, options), { status: 400 });
  assert.equal(requests.length, before);
});

test("reports distinguish empty, pending, unavailable, partial and malformed responses", async t => {
  const f = await fixture(t);
  await f.connect();
  assert.equal(typeof f.erpnext.report, "function");
  const values = { from: "2026-01-01", to: "2026-01-31" };
  const columns = [{ fieldname: "amount", label: "Amount", fieldtype: "Currency" }];
  for (const [message, expectedStatus, partial] of [
    [{ columns, result: [] }, "empty", false],
    [{ prepared_report: true, doc: null }, "pending", true],
    [{ prepared_report: true, doc: { status: "Error" } }, "unavailable", true],
    [{ columns, result: [{ amount: 15 }], prepared_report: true, doc: { status: "Queued" } }, "pending", true],
    [{ columns, result: [{ amount: 15 }], partial: true }, "partial", true],
    [{ columns, result: [{ amount: 15 }], truncated: true }, "partial", true],
    [{ columns, result: [{ amount: 15 }], prepared_report: true, doc: { status: "Completed" } }, "complete", false]
  ]) {
    const c = await createERPNext({ ...f.config, transport: async () => json({ message }) });
    const report = await c.report("GeneralLedger", values);
    assert.equal(report.status, expectedStatus);
    assert.equal(report.partial, partial);
    if (expectedStatus === "pending") assert.equal(report.Rows.Row.length, 0, "pending figures must not look complete");
  }
  const absent = await createERPNext({ ...f.config, transport: async () => json({}, 404) });
  const unavailable = await absent.report("GeneralLedger", values);
  assert.equal(unavailable.status, "unavailable");
  assert.equal(unavailable.partial, true);
  for (const message of [null, {}, { columns: [], result: [{}] }, { columns, result: null }, { columns, result: [{ amount: {} }] }, { columns, result: [{ company: "Other", amount: 5 }] }, { columns, result: [{ currency: "USD", amount: 5 }] }]) {
    const c = await createERPNext({ ...f.config, transport: async () => json({ message }) });
    await assert.rejects(c.report("GeneralLedger", values), { status: 502, code: "ERPNEXT_INVALID_RESPONSE" });
  }
});

test("trial balance refuses absent, ambiguous or cross-company fiscal years", async t => {
  const f = await fixture(t);
  await f.connect();
  assert.equal(typeof f.erpnext.report, "function");
  for (const years of [[], [{ name: "Wrong company", year_start_date: "2026-01-01", year_end_date: "2026-12-31", disabled: 0, companies: [{ company: "Other" }] }], [{ name: "Year A", year_start_date: "2026-01-01", year_end_date: "2026-12-31", disabled: 0, companies: [] }, { name: "Year B", year_start_date: "2026-01-01", year_end_date: "2026-12-31", disabled: 0, companies: [] }]]) {
    const c = await createERPNext({ ...f.config, transport: async input => {
      const url = new URL(input);
      const id = url.pathname.split("/")[4];
      assert.ok(url.pathname.startsWith("/api/resource/Fiscal%20Year"));
      return id ? json({ data: years.find(row => row.name === decodeURIComponent(id)) }) : json({ data: years });
    } });
    await assert.rejects(c.report("TrialBalance", { from: "2026-01-01", to: "2026-01-31" }), { status: 422, code: "ERPNEXT_FISCAL_YEAR" });
  }
});


test("native account types normalize to existing accounting categories while Native keeps exact source", async t => {
  const f = await fixture(t);
  await f.connect();
  for (const [account_type, root_type, expected] of [["Expense Account", "Expense", "Expense"], ["Direct Expense", "Expense", "Expense"], ["Indirect Expense", "Expense", "Expense"], ["Income Account", "Income", "Income"], ["Direct Income", "Income", "Income"], ["Indirect Income", "Income", "Income"], ["Cost of Goods Sold", "Expense", "Cost of Goods Sold"], ["Receivable", "Asset", "Accounts Receivable"], ["Payable", "Liability", "Accounts Payable"], ["Bank", "Asset", "Bank"], ["Cash", "Asset", "Bank"], ["Tax", "Asset", "Other Current Asset"], ["Tax", "Liability", "Other Current Liability"], ["", "Expense", "Expense"], ["", "Income", "Income"], ["", "Asset", "Other Current Asset"], ["", "Liability", "Other Current Liability"], ["", "Equity", "Equity"]]) {
    const c = await createERPNext({ ...f.config, transport: async () => json({ data: { ...account(), account_type, root_type } }) });
    const result = await c.read("Account", account().name);
    assert.equal(result.AccountType, expected, account_type || root_type);
    assert.equal(result.Native.account_type, account_type);
  }
});


test("oversized reports expose the display boundary as partial rather than silently claiming completeness", async t => {
  const f = await fixture(t);
  await f.connect();
  assert.equal(typeof f.erpnext.report, "function");
  const c = await createERPNext({ ...f.config, transport: async () => json({ message: { columns: [{ fieldname: "amount", label: "Amount", fieldtype: "Currency" }], result: Array.from({ length: 1001 }, (_, amount) => ({ amount })) } }) });
  const result = await c.report("GeneralLedger", { from: "2026-01-01", to: "2026-01-31" });
  assert.equal(result.Rows.Row.length, 1000);
  assert.equal(result.partial, true);
  assert.equal(result.status, "partial");
  assert.match(result.message, /partial|shorter/i);
});

test("origin validation rejects URL-normalized paths", async t => {
  const f = await fixture(t);
  for (const baseUrl of ["https://erp.example/.", "https://erp.example/..", "https://erp.example/%2e", "https://erp.example/a/..", "https://erp.example/%2e%2e"]) await assert.rejects(createERPNext({ ...f.config, baseUrl }));
});

test("tax identifiers cannot escape fixed DocType allowlists", async t => {
  const f = await fixture(t);
  await f.connect();
  const before = f.requests.length;
  for (const id of ["constructor:GST", "toString:GST", "__proto__:GST", "hasOwnProperty:GST"]) await assert.rejects(f.erpnext.read("TaxCode", id), { status: 400 });
  assert.equal(f.requests.length, before);
});

test("revoked credentials persist reconnect state and prevent repeated read attempts", async t => {
  const f = await fixture(t);
  await f.connect();
  let calls = 0;
  const c = await createERPNext({ ...f.config, transport: async () => { calls++; return json({ exception: "SECRET token denied" }, 401); } });
  await assert.rejects(c.query("Account"), { status: 409, code: "ERPNEXT_RECONNECT" });
  const status = await c.status();
  assert.equal(status.connected, false);
  assert.equal(status.needsReconnect, true);
  assert.equal(JSON.stringify(status).includes("SECRET"), false);
  await assert.rejects(c.query("Account"), { status: 409 });
  assert.equal(calls, 1);
  assert.equal((await createERPNext(f.config).then(value => value.status())).needsReconnect, true);
});

test("every read requires enabled verified authority and every financial write fails before transport", async t => {
  const f = await fixture(t);
  for (const c of [f.erpnext, await createERPNext({ ...f.config, connectionsEnabled: false })]) {
    const status = (await c.status()).connectionsEnabled ? 409 : 423;
    await assert.rejects(c.read("Account", account().name), { status });
    await assert.rejects(c.query("Account"), { status });
    await assert.rejects(c.report("GeneralLedger", { from: "2026-01-01", to: "2026-01-31" }), { status });
    await assert.rejects(c.create("Invoice", {}, "request", { realmId: "anything" }), { status: 423, code: "ERPNEXT_FINANCIAL_WRITES_DISABLED" });
    for (const method of ["submit", "cancel", "delete", "update", "pay", "email", "callback"]) assert.equal(c[method], undefined);
  }
  assert.equal(f.requests.length, 0);
});

test("reference catalogs hydrate non-stock Item defaults and reject oversized or duplicate provider pages", async t => {
  const f = await fixture(t);
  await f.connect();
  const c = await createERPNext({ ...f.config, transport: async input => {
    const url = new URL(input);
    if (url.pathname === "/api/resource/Item") {
      assert.equal(url.searchParams.get("order_by"), "name asc");
      const filters = JSON.parse(url.searchParams.get("filters"));
      assert.ok(filters.some(value => value[0] === "disabled" && value[2] === 0));
      assert.ok(filters.some(value => value[0] === "is_stock_item" && value[2] === 0));
      return json({ data: [{ name: item.name, disabled: 0, is_stock_item: 0 }] });
    }
    return json({ data: item });
  } });
  const page = await c.query("Item");
  assert.equal(page.items[0].Native.item_defaults[0].company, COMPANY);
  assert.equal(page.hasMore, false);
  for (const data of [Array.from({ length: 3 }, (_, i) => account(`Account ${i}`)), [account(), account()], null, [{}]]) {
    const malformed = await createERPNext({ ...f.config, transport: async () => json({ data }) });
    await assert.rejects(malformed.query("Account", { limit: 1 }), { status: 502, code: "ERPNEXT_INVALID_RESPONSE" });
  }
});


test("global non-stock Items can inherit Company defaults and duplicate company overrides are rejected", async t => {
  const f = await fixture(t);
  await f.connect();
  for (const item_defaults of [[], [{ company: "Other company", expense_account: "Other expense" }]]) {
    const c = await createERPNext({ ...f.config, transport: async () => json({ data: { ...item, item_defaults } }) });
    let result;
    await assert.doesNotReject(async () => { result = await c.read("Item", item.name); });
    assert.deepEqual(result.Native.item_defaults, []);
  }
  const duplicate = await createERPNext({ ...f.config, transport: async () => json({ data: { ...item, item_defaults: [{ company: COMPANY }, { company: COMPANY }] } }) });
  await assert.rejects(duplicate.read("Item", item.name), { status: 422 });
});

test("nullable native account type uses the canonical root category", async t => {
  const f = await fixture(t);
  await f.connect();
  const c = await createERPNext({ ...f.config, transport: async () => json({ data: { ...account(), account_type: null, root_type: "Expense" } }) });
  let row;
  await assert.doesNotReject(async () => { row = await c.read("Account", account().name); });
  assert.equal(row.AccountType, "Expense");
  assert.equal(row.Native.account_type, null);
});

test("historical aging summaries age against the selected report date", async t => {
  const f = await fixture(t);
  await f.connect();
  for (const name of ["APAgingSummary", "ARAgingSummary"]) await t.test(name, async () => {
    let filters;
    const c = await createERPNext({ ...f.config, transport: async input => {
      filters = JSON.parse(new URL(input).searchParams.get("filters"));
      return json({ message: { columns: [], result: [] } });
    } });
    await c.report(name, { from: "2026-01-01", to: "2026-01-31" });
    assert.equal(filters.age_as_on, "Report Date", "ERPNext otherwise ages outstanding entries against today");
    assert.equal(filters.report_date, "2026-01-31");
  });
});

test("tax rows retain paid-amount inclusion flags so unsupported templates can block preview", async t => {
  const f = await fixture(t);
  await f.connect();
  for (const prefix of ["sales", "purchase"]) await t.test(prefix, async () => {
    const c = await createERPNext({ ...f.config, transport: async () => json({ data: { name: "GST", company: COMPANY, disabled: 0, taxes: [{ ...taxes[0], included_in_paid_amount: 1 }] } }) });
    const result = await c.read("TaxCode", `${prefix}:GST`);
    assert.equal(result.Native.taxes[0].included_in_paid_amount, 1, "preview must see unsupported paid-amount inclusion");
  });
});
