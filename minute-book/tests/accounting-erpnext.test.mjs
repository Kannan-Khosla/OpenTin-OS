import test from "node:test";
import assert from "node:assert/strict";
import { openDatabase } from "../server/database.mjs";
import { createAccounting } from "../server/accounting.mjs";
import { fixtureDatabase } from "./fixture-database.mjs";

const owner = { id: "fixture-owner", role: "owner" };
const bookkeeper = { id: "fixture-bookkeeper", role: "bookkeeper" };
const company = "OpenTin Fixture Inc.";
const account = (name, AccountType, root_type, account_type = "") => ({ Id: name, Name: name, Active: true, AccountType, CurrencyRef: { value: "CAD" }, Native: { name, company, account_currency: "CAD", root_type, account_type, is_group: 0, disabled: 0 } });
const accounts = [
  account("Office Expense - OF", "Expense", "Expense", "Expense Account"),
  account("Bank - OF", "Bank", "Asset", "Bank"),
  account("Sales - OF", "Income", "Income", "Income Account"),
  account("GST Paid - OF", "Other Current Asset", "Asset", "Tax"),
  account("GST Collected - OF", "Other Current Liability", "Liability", "Tax"),
  account("Debtors - OF", "Accounts Receivable", "Asset", "Receivable"),
  account("Creditors - OF", "Accounts Payable", "Liability", "Payable"),
];
const item = { Id: "OpenTin service", Name: "OpenTin service", Active: true, Type: "NonInventory", Native: { item_code: "OpenTin service", item_name: "OpenTin service", stock_uom: "Nos", is_stock_item: 0, is_sales_item: 1, is_purchase_item: 1, item_defaults: [{ company, income_account: "Sales - OF", expense_account: "Office Expense - OF" }] } };
const template = (purchase, rows) => ({ Id: `${purchase ? "purchase" : "sales"}:GST 5% - OF`, Name: "GST 5% - OF", Active: true, Native: { name: "GST 5% - OF", doctype: purchase ? "Purchase Taxes and Charges Template" : "Sales Taxes and Charges Template", company, disabled: 0, taxes: rows || [{ charge_type: "On Net Total", rate: 5, account_head: purchase ? "GST Paid - OF" : "GST Collected - OF", description: "GST", category: "Total", add_deduct_tax: "Add", included_in_print_rate: 0 }] } });
const draft = (overrides = {}) => ({ workspace: "store", kind: "expense", currency: "CAD", date: "2026-10-28", description: "Synthetic reviewed office supplies", partyId: "Fixture Supplier", paymentAccountId: "Bank - OF", taxCodeId: "purchase:GST 5% - OF", netCents: 1000, taxCents: 50, classificationReviewed: true, taxReviewed: true, lines: [], ...overrides });

async function fixture(t) {
  const config = fixtureDatabase();
  const db = await openDatabase({ ...config.options, namespace: `${config.options.namespacePrefix}_auth` });
  t.after(async () => { await db.close(); await config.cleanup(); });
  const refs = { Account: new Map(accounts.map(x => [x.Id, structuredClone(x)])), Item: new Map([[item.Id, structuredClone(item)]]), TaxCode: new Map([template(true), template(false)].map(x => [x.Id, x])), Customer: new Map([["Fixture Customer", { Id: "Fixture Customer", Name: "Fixture Customer", Active: true }]]), Vendor: new Map([["Fixture Supplier", { Id: "Fixture Supplier", Name: "Fixture Supplier", Active: true }]]) };
  const status = { configured: true, connected: true, realmId: "erpnext:fixture-company", companyName: company, companyCurrency: "CAD", environment: "sandbox", financialWritesEnabled: false,
    companyDefaults: { default_receivable_account: "Debtors - OF", default_payable_account: "Creditors - OF", default_income_account: "Sales - OF", default_expense_account: "Office Expense - OF", cost_center: "Main - OF" }, capabilities: { connectionMode: "server_token", reportBases: ["Accrual"] } };
  let writes = 0;
  const provider = { provider: "erpnext", label: "ERPNext", externalUrl: "https://erpnext.example.invalid", status: async () => structuredClone(status), read: async (entity, id) => refs[entity]?.get(id) || null, create: async () => { writes++; throw new Error("No financial writes allowed"); } };
  const records = new Map();
  const books = { store: { transaction: async id => structuredClone(records.get(id)), history: async () => ({ transactions: [...records.values()], total: records.size }) }, demo: { transaction: async () => { throw Object.assign(new Error("Missing"), { status: 404 }); }, history: async () => ({ transactions: [], total: 0 }) } };
  const service = await createAccounting({ database: db, quickbooks: provider, books });
  return { db, service, provider, refs, status, books, records, writes: () => writes };
}

