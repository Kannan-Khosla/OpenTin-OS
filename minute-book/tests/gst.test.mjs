import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../server/database.mjs";
import { fixtureDatabase } from "./fixture-database.mjs";
import { createGst, initializeGst } from "../server/gst.mjs";

const owner = { id: "owner-id", displayName: "Synthetic Owner", role: "owner", disabled: false };
const bookkeeper = { id: "bookkeeper-id", displayName: "Synthetic Keeper", role: "bookkeeper" };
const attestations = { recordsComplete: true, taxTreatmentReviewed: true, priorClaimsChecked: true, adjustmentsReviewed: true, bankAccountsComplete: true };
const profile = { businessName: "Synthetic Fixture Ltd.", gstNumber: "123456789 rt 0001", province: "AB", currency: "CAD", method: "regular", periodStart: "2025-01-01", periodEnd: "2025-12-31", reportingFrequency: "annual", periodConfirmed: true, registrationDate: "2020-01-01", intendedFilingDate: "2027-01-01", originalReturnConfirmed: true, ordinaryBusinessConfirmed: true };
const source = { kind: "sale", taxDate: "2025-08-01", documentDate: "2025-08-01", documentNumber: "S-1", party: "Synthetic Customer", netCents: 10000, taxCents: 500, otherTaxCents: 0, grossCents: 10500, taxCode: "gst5", taxPointConfirmed: true, taxReviewed: true, evidenceReference: "Retained original S-1", evidenceVerified: true, settlementType: "unpaid", settlementReason: "Invoice outstanding at year end", settlementReviewed: true };
const account = { name: "Synthetic bank", type: "bank", periodStart: "2025-01-01", periodEnd: "2025-12-31", openingCents: 0, closingCents: 10500 };
const pdf = (suffix = "one") => ({ name: "invoice.pdf", mime: "application/pdf", base64: Buffer.from(`%PDF-1.7\nsynthetic ${suffix}`).toString("base64") });
const csv = "kind,party,documentNumber,net,tax,otherTax,gross\r\nsale,Synthetic Customer,C-1,10.00,0.50,0,10.50\r\n";
const sha = value => createHash("sha256").update(value).digest("hex");

async function fixture(t, { audit, clock } = {}) {
  const f = fixtureDatabase(), directory = await mkdtemp(join(tmpdir(), "minute-book-gst-"));
  const databaseUrl = f.options.databaseUrl;
  if (databaseUrl && !["localhost", "127.0.0.1", "[::1]"].includes(new URL(databaseUrl).hostname)) throw new Error("GST fixtures require a local test database.");
  const options = databaseUrl ? { databaseUrl, namespace: `${f.options.namespacePrefix}_auth` } : { dbPath: join(directory, "auth.sqlite") };
  const database = await openDatabase(options), otherDatabase = await openDatabase(options);
  const calls = [];
  const config = { audit: audit || (async (...args) => { calls.push(args); }), clock: clock || (() => new Date("2026-10-28T18:00:00Z")) };
  const gst = await createGst({ database, ...config }), other = await createGst({ database: otherDatabase, ...config });
  t.after(async () => { await otherDatabase.close(); await database.close(); await f.cleanup(); await rm(directory, { recursive: true, force: true }); });
  return { gst, other, database, calls, options, config };
}
async function ready(gst, overrides = {}) {
  let detail = await gst.create({ profile: { ...profile, ...overrides } }, owner);
  detail = await gst.saveEntry(detail.file.id, { revision: detail.file.revision, entry: source }, bookkeeper);
  return gst.saveAttestations(detail.file.id, { revision: detail.file.revision, attestations }, bookkeeper);
}
const status = n => error => error.status === n;

test("durable GST defaults, incomplete drafts, merged profile and private metadata survive restart", async t => {
  const { gst, database, options, config } = await fixture(t);
  await initializeGst(database);
  let d = await gst.create({ profile: {} }, owner);
  assert.equal(d.file.revision, 1); assert.equal(d.file.status, "draft"); assert.equal(d.file.profile.currency, "CAD");
  assert.equal(d.file.profile.periodEnd, "2025-12-31"); assert.ok(d.calculation.issues.some(i => i.code === "business_name_required"));
  d = await gst.saveProfile(d.file.id, { revision: 1, profile: { businessName: "Synthetic Inc.", gstNumber: profile.gstNumber } }, bookkeeper);
  assert.equal(d.file.profile.gstNumber, "123456789RT0001"); assert.equal(d.file.profile.periodStart, "2025-01-01");
  d = await gst.saveEntry(d.file.id, { revision: 2, entry: { kind: "purchase", netCents: 100, taxCents: 5, otherTaxCents: 0, grossCents: 105 } }, bookkeeper);
  assert.equal(d.file.revision, 3); assert.ok(d.calculation.issues.length); assert.ok(!d.file.entries[0].evidenceVerified);
  const reopenedDb = await openDatabase(options); t.after(() => reopenedDb.close());
  const restarted = await createGst({ database: reopenedDb, ...config });
  assert.deepEqual(await restarted.get(d.file.id), d);
  assert.deepEqual((await restarted.state()).files[0], { id: d.file.id, businessName: "Synthetic Inc.", periodStart: "2025-01-01", periodEnd: "2025-12-31", status: "draft", revision: 3, updatedAt: d.file.updatedAt });
  assert.equal(d.asOfDate, "2026-10-28"); assert.equal(d.restoredReviewRequired, false);
});

