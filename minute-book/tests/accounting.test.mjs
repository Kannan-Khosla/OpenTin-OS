import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { openDatabase } from "../server/database.mjs";
import { createAccounting, initializeAccounting } from "../server/accounting.mjs";

const testDatabaseUrl = process.env.MINUTE_BOOK_TEST_DATABASE_URL;
if (testDatabaseUrl && !["127.0.0.1", "localhost", "[::1]"].includes(new URL(testDatabaseUrl).hostname)) throw new Error("Accounting fixtures require an isolated local test database.");

const owner = { id: "synthetic-owner", role: "owner" };
const bookkeeper = { id: "synthetic-bookkeeper", role: "bookkeeper" };
const references = {
  Account: [{ Id: "expense", Active: true, AccountType: "Expense" }, { Id: "bank", Active: true, AccountType: "Bank" }, { Id: "inventory", Active: true, AccountType: "Other Current Asset" }, { Id: "cogs", Active: true, AccountType: "Cost of Goods Sold" }, { Id: "inactive", Active: false, AccountType: "Expense" }, { Id: "income", Active: true, AccountType: "Income" }, { Id: "equity", Active: true, AccountType: "Equity" }, { Id: "untyped", Active: true }, { Id: "receivable", Active: true, AccountType: "Accounts Receivable" }, { Id: "payable", Active: true, AccountType: "Accounts Payable" }, { Id: "other-expense", Active: true, AccountType: "Other Expense" }],
  TaxCode: [{ Id: "tax", Active: true }], Vendor: [{ Id: "vendor", Active: true }], Customer: [{ Id: "customer", Active: true }],
  Item: [{ Id: "service", Active: true, Type: "Service" }, { Id: "stock", Active: true, Type: "Inventory" }]
};
const draft = overrides => ({ workspace: "store", kind: "expense", currency: "CAD", date: "2026-10-27", description: "Synthetic office receipt", partyId: "vendor", paymentAccountId: "bank", taxCodeId: "tax", netCents: 1000, taxCents: 50, classificationReviewed: true, taxReviewed: true, lines: [{ accountId: "expense", amountCents: 1000, description: "Office supplies" }], ...overrides });
const mappings = overrides => ({ revision: 0, expenseAccountId: "expense", paymentAccountId: "bank", salesItemId: "service", customerId: "customer", vendorId: "vendor", taxCodeId: "tax", inventoryAccountId: "inventory", costOfGoodsAccountId: "cogs", ...overrides });
async function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "opentin-accounting-test-"));
  const databaseUrl = process.env.MINUTE_BOOK_TEST_DATABASE_URL;
  const options = { databaseUrl, dbPath: join(directory, "synthetic.sqlite"), namespace: "accounting_test_" + randomUUID().replaceAll("-", "") };
  const database = await openDatabase(options), peers = [];
  const records = { store: new Map(), demo: new Map() }, events = [], creates = [];
  const status = { connected: true, configured: true, realmId: "synthetic-company", companyCurrency: "CAD", environment: "sandbox", financialWritesEnabled: false };
  let query = async entity => ({ items: references[entity] || [], hasMore: false });
  let create = async (entity, payload, requestId) => ({ id: "synthetic-external", entity, record: { CurrencyRef: { value: "CAD" }, TotalAmt: payload.Line.reduce((sum, line) => sum + line.Amount, 0) + (payload.TxnTaxDetail?.TotalTax || 0) } });
  const quickbooks = { status: async () => ({ ...status }), query: (...args) => query(...args), read: async (entity, id) => (await query(entity)).items.find(item => item.Id === id) || null, create: async (...args) => { creates.push(args); return create(...args); } };
  const books = Object.fromEntries(["store", "demo"].map(workspace => [workspace, {
    async transaction(id) { const record = records[workspace].get(id); if (!record) throw Object.assign(new Error("Missing synthetic source"), { status: 404 }); return structuredClone(record); },
    async history({ page, pageSize, from, to }) { const rows = [...records[workspace].values()].filter(row => row.status === "completed" && (!from || row.date >= from) && (!to || row.date <= to)); return { transactions: rows.slice((page - 1) * pageSize, page * pageSize), total: rows.length }; }
  }]));
  const audit = async (...args) => { events.push(args); };
  const service = await createAccounting({ database, quickbooks, books, audit });
  t.after(async () => { for (const peer of peers) await peer.close(); if (databaseUrl) await database.exec(`DROP SCHEMA "${options.namespace}" CASCADE`); await database.close(); rmSync(directory, { recursive: true, force: true }); });
  return { service, database, records, status, creates, events, setCreate(value) { create = value; }, setQuery(value) { query = value; }, async peer() { const db = await openDatabase(options); peers.push(db); return createAccounting({ database: db, quickbooks, books, audit }); } };
}