test("ERPNext provider metadata replaces QuickBooks wording and keeps the no-write invariant", async t => {
  const f = await fixture(t), state = await f.service.state("store");
  assert.equal(state.provider, "erpnext");
  assert.equal(state.providerLabel, "ERPNext");
  assert.equal(state.externalUrl, "https://erpnext.example.invalid");
  assert.deepEqual(state.capabilities.reportBases, ["Accrual"]);
  assert.equal(state.financialWritesEnabled, false);
  assert.doesNotMatch(JSON.stringify(state), /QuickBooks|Intuit/);
  await assert.rejects(f.service.post("unknown", { revision: 1 }, owner), error => error.status === 423);
  assert.equal(f.writes(), 0);
});

test("ERPNext native reference names save with independent mappings and draft storage", async t => {
  const f = await fixture(t);
  const map = await f.service.saveMappings({ revision: 0, expenseAccountId: "Office Expense - OF", paymentAccountId: "Bank - OF", salesItemId: "OpenTin service", purchaseItemId: "OpenTin service", vendorId: "Fixture Supplier", customerId: "Fixture Customer", taxCodeId: "purchase:GST 5% - OF" }, owner);
  assert.equal(map.purchaseItemId, "OpenTin service");
  const { document } = await f.service.saveDocument(draft(), bookkeeper);
  assert.equal(document.provider, "erpnext");
  assert.equal((await f.service.documents({ workspace: "demo" })).total, 0);
  assert.equal((await f.db.prepare("SELECT COUNT(*) AS n FROM accounting_documents").get()).n, 0);
  assert.equal((await f.db.prepare("SELECT COUNT(*) AS n FROM erpnext_documents").get()).n, 1);
  const other = await createAccounting({ database: f.db, quickbooks: { status: async () => ({ connected: false }) }, books: f.books });
  assert.equal((await other.documents({ workspace: "store" })).total, 0);
  assert.equal((await other.mappings()).revision, 0);
  await assert.rejects(other.preview(document.id), error => error.status === 404);
  await assert.rejects(f.service.saveDocument(draft({ paymentAccountId: "Bank\nHeader" }), owner), error => error.status === 400);
});

test("ERPNext paid expense preview is a balanced native journal, approval remains local", async t => {
  const f = await fixture(t);
  const saved = await f.service.saveDocument(draft({ lines: [{ accountId: "Office Expense - OF", amountCents: 1000, description: "Synthetic supplies" }] }), owner);
  const preview = await f.service.preview(saved.document.id);
  assert.equal(preview.ready, true, preview.issues.join(" "));
  assert.equal(preview.entity, "Journal Entry");
  assert.equal(preview.payload.doctype, "Journal Entry");
  assert.equal(preview.payload.docstatus, 0);
  assert.equal(preview.payload.company, company);
  assert.equal(preview.payload.accounts.reduce((sum, row) => sum + Math.round((row.debit_in_account_currency || 0) * 100) - Math.round((row.credit_in_account_currency || 0) * 100), 0), 0);
  assert.equal(preview.payload.accounts.find(row => row.account === "GST Paid - OF").debit_in_account_currency, 0.5);
  assert.equal(preview.payload.accounts.find(row => row.account === "Bank - OF").credit_in_account_currency, 10.5);
  const approved = await f.service.approve(saved.document.id, { revision: 1 }, owner);
  assert.equal(approved.document.status, "ready");
  assert.equal(f.writes(), 0);
  await assert.rejects(f.service.post(approved.document.id, { revision: 2 }, owner), error => error.status === 423);
});