test("state lists projected file metadata without loading or parsing source payloads", async t => {
  const { gst, database } = await fixture(t);
  let d = await gst.create({ profile }, owner);
  d = await gst.saveProfile(d.file.id, { revision: d.file.revision, profile: { businessName: "Updated Synthetic Name" } }, owner);
  await database.prepare("UPDATE gst_files SET file_json=? WHERE id=?").run("source payload deliberately unavailable", d.file.id);
  assert.deepEqual((await gst.state()).files, [{ id: d.file.id, businessName: "Updated Synthetic Name", periodStart: "2025-01-01", periodEnd: "2025-12-31", status: "draft", revision: 2, updatedAt: d.file.updatedAt }]);
});

test("explicit profile blanks clear saved facts, preserve omitted fields and restore missing-fact blockers", async t => {
  const { gst, database } = await fixture(t); let d = await ready(gst), id = d.file.id;
  d = await gst.saveProfile(id, { revision: d.file.revision, profile: { businessName: " \t", gstNumber: "", reportingFrequency: " ", registrationDate: "", intendedFilingDate: "\n " } }, owner);
  for (const key of ["businessName", "gstNumber", "reportingFrequency", "registrationDate", "intendedFilingDate"]) assert.equal(Object.hasOwn(d.file.profile, key), false, `${key} must be cleared from canonical profile`);
  for (const key of ["province", "method", "currency", "periodStart", "periodEnd", "periodConfirmed", "originalReturnConfirmed", "ordinaryBusinessConfirmed"]) assert.equal(d.file.profile[key], profile[key], `${key} was omitted and must remain`);
  for (const code of ["business_name_required", "gst_number_required", "registration_date_required", "intended_filing_date_required", "reporting_period_confirmation_required"]) assert.ok(d.calculation.issues.some(issue => issue.code === code), code);
  assert.ok(Object.values(d.file.attestations).every(value => value === false));
  const projected = await database.prepare("SELECT business_name AS businessName,gst_number AS gstNumber,period_start AS periodStart,period_end AS periodEnd FROM gst_files WHERE id=?").get(id);
  assert.deepEqual({ ...projected }, { businessName: "", gstNumber: "", periodStart: "2025-01-01", periodEnd: "2025-12-31" });
  d = await gst.saveAttestations(id, { revision: d.file.revision, attestations }, owner);
  await assert.rejects(gst.approve(id, { revision: d.file.revision }, owner), status(409));
});

test("creating or saving cleared profile periods stores empty metadata and validates incomplete drafts", async t => {
  const { gst, database } = await fixture(t);
  let d = await gst.create({ profile: { businessName: "", gstNumber: " ", periodStart: " ", periodEnd: "", registrationDate: "", intendedFilingDate: " " } }, owner);
  for (const key of ["businessName", "gstNumber", "periodStart", "periodEnd", "registrationDate", "intendedFilingDate"]) assert.equal(Object.hasOwn(d.file.profile, key), false);
  assert.ok(d.calculation.issues.some(issue => issue.code === "profile_scope_unsupported"));
  let state = (await gst.state()).files.find(file => file.id === d.file.id);
  assert.equal(state.businessName, ""); assert.equal(state.periodStart, ""); assert.equal(state.periodEnd, "");
  d = await gst.saveProfile(d.file.id, { revision: d.file.revision, profile }, owner);
  d = await gst.saveProfile(d.file.id, { revision: d.file.revision, profile: { periodStart: "", periodEnd: "  " } }, owner);
  const projected = await database.prepare("SELECT period_start AS periodStart,period_end AS periodEnd FROM gst_files WHERE id=?").get(d.file.id);
  assert.deepEqual({ ...projected }, { periodStart: "", periodEnd: "" });
  state = (await gst.state()).files.find(file => file.id === d.file.id);
  assert.equal(state.periodStart, ""); assert.equal(state.periodEnd, ""); assert.equal(state.businessName, profile.businessName);
});