test("accounting initialization is additive, idempotent and workspace-isolated", async t => {
  const f = await fixture(t);
  await f.database.exec("CREATE TABLE existing_book_data(id TEXT PRIMARY KEY); INSERT INTO existing_book_data(id) VALUES('preserved')");
  await initializeAccounting(f.database);
  assert.equal((await f.database.prepare("SELECT id FROM existing_book_data").get()).id, "preserved");
  const { document } = await f.service.saveDocument(draft(), bookkeeper);
  assert.equal(document.status, "draft");
  assert.equal(document.revision, 1);
  assert.equal((await f.service.documents({ workspace: "store" })).total, 1);
  assert.equal((await f.service.documents({ workspace: "demo" })).total, 0);
  const state = await f.service.state("store");
  assert.equal(state.financialWritesEnabled, false);
  assert.equal(state.mode, "review_only");
  assert.equal(state.counts.draft, 1);
  assert.equal("requestId" in document, false);
  assert.equal(f.creates.length, 0);
});

test("draft validation rejects unknown fields, invalid dates, imprecise amounts and non-CAD", async t => {
  const { service } = await fixture(t);
  for (const body of [draft({ token: "secret" }), draft({ date: "2026-02-30" }), draft({ netCents: 10.5 }), draft({ taxCents: -1 }), draft({ currency: "USD" }), draft({ lines: [{ accountId: "expense", amountCents: 999 }] }), draft({ taxReviewed: "yes" }), draft({ workspace: "other" })]) await assert.rejects(service.saveDocument(body, owner), error => error.status === 400);
  await assert.rejects(service.saveDocument(draft(), { id: "cashier", role: "cashier" }), error => error.status === 403);
  await assert.rejects(service.saveMappings(mappings(), bookkeeper), error => error.status === 403);
});

test("mappings validate active refs, safe sales items, optimistic revision and company binding", async t => {
  const f = await fixture(t);
  await assert.rejects(f.service.saveMappings(mappings({ salesItemId: "stock" }), owner), /Service or NonInventory/);
  await assert.rejects(f.service.saveMappings(mappings({ expenseAccountId: "inactive" }), owner), /active/);
  const saved = await f.service.saveMappings(mappings(), owner);
  assert.equal(saved.revision, 1);
  assert.equal(saved.realmId, f.status.realmId);
  await assert.rejects(f.service.saveMappings(mappings(), owner), error => error.status === 409);
  const { document } = await f.service.saveDocument(draft(), owner);
  assert.equal((await f.service.preview(document.id)).ready, true);
  f.status.realmId = "another-company";
  assert.match((await f.service.preview(document.id)).issues.join(" "), /company changed/);
  f.status.realmId = saved.realmId; f.status.companyCurrency = null;
  assert.match((await f.service.preview(document.id)).issues.join(" "), /home currency/);
});

test("approval freezes validated payload, edits revoke approval and concurrent edits conflict", async t => {
  const f = await fixture(t), peer = await f.peer();
  await f.service.saveMappings(mappings(), owner);
  const { document } = await f.service.saveDocument(draft(), owner);
  await assert.rejects(f.service.approve(document.id, { revision: 1 }, bookkeeper), error => error.status === 403);
  const approved = await f.service.approve(document.id, { revision: 1 }, owner);
  assert.equal(approved.document.status, "ready");
  assert.equal(approved.document.revision, 2);
  assert.equal(approved.preview.payload.TxnTaxDetail.TotalTax, 0.5);
  assert.equal(approved.preview.payload.GlobalTaxCalculation, "TaxExcluded");
  const update = draft({ id: document.id, revision: 2, description: "Changed synthetic receipt" });
  const results = await Promise.allSettled([f.service.saveDocument(update, owner), peer.saveDocument(update, owner)]);
  assert.equal(results.filter(value => value.status === "fulfilled").length, 1);
  assert.equal(results.filter(value => value.status === "rejected" && value.reason.status === 409).length, 1);
  const current = (await f.service.documents({ workspace: "store" })).items[0];
  assert.equal(current.status, "draft");
  assert.equal(current.revision, 3);
  assert.equal(f.events.some(event => event[1] === "accounting.draft.approve"), true);
});