test("ERPNext invoice and supplier bill previews use non-stock items and explicit company accounts", async t => {
  const f = await fixture(t);
  await f.service.saveMappings({ revision: 0, expenseAccountId: "Office Expense - OF", paymentAccountId: "Bank - OF", salesItemId: "OpenTin service", purchaseItemId: "OpenTin service", vendorId: "Fixture Supplier", customerId: "Fixture Customer", taxCodeId: "purchase:GST 5% - OF" }, owner);
  for (const kind of ["bill", "invoice"]) {
    const { document } = await f.service.saveDocument(draft({ kind, partyId: kind === "bill" ? "Fixture Supplier" : "Fixture Customer", taxCodeId: `${kind === "bill" ? "purchase" : "sales"}:GST 5% - OF` }), owner);
    const preview = await f.service.preview(document.id);
    assert.equal(preview.ready, true, preview.issues.join(" "));
    assert.equal(preview.entity, kind === "bill" ? "Purchase Invoice" : "Sales Invoice");
    assert.equal(preview.payload.doctype, preview.entity);
    assert.equal(preview.payload.docstatus, 0);
    assert.equal(preview.payload.update_stock, 0);
    assert.equal(preview.payload.items[0].item_code, "OpenTin service");
    assert.equal(preview.payload.items[0].uom, "Nos");
    assert.equal(preview.payload.taxes[0].tax_amount, 0.5);
    assert.equal(preview.payload.taxes[0].charge_type, "Actual");
    assert.equal(preview.payload.debit_to || preview.payload.credit_to, kind === "bill" ? "Creditors - OF" : "Debtors - OF");
  }
});

test("ERPNext cash sales and financial refunds reverse balanced journals without touching stock", async t => {
  const f = await fixture(t);
  await f.service.saveMappings({ revision: 0, salesItemId: "OpenTin service" }, owner);
  for (const kind of ["sale", "refund"]) {
    const { document } = await f.service.saveDocument(draft({ kind, partyId: "Fixture Customer", taxCodeId: "sales:GST 5% - OF" }), owner);
    const preview = await f.service.preview(document.id);
    assert.equal(preview.ready, true, preview.issues.join(" "));
    assert.equal(preview.payload.doctype, "Journal Entry");
    const bank = preview.payload.accounts.find(row => row.account === "Bank - OF");
    assert.equal(bank[kind === "sale" ? "debit_in_account_currency" : "credit_in_account_currency"], 10.5);
    assert.equal("update_stock" in preview.payload, false);
    assert.ok(preview.warnings.some(warning => /invoice|stock/i.test(warning)));
  }
  assert.equal(f.writes(), 0);
});

test("ERPNext tax review verifies compound template rows in exact cents and blocks mismatches", async t => {
  const f = await fixture(t);
  f.refs.TaxCode.set("sales:GST 5% - OF", template(false, [
    { charge_type: "On Net Total", rate: "5", account_head: "GST Collected - OF", description: "GST", included_in_print_rate: 0 },
    { charge_type: "On Previous Row Total", rate: "9.975", row_id: "1", account_head: "GST Collected - OF", description: "Synthetic compound tax", included_in_print_rate: 0 },
  ]));
  await f.service.saveMappings({ revision: 0, salesItemId: "OpenTin service" }, owner);
  const { document } = await f.service.saveDocument(draft({ kind: "sale", partyId: "Fixture Customer", taxCodeId: "sales:GST 5% - OF", netCents: 10000, taxCents: 1547 }), owner);
  assert.equal((await f.service.preview(document.id)).ready, true);
  const changed = await f.service.saveDocument(draft({ id: document.id, revision: 1, kind: "sale", partyId: "Fixture Customer", taxCodeId: "sales:GST 5% - OF", netCents: 10000, taxCents: 1548 }), owner);
  assert.match((await f.service.preview(changed.document.id)).issues.join(" "), /tax.*match|match.*tax/i);
  f.refs.TaxCode.get("sales:GST 5% - OF").Native.taxes[0].included_in_print_rate = 1;
  assert.match((await f.service.preview(changed.document.id)).issues.join(" "), /inclusive|included/i);
});