test("profile clearing keeps strict nonempty validation and immutable approved profile history", async t => {
  const { gst } = await fixture(t); let d = await ready(gst), id = d.file.id;
  for (const patch of [{ registrationDate: "2025-02-30" }, { intendedFilingDate: "bad-date" }, { reportingFrequency: "yearly" }, { businessName: 1 }, { gstNumber: null }, { periodConfirmed: "false" }, { unknown: "" }]) {
    await assert.rejects(gst.saveProfile(id, { revision: d.file.revision, profile: patch }, owner), status(400));
    await assert.rejects(gst.create({ profile: patch }, owner), status(400));
  }
  d = await gst.approve(id, { revision: d.file.revision }, owner);
  const original = await gst.approvedSnapshot(id, d.currentApprovalId);
  await assert.rejects(gst.saveProfile(id, { revision: d.file.revision, profile: { businessName: "", registrationDate: "" } }, owner), status(409));
  assert.deepEqual((await gst.get(id)).file.profile, original.snapshot.file.profile);
  d = await gst.reopen(id, { revision: d.file.revision, reason: "Remove facts requiring renewed verification" }, owner);
  d = await gst.saveProfile(id, { revision: d.file.revision, profile: { businessName: "", gstNumber: " ", reportingFrequency: "", registrationDate: "", intendedFilingDate: "" } }, owner);
  assert.equal(Object.hasOwn(d.file.profile, "registrationDate"), false);
  const frozen = await gst.exportFiles(id, { approvalId: original.approval.id });
  assert.equal(frozen.snapshotJson, original.snapshotJson); assert.deepEqual(frozen.snapshot.file.profile, original.snapshot.file.profile);
  assert.equal(frozen.snapshot.file.profile.registrationDate, "2020-01-01");
});

test("strict bodies, IDs, roles, supplied item ownership and real CAS revisions", async t => {
  const { gst, other } = await fixture(t); let d = await gst.create({ profile }, owner), id = d.file.id;
  await assert.rejects(gst.create({ profile, injected: true }, owner), status(400));
  for (const actor of [null, { ...owner, role: "staff" }, { ...owner, disabled: true }, { ...owner, disabled: 1 }]) await assert.rejects(gst.create({ profile }, actor), status(403));
  for (const revision of [0, -1, 1.1, "1"]) await assert.rejects(gst.saveProfile(id, { revision, profile: {} }, owner), status(400));
  await assert.rejects(gst.get("../file"), status(400));
  await assert.rejects(gst.saveProfile(id, { revision: 1, profile: { bad: true } }, owner), status(400));
  await assert.rejects(gst.saveEntry(id, { revision: 1, entry: { ...source, id: "chosen-new-id" } }, owner), status(404));
  const results = await Promise.allSettled([gst.saveEntry(id, { revision: 1, entry: source }, owner), other.saveProfile(id, { revision: 1, profile: { businessName: "Competing name" } }, owner)]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1); assert.equal(results.find(r => r.status === "rejected").reason.status, 409);
  d = await gst.get(id); assert.equal(d.file.revision, 2);
  const foreign = await gst.create({ profile }, owner);
  if (d.file.entries.length) await assert.rejects(gst.saveEntry(foreign.file.id, { revision: 1, entry: d.file.entries[0] }, owner), status(404));
  await assert.rejects(gst.saveEntry(id, { revision: 2, entry: { ...source, grossCents: 1 } }, owner), status(400));
});

test("CSV preview is read-only; commit is atomic, duplicate-safe, digest-bound and stale-repeat idempotent", async t => {
  const { gst } = await fixture(t); let d = await gst.create({ profile }, owner), id = d.file.id;
  const body = { revision: 1, kind: "entries", csv };
  const p = await gst.importPreview(id, body, bookkeeper); assert.equal(p.rows.length, 1); assert.equal((await gst.get(id)).file.revision, 1);
  d = await gst.importCommit(id, { ...body, digest: p.digest }, owner); assert.equal(d.file.entries.length, 1); assert.equal(d.file.revision, 2);
  assert.deepEqual(await gst.importCommit(id, { ...body, digest: p.digest }, owner), d);
  await assert.rejects(gst.importCommit(id, { ...body, csv: csv + "\n", digest: p.digest }, owner), status(400));
  await assert.rejects(gst.importCommit(id, { ...body, csv: csv.replace("C-1", "C-2"), digest: sha("entries\0" + csv.replace("C-1", "C-2")) }, owner), status(409));
  const duplicate = await gst.importPreview(id, { ...body, revision: 2 }, owner); assert.equal(duplicate.duplicates[0].row, 2);
  await assert.rejects(gst.importCommit(id, { ...body, revision: 2, digest: p.digest.replace(/^./, p.digest[0] === "0" ? "1" : "0") }, owner), status(400));
  const badCsv = csv.replace("C-1", "C-3") + "sale,X,C-4,wrong,0,0,1\r\n";
  const bad = await gst.importPreview(id, { ...body, revision: 2, csv: badCsv }, owner); assert.equal(bad.errors.length, 1);
  await assert.rejects(gst.importCommit(id, { ...body, revision: 2, csv: badCsv, digest: bad.digest }, owner), status(400));
  assert.deepEqual(await gst.get(id), d);
  await assert.rejects(gst.saveEntry(id, { revision: 2, entry: { ...source, documentNumber: " c-1 " } }, owner), status(409));
});