test("source preparation deduplicates concurrent work, never guesses tax and detects source changes", async t => {
  const f = await fixture(t), peer = await f.peer();
  const source = { id: "synthetic-source", type: "expense", status: "completed", date: "2026-10-27", amountCents: 1050, description: "Synthetic stock receipt", category: "Inventory & supplies", receivingId: "synthetic-receiving", method: "cash" };
  f.records.store.set(source.id, source);
  const results = await Promise.all([f.service.prepareSource({ workspace: "store", sourceId: source.id }, bookkeeper), peer.prepareSource({ workspace: "store", sourceId: source.id }, bookkeeper)]);
  const prepared = results[0].document;
  assert.equal(prepared.id, results[1].document.id);
  assert.equal(prepared.netCents, null);
  assert.equal(prepared.taxCents, null);
  assert.match(prepared.issues.join(" "), /inventory asset/);
  assert.equal((await f.service.preview(prepared.id)).ready, false);
  assert.equal((await f.service.sources({ workspace: "demo" })).total, 0);
  const saved = await f.service.saveDocument(draft({ id: prepared.id, revision: 1 }), owner);
  assert.equal((await f.service.preview(saved.document.id)).ready, true);
  assert.match(saved.document.warnings.join(" "), /inventory asset/);
  assert.match((await f.service.preview(saved.document.id)).warnings.join(" "), /inventory asset/);
  source.amountCents = 1051;
  const preview = await f.service.preview(saved.document.id);
  assert.equal(preview.ready, false);
  assert.match(preview.issues.join(" "), /source changed/);
  assert.match(preview.issues.join(" "), /source total/);
  assert.equal(f.records.store.get(source.id), source);
  assert.equal(f.creates.length, 0);
});

test("journal amounts balance exactly, and every nonjournal kind produces its expected preview", async t => {
  const f = await fixture(t);
  const journal = draft({ kind: "journal", netCents: 2000, taxCents: 0, lines: [{ accountId: "expense", side: "debit", amountCents: 2000 }, { accountId: "bank", side: "credit", amountCents: 2000 }] });
  const saved = await f.service.saveDocument(journal, owner);
  const preview = await f.service.preview(saved.document.id);
  assert.equal(preview.ready, true);
  assert.equal(preview.payload.Line[0].JournalEntryLineDetail.PostingType, "Debit");
  await assert.rejects(f.service.saveDocument({ ...journal, lines: [{ accountId: "expense", side: "debit", amountCents: 2000 }, { accountId: "bank", side: "credit", amountCents: 1999 }] }, owner), /balance/);
  for (const [kind, entity] of [["expense", "Purchase"], ["bill", "Bill"], ["invoice", "Invoice"], ["sale", "SalesReceipt"], ["refund", "RefundReceipt"]]) {
    const { document } = await f.service.saveDocument(draft({ kind, partyId: ["expense", "bill"].includes(kind) ? "vendor" : "customer", lines: ["expense", "bill"].includes(kind) ? [{ accountId: "expense", amountCents: 1000 }] : [{ itemId: "service", amountCents: 1000 }] }), owner);
    const result = await f.service.preview(document.id);
    assert.equal(result.entity, entity);
    assert.equal(result.ready, true);
  }
  assert.equal(f.creates.length, 0);
});

test("disabled posting blocks before document, transport or audit mutations", async t => {
  const f = await fixture(t);
  const { document } = await f.service.saveDocument(draft(), owner);
  const before = (await f.database.prepare("SELECT document_json FROM accounting_documents WHERE id=?").get(document.id)).document_json;
  const events = f.events.length;
  await assert.rejects(f.service.post(document.id, { revision: 1 }, owner), error => error.status === 423);
  assert.equal(f.creates.length, 0);
  assert.equal(f.events.length, events);
  assert.equal((await f.database.prepare("SELECT document_json FROM accounting_documents WHERE id=?").get(document.id)).document_json, before);
});