test("ERPNext stock, missing mandatory defaults and wrong company references cannot be approved", async t => {
  const f = await fixture(t);
  await f.service.saveMappings({ revision: 0, salesItemId: "OpenTin service" }, owner);
  const { document } = await f.service.saveDocument(draft({ kind: "invoice", partyId: "Fixture Customer", taxCodeId: "sales:GST 5% - OF" }), owner);
  f.refs.Item.get(item.Id).Native.is_stock_item = 1;
  assert.equal((await f.service.preview(document.id)).ready, false);
  f.refs.Item.get(item.Id).Native.is_stock_item = 0;
  f.status.companyDefaults.default_receivable_account = "";
  assert.match((await f.service.preview(document.id)).issues.join(" "), /receivable/i);
  f.status.companyDefaults.default_receivable_account = "Debtors - OF";
  f.refs.Account.get("Debtors - OF").Native.company = "Another Company";
  assert.equal((await f.service.preview(document.id)).ready, false);
  await assert.rejects(f.service.approve(document.id, { revision: 1 }, owner), error => error.status === 422);
});

test("ERPNext source preparation deduplicates, checks source changes and revokes edited approvals", async t => {
  const f = await fixture(t);
  f.records.set("source-1", { id: "source-1", type: "expense", status: "completed", date: "2026-10-28", amountCents: 1050, description: "Synthetic source", method: "cash" });
  const one = await f.service.prepareSource({ workspace: "store", sourceId: "source-1" }, owner);
  assert.equal((await f.service.prepareSource({ workspace: "store", sourceId: "source-1" }, owner)).document.id, one.document.id);
  await f.service.saveMappings({ revision: 0, expenseAccountId: "Office Expense - OF" }, owner);
  const saved = await f.service.saveDocument(draft({ id: one.document.id, revision: 1 }), owner);
  const approved = await f.service.approve(saved.document.id, { revision: 2 }, owner);
  assert.equal(approved.document.status, "ready");
  const changed = await f.service.saveDocument(draft({ id: one.document.id, revision: 3, description: "Changed synthetic note" }), owner);
  assert.equal(changed.document.status, "draft");
  f.records.get("source-1").amountCents = 1051;
  assert.match((await f.service.preview(changed.document.id)).issues.join(" "), /source changed/);
});

test("ERPNext invoice line items do not require an unused default sales item", async t => {
  const f = await fixture(t);
  const { document } = await f.service.saveDocument(draft({ kind: "invoice", partyId: "Fixture Customer", taxCodeId: "sales:GST 5% - OF", lines: [{ itemId: "OpenTin service", amountCents: 1000 }] }), owner);
  const preview = await f.service.preview(document.id);
  assert.equal(preview.ready, true, preview.issues.join(" "));
  assert.equal(preview.payload.items[0].item_code, "OpenTin service");
});