test("documents retain private immutable bytes, dedup within file, enforce ownership and reset review", async t => {
  const { gst } = await fixture(t); let d = await ready(gst), id = d.file.id;
  d = await gst.saveDocument(id, { revision: d.file.revision, ...pdf() }, owner); const doc = d.documents[0];
  assert.equal(doc.fileId, id); assert.equal(doc.size, Buffer.from(pdf().base64, "base64").length); assert.ok(!Object.hasOwn(doc, "data"));
  assert.ok(Object.values(d.file.attestations).every(v => v === false));
  assert.deepEqual((await gst.getDocument(id, doc.id)).data, Buffer.from(pdf().base64, "base64"));
  const before = d; d = await gst.saveDocument(id, { revision: d.file.revision, ...pdf() }, owner); assert.deepEqual(d, before);
  const other = await gst.create({ profile }, owner);
  await assert.rejects(gst.getDocument(other.file.id, doc.id), status(404));
  await assert.rejects(gst.saveEntry(other.file.id, { revision: 1, entry: { ...source, evidenceId: doc.id } }, owner), status(404));
  const imported = csv.replace("gross\r\n", "gross,evidenceId\r\n").replace("10.50\r\n", `10.50,${doc.id}\r\n`);
  const p = await gst.importPreview(other.file.id, { revision: 1, kind: "entries", csv: imported }, owner);
  await assert.rejects(gst.importCommit(other.file.id, { revision: 1, kind: "entries", csv: imported, digest: p.digest }, owner), status(404));
});

test("accounts, bank rows and replacement matches keep incomplete reconciliation visible and delete allocations", async t => {
  const { gst, calls } = await fixture(t); let d = await ready(gst), id = d.file.id, entryId = d.file.entries[0].id;
  d = await gst.saveAccount(id, { revision: d.file.revision, account }, owner); const accountId = d.file.accounts[0].id;
  await assert.rejects(gst.saveBankRow(id, { revision: d.file.revision, row: { accountId: "missing", date: "2025-08-01", reference: "B-1", amountCents: 10500 } }, owner), status(404));
  d = await gst.saveBankRow(id, { revision: d.file.revision, row: { accountId, date: "2025-08-01", reference: "B-1", amountCents: 10500 } }, owner); const bankRowId = d.file.bankRows[0].id;
  await assert.rejects(gst.deleteAccount(id, accountId, { revision: d.file.revision }, owner), status(409));
  d = await gst.saveMatch(id, { revision: d.file.revision, match: { bankRowId, allocations: [{ entryId, amountCents: 10500 }] } }, owner);
  d = await gst.saveEntry(id, { revision: d.file.revision, entry: { ...d.file.entries[0], netCents: 9000, taxCents: 450, grossCents: 9450 } }, owner);
  assert.ok(d.reconciliation.issues.some(i => i.code === "source_overallocated")); assert.equal(d.file.matches[0].allocations[0].amountCents, 10500);
  d = await gst.saveMatch(id, { revision: d.file.revision, match: { bankRowId, allocations: [] } }, owner); assert.equal(d.file.matches.length, 0);
  d = await gst.saveMatch(id, { revision: d.file.revision, match: { bankRowId, allocations: [{ entryId, amountCents: 9450 }] } }, owner);
  d = await gst.deleteEntry(id, entryId, { revision: d.file.revision }, owner); assert.equal(d.file.matches.length, 0); assert.ok(d.reconciliation.issues.some(i => i.code === "bank_remainder_unresolved"));
  assert.equal(calls.at(-1)[0], "gst.entry.delete"); assert.ok(calls.at(-1)[1].removedAllocations > 0);
  d = await gst.deleteBankRow(id, bankRowId, { revision: d.file.revision }, owner);
  d = await gst.deleteAccount(id, accountId, { revision: d.file.revision }, owner); assert.equal(d.file.accounts.length, 0);
});