test("synthetic enabled posting serializes peers, persists request identity and never posts twice", async t => {
  const f = await fixture(t), peer = await f.peer(); f.status.financialWritesEnabled = true;
  const { document } = await f.service.saveDocument(draft(), owner);
  const ready = await f.service.approve(document.id, { revision: 1 }, owner);
  let unblock; const wait = new Promise(resolve => { unblock = resolve; });
  f.setCreate(async (entity) => { await wait; return { id: "fake-provider-1", entity, record: { TotalAmt: "10.50", CurrencyRef: { value: "CAD" } } }; });
  const first = f.service.post(document.id, { revision: ready.document.revision }, owner);
  while (!f.creates.length) await new Promise(resolve => setTimeout(resolve, 2));
  await assert.rejects(peer.post(document.id, { revision: ready.document.revision }, owner), error => error.status === 409);
  unblock();
  const posted = await first;
  assert.equal(posted.document.status, "posted");
  assert.equal((await peer.post(document.id, { revision: ready.document.revision }, owner)).document.externalId, "fake-provider-1");
  assert.equal(f.creates.length, 1);
  assert.match(f.creates[0][2], /^[A-Za-z0-9_-]{1,50}$/);
  await assert.rejects(f.service.saveDocument(draft({ id: document.id, revision: posted.document.revision }), owner), /cannot be changed/);
});

test("ambiguous synthetic provider result is permanently guarded against blind retries", async t => {
  const f = await fixture(t); f.status.financialWritesEnabled = true;
  const { document } = await f.service.saveDocument(draft(), owner);
  const ready = await f.service.approve(document.id, { revision: 1 }, owner);
  f.setCreate(async () => { throw Object.assign(new Error("Synthetic timeout"), { uncertain: true }); });
  await assert.rejects(f.service.post(document.id, { revision: ready.document.revision }, owner), error => error.status === 409);
  const attention = (await f.service.documents({ workspace: "store" })).items[0];
  assert.equal(attention.status, "attention");
  assert.match(attention.issues.join(" "), /uncertain/);
  await assert.rejects(f.service.post(document.id, { revision: attention.revision }, owner), /cannot be changed/);
  await assert.rejects(f.service.saveDocument(draft({ id: document.id, revision: attention.revision }), owner), /cannot be changed/);
  assert.equal(f.creates.length, 1);
});

test("source tax and payment verification changes invalidate review even when gross total is unchanged", async t => {
  const f = await fixture(t);
  const source = { id: "synthetic-web-source", type: "sale", status: "completed", date: "2026-10-27", amountCents: 1050, subtotalCents: 1000, taxCents: 50, source: "woocommerce", paymentVerified: true, requiresReconciliation: false, description: "Synthetic paid website order", method: "card" };
  f.records.store.set(source.id, source);
  const { document } = await f.service.prepareSource({ workspace: "store", sourceId: source.id }, owner);
  await f.service.saveDocument(draft({ id: document.id, revision: 1, kind: "sale", partyId: "customer", lines: [{ itemId: "service", amountCents: 1000 }] }), owner);
  assert.equal((await f.service.preview(document.id)).ready, true);
  source.taxCents = 40; source.subtotalCents = 1010; source.requiresReconciliation = true;
  const preview = await f.service.preview(document.id);
  assert.match(preview.issues.join(" "), /source changed/);
  assert.match(preview.issues.join(" "), /Reconcile and verify/);
});

test("changed mappings or company prevent synthetic posting of a previously approved draft", async t => {
  const f = await fixture(t); f.status.financialWritesEnabled = true;
  await f.service.saveMappings(mappings(), owner);
  const { document } = await f.service.saveDocument(draft(), owner);
  const ready = await f.service.approve(document.id, { revision: 1 }, owner);
  await f.service.saveMappings(mappings({ revision: 1 }), owner);
  await assert.rejects(f.service.post(document.id, { revision: ready.document.revision }, owner), /changed/);
  f.status.realmId = "different-company";
  await assert.rejects(f.service.post(document.id, { revision: ready.document.revision }, owner), /changed/);
  assert.equal(f.creates.length, 0);
});