test("ERPNext approval rejects a source reversed during asynchronous reference review", async t => {
  const f = await fixture(t);
  f.records.set("source-race", { id: "source-race", type: "expense", status: "completed", date: "2026-10-28", amountCents: 1050, description: "Synthetic race source", method: "cash" });
  await f.service.saveMappings({ revision: 0, expenseAccountId: "Office Expense - OF" }, owner);
  const prepared = await f.service.prepareSource({ workspace: "store", sourceId: "source-race" }, owner);
  const saved = await f.service.saveDocument(draft({ id: prepared.document.id, revision: 1 }), owner);
  const read = f.provider.read;
  let changed = false;
  f.provider.read = async (...args) => {
    if (!changed) { changed = true; f.records.get("source-race").reversedBy = "synthetic-reversal"; }
    return read(...args);
  };
  await assert.rejects(f.service.approve(saved.document.id, { revision: 2 }, owner), error => error.status === 409 || error.status === 422);
  const current = (await f.service.documents({ workspace: "store" })).items[0];
  assert.equal(current.status, "draft");
  assert.equal(current.revision, 2);
});

test("ERPNext native reference limits count Unicode code points and retain exact names", async t => {
  const f = await fixture(t), name = "😀".repeat(100);
  const bank = structuredClone(f.refs.Account.get("Bank - OF"));
  bank.Id = name; bank.Name = name; bank.Native.name = name;
  f.refs.Account.set(name, bank);
  const { document } = await f.service.saveDocument(draft({ paymentAccountId: name, lines: [{ accountId: "Office Expense - OF", amountCents: 1000 }] }), owner);
  assert.equal(document.paymentAccountId, name);
  assert.equal((await f.service.preview(document.id)).ready, true);
  await assert.rejects(f.service.saveDocument(draft({ paymentAccountId: "😀".repeat(141) }), owner), error => error.status === 400);
});

test("source-linked approval acquires the source-book lock before the accounting lock", async t => {
  const f = await fixture(t);
  f.records.set("source-lock-order", { id: "source-lock-order", type: "expense", status: "completed", date: "2026-10-28", amountCents: 1050, description: "Synthetic lock-order source", method: "cash" });
  await f.service.saveMappings({ revision: 0, expenseAccountId: "Office Expense - OF" }, owner);
  const prepared = await f.service.prepareSource({ workspace: "store", sourceId: "source-lock-order" }, owner);
  const saved = await f.service.saveDocument(draft({ id: prepared.document.id, revision: 1 }), owner);
  let sourceLocked = false;
  f.books.store.database = { transaction: async operation => { sourceLocked = true; try { return await operation(); } finally { sourceLocked = false; } } };
  const transaction = f.db.transaction;
  f.db.transaction = operation => {
    assert.equal(sourceLocked, true, "Backup and approval must both lock source books before accounting storage");
    return transaction(operation);
  };
  const result = await f.service.approve(saved.document.id, { revision: 2 }, owner);
  assert.equal(result.document.status, "ready");
  assert.equal(sourceLocked, false);
});

test("source-linked approval reuses the real source database transaction through commit", { timeout: 5000 }, async t => {
  const f = await fixture(t), sourceConfig = fixtureDatabase();
  const sourceDatabase = await openDatabase({ ...sourceConfig.options, namespace: `${sourceConfig.options.namespacePrefix}_auth` });
  t.after(async () => { await sourceDatabase.close(); await sourceConfig.cleanup(); });
  f.books.store.database = sourceDatabase;
  const transaction = f.books.store.transaction;
  f.books.store.transaction = id => sourceDatabase.transaction(() => transaction(id));
  f.records.set("source-real-lock", { id: "source-real-lock", type: "expense", status: "completed", date: "2026-10-28", amountCents: 1050, description: "Synthetic source database fixture", method: "cash" });
  await f.service.saveMappings({ revision: 0, expenseAccountId: "Office Expense - OF" }, owner);
  const prepared = await f.service.prepareSource({ workspace: "store", sourceId: "source-real-lock" }, owner);
  const saved = await f.service.saveDocument(draft({ id: prepared.document.id, revision: 1 }), owner);
  const result = await f.service.approve(saved.document.id, { revision: 2 }, owner);
  assert.equal(result.document.status, "ready");
  assert.equal(f.writes(), 0);
});