test("clearing or correcting a match remains possible while another changed source has a visible allocation issue", async t => {
  const { gst } = await fixture(t); let d = await ready(gst), id = d.file.id;
  d = await gst.saveEntry(id, { revision: d.file.revision, entry: { ...source, documentNumber: "S-2" } }, owner);
  d = await gst.saveAccount(id, { revision: d.file.revision, account: { ...account, closingCents: 21000 } }, owner); const accountId = d.file.accounts[0].id;
  for (let index = 0; index < 2; index++) {
    d = await gst.saveBankRow(id, { revision: d.file.revision, row: { accountId, date: "2025-08-01", reference: `B-${index}`, amountCents: 10500 } }, owner);
    d = await gst.saveMatch(id, { revision: d.file.revision, match: { bankRowId: d.file.bankRows[index].id, allocations: [{ entryId: d.file.entries[index].id, amountCents: 10500 }] } }, owner);
  }
  d = await gst.saveEntry(id, { revision: d.file.revision, entry: { ...d.file.entries[0], netCents: 100, taxCents: 5, grossCents: 105 } }, owner);
  d = await gst.saveMatch(id, { revision: d.file.revision, match: { bankRowId: d.file.bankRows[1].id, allocations: [] } }, owner);
  assert.equal(d.file.matches.length, 1); assert.ok(d.reconciliation.issues.some(i => i.code === "source_overallocated"));
  d = await gst.saveMatch(id, { revision: d.file.revision, match: { bankRowId: d.file.bankRows[1].id, allocations: [{ entryId: d.file.entries[1].id, amountCents: 10500 }] } }, owner);
  assert.equal(d.file.matches.length, 2); assert.ok(d.reconciliation.issues.some(i => i.code === "source_overallocated"));
});

test("audits run inside transaction; audit failure rolls back file and private document", async t => {
  let rejectAudit = false, database;
  const f = await fixture(t, { audit: async () => { assert.equal(database.isTransaction, true); if (rejectAudit) throw new Error("Audit unavailable"); } }); database = f.database;
  const d = await f.gst.create({ profile }, owner); rejectAudit = true;
  await assert.rejects(f.gst.saveDocument(d.file.id, { revision: 1, ...pdf() }, owner), /Audit unavailable/);
  assert.deepEqual(await f.gst.get(d.file.id), d); assert.equal((await database.prepare("SELECT COUNT(*) AS count FROM gst_documents").get()).count, 0);
});

test("approval freezes exact post-approval snapshots, requires owner, reopens and keeps old export unchanged", async t => {
  let now = new Date("2026-10-28T05:30:00Z"); const { gst } = await fixture(t, { clock: () => now });
  let d = await ready(gst), id = d.file.id; assert.equal(d.asOfDate, "2026-10-27");
  d = await gst.saveDocument(id, { revision: d.file.revision, ...pdf() }, owner);
  d = await gst.saveAttestations(id, { revision: d.file.revision, attestations }, owner);
  await assert.rejects(gst.approve(id, { revision: d.file.revision }, bookkeeper), status(403));
  const reviewed = d.file.revision; d = await gst.approve(id, { revision: reviewed }, owner);
  assert.equal(d.file.revision, reviewed + 1); assert.equal(d.file.status, "approved"); assert.ok(d.currentApprovalId); assert.equal(d.approvals.length, 1);
  const a = d.approvals[0]; assert.equal(a.sourceRevision, reviewed); assert.equal(a.revision, reviewed + 1); assert.ok(!Object.hasOwn(a, "snapshotJson"));
  const frozen = await gst.approvedSnapshot(id, a.id); assert.equal(frozen.approval.digest, sha(frozen.snapshotJson)); assert.equal(frozen.snapshot.file.status, "approved");
  assert.deepEqual(frozen.snapshot.approvedBy, { id: owner.id, displayName: owner.displayName });
  const exported = await gst.exportFiles(id, {}); assert.equal(exported.snapshotJson, frozen.snapshotJson); assert.equal(exported.documents.length, 1);
  now = new Date("2028-01-01T18:00:00Z"); const stillFrozen = await gst.get(id); assert.deepEqual(stillFrozen.calculation, d.calculation); assert.equal(stillFrozen.asOfDate, "2026-10-27");
  assert.ok((await gst.calculate(id)).issues.some(i => i.code === "filing_date_before_preparation"));
  await assert.rejects(gst.saveProfile(id, { revision: d.file.revision, profile: {} }, owner), status(409));
  await assert.rejects(gst.reopen(id, { revision: d.file.revision, reason: "" }, owner), status(400));
  d = await gst.reopen(id, { revision: d.file.revision, reason: "Correct source invoice" }, owner); assert.equal(d.file.status, "draft"); assert.ok(Object.values(d.file.attestations).every(v => v === false));
  d = await gst.saveDocument(id, { revision: d.file.revision, ...pdf("later") }, owner);
  const historical = await gst.exportFiles(id, { approvalId: a.id }); assert.equal(historical.snapshotJson, frozen.snapshotJson); assert.equal(historical.documents.length, 1);
  const draft = await gst.exportFiles(id, {}); assert.equal(draft.snapshot.approvedAt, null); assert.equal(draft.snapshot.approvedBy, null); assert.equal(draft.approval, null); assert.equal(draft.documents.length, 2);
});