test("interrupted synthetic sending and mismatched provider totals are never blindly retried", async t => {
  const f = await fixture(t); f.status.financialWritesEnabled = true;
  const { document } = await f.service.saveDocument(draft(), owner);
  const ready = await f.service.approve(document.id, { revision: 1 }, owner);
  const row = await f.database.prepare("SELECT document_json FROM accounting_documents WHERE id=?").get(document.id);
  const raw = JSON.parse(row.document_json); raw.postAttempt = "sending";
  await f.database.prepare("UPDATE accounting_documents SET document_json=? WHERE id=?").run(JSON.stringify(raw), document.id);
  const interrupted = (await f.service.documents({ workspace: "store" })).items[0];
  assert.match(interrupted.issues.join(" "), /interrupted/);
  await assert.rejects(f.service.post(document.id, { revision: ready.document.revision }, owner), /cannot be changed/);
  raw.postAttempt = "idle";
  await f.database.prepare("UPDATE accounting_documents SET document_json=? WHERE id=?").run(JSON.stringify(raw), document.id);
  f.setCreate(async entity => ({ id: "fake-unexpected", entity, record: { TotalAmt: "11.00", CurrencyRef: { value: "CAD" } } }));
  await assert.rejects(f.service.post(document.id, { revision: ready.document.revision }, owner), /needs review/);
  const attention = (await f.service.documents({ workspace: "store" })).items[0];
  await assert.rejects(f.service.post(document.id, { revision: attention.revision }, owner), /cannot be changed/);
  assert.equal(f.creates.length, 1);
});


test("company changes during reference lookups invalidate preview and mapping save", async t => {
  const f = await fixture(t);
  const { document } = await f.service.saveDocument(draft(), owner);
  f.setQuery(async entity => { f.status.realmId = "reconnected-company"; return { items: references[entity] || [], hasMore: false }; });
  assert.match((await f.service.preview(document.id)).issues.join(" "), /connection changed/);
  f.status.realmId = "synthetic-company";
  await assert.rejects(f.service.saveMappings(mappings(), owner), /connection changed/);
  assert.equal((await f.service.mappings()).revision, 0);
  assert.equal(f.creates.length, 0);
});


test("expense mapping and lines reject revenue, equity and unknown account types", async t => {
  const f = await fixture(t);
  for (const accountId of ["income", "equity", "untyped", "receivable", "payable", "bank"]) {
    await assert.rejects(f.service.saveMappings(mappings({ expenseAccountId: accountId }), owner), /expense, cost of goods or asset/);
    const { document } = await f.service.saveDocument(draft({ lines: [{ accountId, amountCents: 1000 }] }), owner);
    const preview = await f.service.preview(document.id);
    assert.equal(preview.ready, false, accountId);
    assert.match(preview.issues.join(" "), /Expense or asset account/);
  }
  for (const accountId of ["expense", "other-expense", "cogs", "inventory"]) {
    const { document } = await f.service.saveDocument(draft({ lines: [{ accountId, amountCents: 1000 }] }), owner);
    assert.equal((await f.service.preview(document.id)).ready, true, accountId);
  }
  assert.equal(f.creates.length, 0);
});

test("receivable/payable journals require unsupported party context and cannot become ready", async t => {
  const f = await fixture(t);
  for (const accountId of ["receivable", "payable", "untyped"]) {
    const { document } = await f.service.saveDocument(draft({ kind: "journal", netCents: 1000, taxCents: 0, lines: [{ accountId, side: "debit", amountCents: 1000 }, { accountId: "bank", side: "credit", amountCents: 1000 }] }), owner);
    const preview = await f.service.preview(document.id);
    assert.equal(preview.ready, false);
    assert.match(preview.issues.join(" "), accountId === "untyped" ? /supported posting account type/ : /require party context/);
    await assert.rejects(f.service.approve(document.id, { revision: document.revision }, owner), error => error.status === 422);
  }
  assert.equal(f.creates.length, 0);
});

test("synthetic provider success without an authoritative total becomes uncertain", async t => {
  const f = await fixture(t); f.status.financialWritesEnabled = true;
  const { document } = await f.service.saveDocument(draft(), owner);
  const ready = await f.service.approve(document.id, { revision: 1 }, owner);
  f.setCreate(async entity => ({ id: "synthetic-incomplete", entity, record: { CurrencyRef: { value: "CAD" } } }));
  await assert.rejects(f.service.post(document.id, { revision: ready.document.revision }, owner), /needs review/);
  const attention = (await f.service.documents({ workspace: "store" })).items[0];
  assert.equal(attention.status, "attention");
  assert.match(attention.issues.join(" "), /uncertain/);
  await assert.rejects(f.service.post(document.id, { revision: attention.revision }, owner), /cannot be changed/);
  assert.equal(f.creates.length, 1);
});