test("overlapping current approvals serialize across stores and reopened files release coverage", async t => {
  const { gst, other } = await fixture(t); const a = await ready(gst), b = await ready(other, { gstNumber: "123456789RT0001" });
  const r = await Promise.allSettled([gst.approve(a.file.id, { revision: a.file.revision }, owner), other.approve(b.file.id, { revision: b.file.revision }, owner)]);
  assert.equal(r.filter(x => x.status === "fulfilled").length, 1); assert.equal(r.find(x => x.status === "rejected").reason.status, 409);
  const approved = r.find(x => x.status === "fulfilled").value;
  await gst.reopen(approved.file.id, { revision: approved.file.revision, reason: "Review overlap" }, owner);
  const pending = approved.file.id === a.file.id ? b : a;
  assert.equal((await gst.approve(pending.file.id, { revision: pending.file.revision }, owner)).file.status, "approved");
});

test("approval rechecks actual Edmonton deadlines, evidence integrity, restored markers and snapshot hashes", async t => {
  const { gst, database } = await fixture(t); let d = await ready(gst), id = d.file.id;
  d = await gst.saveAdjustment(id, { revision: d.file.revision, adjustment: { kind: "prior_itc", line: "106", amountCents: 100, date: "2025-12-31", reference: "Earlier invoice", reason: "Reviewed eligible prior claim", evidenceReference: "Paper original", reviewed: true, eligibilityConfirmed: true, originalPeriodEnd: "2023-12-31", claimDeadline: "2026-10-27", previouslyClaimed: false } }, owner);
  d = await gst.saveAttestations(id, { revision: d.file.revision, attestations }, owner); await assert.rejects(gst.approve(id, { revision: d.file.revision }, owner), status(409));
  d = await gst.deleteAdjustment(id, d.file.adjustments[0].id, { revision: d.file.revision }, owner);
  d = await gst.saveDocument(id, { revision: d.file.revision, ...pdf() }, owner); const documentId = d.documents[0].id;
  d = await gst.saveAttestations(id, { revision: d.file.revision, attestations }, owner);
  await database.prepare("UPDATE gst_documents SET data=? WHERE id=?").run(Buffer.from("tampered"), documentId);
  await assert.rejects(gst.approve(id, { revision: d.file.revision }, owner), /integrity|digest/i);
  await assert.rejects(gst.exportFiles(id, {}), /integrity|digest/i);
  await database.prepare("UPDATE gst_documents SET data=? WHERE id=?").run(Buffer.from(pdf().base64, "base64"), documentId);
  await database.prepare("UPDATE gst_files SET restored_review_required=1 WHERE id=?").run(id);
  await assert.rejects(gst.approve(id, { revision: d.file.revision }, owner), /reopen|restor/i);
  d = await gst.reopen(id, { revision: d.file.revision, reason: "Review restored original evidence" }, owner); assert.equal(d.restoredReviewRequired, false);
  d = await gst.saveAttestations(id, { revision: d.file.revision, attestations }, owner); d = await gst.approve(id, { revision: d.file.revision }, owner);
  const other = await ready(gst, { gstNumber: "987654321RT0001" }); await assert.rejects(gst.approvedSnapshot(other.file.id, d.currentApprovalId), status(404));
  await database.prepare("UPDATE gst_approvals SET snapshot_json=? WHERE id=?").run("{}", d.currentApprovalId);
  await assert.rejects(gst.approvedSnapshot(id, d.currentApprovalId), /integrity|digest/i); await assert.rejects(gst.get(id), /integrity|digest/i);
});

test("account, bank, adjustment and match inputs reject foreign IDs, duplicates, unsafe allocations and unknown fields", async t => {
  const { gst } = await fixture(t); let d = await ready(gst), id = d.file.id;
  for (const operation of [
    () => gst.saveAccount(id, { revision: d.file.revision, account: { ...account, id: "chosen" } }, owner),
    () => gst.saveAdjustment(id, { revision: d.file.revision, adjustment: { id: "chosen", kind: "manual", line: "104", amountCents: 1 } }, owner),
    () => gst.deleteEntry(id, "foreign", { revision: d.file.revision }, owner)
  ]) await assert.rejects(operation(), status(404));
  d = await gst.saveAccount(id, { revision: d.file.revision, account }, owner); const accountId = d.file.accounts[0].id;
  await assert.rejects(gst.saveAccount(id, { revision: d.file.revision, account }, owner), status(409));
  await assert.rejects(gst.saveAccount(id, { revision: d.file.revision, account: { ...account, surprise: true } }, owner), status(400));
  d = await gst.saveBankRow(id, { revision: d.file.revision, row: { accountId, date: "2025-08-01", reference: "B-1", amountCents: 10500 } }, owner); const bankRowId = d.file.bankRows[0].id, entryId = d.file.entries[0].id;
  await assert.rejects(gst.saveBankRow(id, { revision: d.file.revision, row: { accountId, date: "2025-08-01", reference: " b-1 ", amountCents: 10 } }, owner), status(409));
  for (const allocations of [[{ entryId: "foreign", amountCents: 1 }], [{ entryId, amountCents: -1 }], [{ entryId, amountCents: 10501 }], [{ entryId, amountCents: 5000 }, { entryId, amountCents: 5000 }]]) await assert.rejects(gst.saveMatch(id, { revision: d.file.revision, match: { bankRowId, allocations } }, owner));
  d = await gst.saveAdjustment(id, { revision: d.file.revision, adjustment: { kind: "manual", line: "104", amountCents: 1 } }, owner);
  assert.ok(d.calculation.issues.some(i => i.code === "adjustment_review_required"));
  const adjustment = d.file.adjustments[0];
  await assert.rejects(gst.saveAdjustment(id, { revision: d.file.revision, adjustment: { ...adjustment, id: ` ${adjustment.id} ` } }, owner), status(400));
  await assert.rejects(gst.saveAdjustment(id, { revision: d.file.revision, adjustment: { ...adjustment, amountCents: -1 } }, owner), status(400));
  await assert.rejects(gst.saveAttestations(id, { revision: d.file.revision, attestations: { recordsComplete: "true" } }, owner), status(400));
  d = await gst.saveAttestations(id, { revision: d.file.revision, attestations: { recordsComplete: true } }, owner);
  assert.deepEqual(d.file.attestations, { ...Object.fromEntries(Object.keys(attestations).map(k => [k, false])), recordsComplete: true });
  await assert.rejects(gst.approve(id, { revision: d.file.revision }, owner), status(409));
});

test("bank CSV commit resolves owned accounts and rejects new duplicate batches atomically", async t => {
  const { gst } = await fixture(t); let d = await gst.create({ profile }, owner), id = d.file.id;
  d = await gst.saveAccount(id, { revision: 1, account }, owner);
  const bankCsv = `account,date,reference,amount\r\nSynthetic bank,2025-08-01,B-1,105.00\r\n`;
  const preview = await gst.importPreview(id, { revision: d.file.revision, kind: "bank", csv: bankCsv }, owner);
  d = await gst.importCommit(id, { revision: d.file.revision, kind: "bank", csv: bankCsv, digest: preview.digest }, owner);
  assert.equal(d.file.bankRows[0].accountId, d.file.accounts[0].id);
  const duplicateCsv = bankCsv.replace("B-1", " b-1 "); const p = await gst.importPreview(id, { revision: d.file.revision, kind: "bank", csv: duplicateCsv }, owner);
  assert.equal(p.duplicates[0].row, 2);
  await assert.rejects(gst.importCommit(id, { revision: d.file.revision, kind: "bank", csv: duplicateCsv, digest: p.digest }, owner));
  assert.deepEqual(await gst.get(id), d);
});

test("all approval work rolls back on audit failure and original source evidence remains required", async t => {
  let rejectAudit = false;
  const { gst, database } = await fixture(t, { audit: async action => { if (rejectAudit && action === "gst.file.approve") throw new Error("Audit approval failure"); } });
  let d = await ready(gst), id = d.file.id; rejectAudit = true;
  await assert.rejects(gst.approve(id, { revision: d.file.revision }, owner), /Audit approval failure/);
  assert.deepEqual(await gst.get(id), d); assert.equal(Number((await database.prepare("SELECT COUNT(*) AS count FROM gst_approvals").get()).count), 0);
  rejectAudit = false;
  const entry = { ...d.file.entries[0], evidenceVerified: false };
  d = await gst.saveEntry(id, { revision: d.file.revision, entry }, owner);
  d = await gst.saveAttestations(id, { revision: d.file.revision, attestations }, owner);
  await assert.rejects(gst.approve(id, { revision: d.file.revision }, owner), status(409));
});

test("current restored approved snapshot stays frozen until owner explicitly reopens and reviews", async t => {
  const { gst, database } = await fixture(t); let d = await ready(gst), id = d.file.id;
  d = await gst.approve(id, { revision: d.file.revision }, owner); const original = await gst.approvedSnapshot(id, d.currentApprovalId);
  await database.prepare("UPDATE gst_files SET restored_review_required=1 WHERE id=?").run(id);
  const restored = await gst.get(id); assert.equal(restored.restoredReviewRequired, true); assert.equal((await gst.exportFiles(id, {})).snapshotJson, original.snapshotJson);
  await assert.rejects(gst.reopen(id, { revision: d.file.revision, reason: "Review restored copy" }, bookkeeper), status(403));
  d = await gst.reopen(id, { revision: d.file.revision, reason: "Reviewed restored source originals" }, owner);
  d = await gst.saveAttestations(id, { revision: d.file.revision, attestations }, owner); d = await gst.approve(id, { revision: d.file.revision }, owner);
  assert.equal(d.approvals.length, 2); assert.equal((await gst.approvedSnapshot(id, original.approval.id)).snapshotJson, original.snapshotJson);
});

test("GST file, event, source, bank and serialized payload capacities reject before mutation", async t => {
  const { gst, database } = await fixture(t); const d = await gst.create({ profile }, owner), id = d.file.id;
  const seed = async file => database.prepare("UPDATE gst_files SET file_json=? WHERE id=?").run(JSON.stringify(file), id);
  const base = structuredClone(d.file);
  const cases = [
    { ...base, entries: Array.from({ length: 10000 }, (_, i) => ({ ...source, id: `e-${i}`, documentNumber: `S-${i}` })) },
    { ...base, accounts: [{ ...account, id: "account" }], bankRows: Array.from({ length: 20000 }, (_, i) => ({ id: `b-${i}`, accountId: "account", date: "2025-08-01", reference: `B-${i}`, amountCents: 1 })) },
    { ...base, events: Array.from({ length: 10000 }, () => ({ action: "synthetic" })) },
    { ...base, events: [{ action: "synthetic", reason: "a".repeat(16 * 1024 * 1024) }] }
  ];
  const operations = [
    () => gst.saveEntry(id, { revision: 1, entry: { ...source, documentNumber: "extra" } }, owner),
    () => gst.saveBankRow(id, { revision: 1, row: { accountId: "account", date: "2025-08-01", reference: "extra", amountCents: 1 } }, owner),
    () => gst.saveProfile(id, { revision: 1, profile: {} }, owner),
    () => gst.saveProfile(id, { revision: 1, profile: {} }, owner)
  ];
  for (let index = 0; index < cases.length; index++) {
    await seed(cases[index]); await assert.rejects(operations[index](), /capacity/i);
    assert.equal((await database.prepare("SELECT revision FROM gst_files WHERE id=?").get(id)).revision, 1);
  }
  await seed(base);
  for (let index = 1; index < 50; index++) await gst.create({ profile: {} }, owner);
  await assert.rejects(gst.create({ profile: {} }, owner), /capacity/i);
  assert.equal((await gst.state()).files.length, 50);
});

test("evidence cumulative 32 MiB capacity preserves existing files and dedup at the limit", async t => {
  const { gst } = await fixture(t); let d = await gst.create({ profile }, owner), id = d.file.id;
  const data = Buffer.alloc(4 * 1024 * 1024); data.write("%PDF-1.7\nsynthetic ");
  let first;
  for (let index = 0; index < 8; index++) {
    data[data.length - 1] = index;
    const file = { name: `evidence-${index}.pdf`, mime: "application/pdf", base64: data.toString("base64") }; if (index === 0) first = file;
    d = await gst.saveDocument(id, { revision: d.file.revision, ...file }, owner);
  }
  assert.equal(d.documents.reduce((sum, doc) => sum + doc.size, 0), 32 * 1024 * 1024);
  await assert.rejects(gst.saveDocument(id, { revision: d.file.revision, ...pdf("over") }, owner), /capacity/i);
  assert.deepEqual(await gst.saveDocument(id, { revision: d.file.revision, ...first }, owner), d);
});

test("500 evidence documents and 50 historical approval snapshots are explicit hard capacities", async t => {
  const { gst, database } = await fixture(t); let d = await ready(gst), id = d.file.id;
  await database.transaction(async () => {
    for (let index = 0; index < 500; index++) {
      const data = Buffer.from(`%PDF-1.7 synthetic ${index}`);
      await database.prepare("INSERT INTO gst_documents(id,file_id,name,mime,size,digest,data,created_at,actor) VALUES(?,?,?,?,?,?,?,?,?)").run(`doc-${index}`, id, `evidence-${index}.pdf`, "application/pdf", data.length, sha(data), data, d.file.updatedAt, JSON.stringify({ id: owner.id, displayName: owner.displayName }));
    }
  });
  await assert.rejects(gst.saveDocument(id, { revision: d.file.revision, ...pdf("over-count") }, owner), /capacity/i);
  await database.transaction(async () => {
    for (let index = 0; index < 50; index++) await database.prepare("INSERT INTO gst_approvals(id,file_id,revision,source_revision,rules_version,digest,snapshot_json,approved_at,actor) VALUES(?,?,?,?,?,?,?,?,?)").run(`approval-${index}`, id, index + 1, index, "synthetic", sha("{}"), "{}", d.file.updatedAt, JSON.stringify({ id: owner.id, displayName: owner.displayName }));
  });
  await assert.rejects(gst.approve(id, { revision: d.file.revision }, owner), /capacity/i);
  assert.equal((await gst.get(id)).file.status, "draft");
});
