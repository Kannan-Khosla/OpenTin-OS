import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { calculateGstReturn, GST_RULES_VERSION } from "../server/gst-calculations.mjs";
import { reconcileGst } from "../server/gst-reconciliation.mjs";
import { createGst } from "../server/gst.mjs";
import { openDatabase } from "../server/database.mjs";
import { renderGstReport } from "../server/gst-reports.mjs";

const actor = { id: "owner", displayName: "Synthetic Owner" };
const owner = { ...actor, role: "owner" };
const attestations = { recordsComplete: true, taxTreatmentReviewed: true, priorClaimsChecked: true, adjustmentsReviewed: true, bankAccountsComplete: true };
const profile = { businessName: "Synthetic Alberta Inc.", gstNumber: "123456789RT0001", province: "AB", method: "regular", currency: "CAD", periodStart: "2025-01-01", periodEnd: "2025-12-31", reportingFrequency: "annual", periodConfirmed: true, registrationDate: "2024-01-01", intendedFilingDate: "2026-11-01", originalReturnConfirmed: true, ordinaryBusinessConfirmed: true };
const sha = value => createHash("sha256").update(value).digest("hex");
const entry = overrides => ({ id: "sale-1", kind: "sale", taxDate: "2025-06-01", documentDate: "2025-06-01", documentNumber: "INV-1", party: "Synthetic customer", description: "Office services", netCents: 10000, taxCents: 500, otherTaxCents: 0, grossCents: 10500, taxCode: "gst5", businessUseBps: 10000, expenseCategory: "operating", supplierGstNumber: "123456789RT0001", buyerName: profile.businessName, paymentTerms: "Due on receipt", evidenceReference: "Retained original INV-1", evidenceVerified: true, taxPointConfirmed: true, taxReviewed: true, settlementType: "unpaid", settlementReason: "Outstanding invoice", settlementReviewed: true, ...overrides });
const adjustment = overrides => ({ id: "adj-1", kind: "manual", line: "104", amountCents: 1, date: "2025-12-31", reference: "ADJ-1", reason: "Reviewed 2025 adjustment", evidenceReference: "Retained adjustment calculation", reviewed: true, eligibilityConfirmed: true, ...overrides });

function bundle({ file: overrides = {}, documents = [], approved = false } = {}) {
  const file = { id: "file-1", revision: 3, status: approved ? "approved" : "draft", profile: { ...profile }, entries: [entry()], accounts: [], bankRows: [], matches: [], adjustments: [], attestations: { ...attestations }, events: [{ action: "gst.file.create", actor, at: "2026-10-28T18:00:00.000Z", revision: 1 }], createdAt: "2026-10-28T18:00:00.000Z", updatedAt: "2026-10-28T18:00:00.000Z", ...overrides };
  const snapshot = { file, calculation: calculateGstReturn(file, { asOfDate: "2026-10-28" }), reconciliation: reconcileGst(file), documents: documents.map(({ data, ...metadata }) => metadata), asOfDate: "2026-10-28", approvedAt: approved ? "2026-10-28T18:00:00.000Z" : null, approvedBy: approved ? actor : null };
  const snapshotJson = JSON.stringify(snapshot);
  const approval = approved ? { id: "approval-1", fileId: file.id, revision: file.revision, sourceRevision: file.revision - 1, rulesVersion: GST_RULES_VERSION, digest: sha(snapshotJson), approvedAt: snapshot.approvedAt, actor } : null;
  return { snapshot, snapshotJson, documents, approval };
}
function document(overrides = {}) {
  const data = Buffer.from("%PDF-1.7\nsynthetic original");
  return { id: "doc-1", fileId: "file-1", name: "original.pdf", mime: "application/pdf", size: data.length, digest: sha(data), createdAt: "2026-10-28T18:00:00.000Z", actor, data, ...overrides };
}
function refresh(value) { value.snapshotJson = JSON.stringify(value.snapshot); if (value.approval) value.approval.digest = sha(value.snapshotJson); return value; }
function readCsv(input) {
  const rows = []; let row = [], cell = "", quoted = false;
  for (let index = 0; index < input.length; index++) {
    const char = input[index];
    if (char === '"') { if (quoted && input[index + 1] === '"') { cell += '"'; index++; } else quoted = !quoted; }
    else if (char === "," && !quoted) { row.push(cell); cell = ""; }
    else if (char === "\n" && !quoted) { row.push(cell.endsWith("\r") ? cell.slice(0, -1) : cell); rows.push(row); row = []; cell = ""; }
    else cell += char;
  }
  if (row.length || cell) rows.push([...row, cell]);
  assert.equal(quoted, false);
  return rows.slice(1).map(values => Object.fromEntries(rows[0].map((name, i) => [name, values[i]])));
}
const worksheetLines = value => Object.fromEntries(readCsv(renderGstReport(value, "csv").body.toString()).filter(row => row.section === "line").map(row => [row.line, row.amount]));
async function unzip(t, body) {
  const directory = await mkdtemp(join(tmpdir(), "gst-report-zip-")); t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "package.zip"); await writeFile(path, body);
  const result = spawnSync("python3", ["-c", "import zipfile,sys,json,base64\nwith zipfile.ZipFile(sys.argv[1]) as z:\n assert z.testzip() is None\n assert len(z.namelist()) == len(set(z.namelist()))\n print(json.dumps({n:base64.b64encode(z.read(n)).decode() for n in z.namelist()}))", path], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  assert.equal(result.status, 0, result.stderr);
  return Object.fromEntries(Object.entries(JSON.parse(result.stdout)).map(([name, base64]) => [name, Buffer.from(base64, "base64")]));
}

test("worksheet preserves all 18 frozen lines, exact revenue and a separate whole-dollar 101", () => {
  const value = bundle({ file: { entries: [entry({ netCents: 14950, taxCents: 748, grossCents: 15698 }), entry({ id: "purchase", kind: "purchase", documentNumber: "P-1", netCents: 10000, taxCents: 500, grossCents: 10500 })], adjustments: [adjustment(), adjustment({ id: "prior", kind: "prior_itc", line: "106", amountCents: 25, reference: "PRIOR", originalPeriodEnd: "2024-12-31", claimDeadline: "2028-12-31", previouslyClaimed: false }), adjustment({ id: "credit", line: "107", amountCents: 2, reference: "CREDIT" }), adjustment({ id: "inst", kind: "instalment", line: "110", amountCents: 10, reference: "INST" }), adjustment({ id: "rebate", kind: "rebate", line: "111", amountCents: 20, reference: "REBATE", rebateForm: "Reviewed permitted form", applicationPrepared: true }), adjustment({ id: "real", kind: "real_property", line: "205", amountCents: 30, reference: "REAL" }), adjustment({ id: "self", kind: "self_assessment", line: "405", amountCents: 40, reference: "SELF" })] } });
  assert.deepEqual(value.snapshot.calculation.issues, []);
  assert.equal(value.snapshot.calculation.revenueCents, 14950);
  assert.deepEqual(worksheetLines(value), { "101": "150", "103": "7.48", "104": "0.01", "105": "7.49", "106": "5.25", "107": "0.02", "108": "5.27", "109": "2.22", "110": "0.10", "111": "0.20", "112": "0.30", "113A": "1.92", "205": "0.30", "405": "0.40", "113B": "0.70", "113C": "2.62", "114": "0.00", "115": "2.62" });
  const html = renderGstReport(value, "html").body.toString();
  assert.match(html, /Exact revenue[^<]*<[^>]+>149\.50/);
  for (const line of ["112", "113A", "113B", "113C"]) assert.match(html, new RegExp(`data-line="${line}"[\\s\\S]*?Worksheet calculation`));
  assert.doesNotMatch(html, /data-line="(?:90|91|102)"/);
  assert.match(html, /standard.*whole dollar/i);
});

test("refunds and unsafe reconciliation results keep their signs and never become zero", () => {
  const value = bundle({ file: { entries: [entry({ kind: "purchase", netCents: 10000, taxCents: 500, grossCents: 10500 })] } });
  value.snapshot.reconciliation.totals.movementCents = null;
  value.snapshot.reconciliation.issues.push({ code: "unsafe_reconciliation_total", message: "Movement exceeds safe cents" }); refresh(value);
  const lines = worksheetLines(value);
  assert.equal(lines["109"], "-5.00"); assert.equal(lines["113C"], "-5.00"); assert.equal(lines["114"], "5.00"); assert.equal(lines["115"], "0.00");
  assert.match(renderGstReport(value, "html").body.toString(), /Unavailable.*review blocker/);
});

test("draft reports identify unresolved calculation/reconciliation blockers and are never filing claims", () => {
  const value = bundle({ file: { profile: {}, attestations: {}, entries: [entry({ evidenceVerified: false, settlementReviewed: false })] } });
  for (const format of ["html", "csv"]) {
    const output = renderGstReport(value, format).body.toString();
    assert.match(output, /DRAFT/); assert.match(output, /Not ready for filing/); assert.match(output, /business_name_required/); assert.match(output, /source_settlement_required/);
    assert.match(output, /not an official CRA/i); assert.match(output, /certification/i); assert.match(output, /Not submitted/);
  }
});

test("approved exports carry frozen metadata and JSON is the exact stored UTF-8 byte sequence", () => {
  const value = bundle({ approved: true });
  value.snapshotJson = " \n" + value.snapshotJson + "\n"; value.approval.digest = sha(value.snapshotJson);
  const output = renderGstReport(value, "json");
  assert.ok(Buffer.isBuffer(output.body)); assert.equal(output.mime, "application/json; charset=utf-8"); assert.deepEqual(output.body, Buffer.from(value.snapshotJson)); assert.equal(sha(output.body), value.approval.digest);
  for (const format of ["html", "csv"]) {
    const text = renderGstReport(value, format).body.toString();
    for (const fact of ["Prepared — Not submitted", value.approval.id, value.approval.digest, value.approval.rulesVersion, value.snapshot.asOfDate, value.snapshot.approvedAt, actor.displayName]) assert.ok(text.includes(fact), fact);
    assert.match(text, /Source revision/i); assert.match(text, /Revision/);
  }
});

test("reports preserve historical rule versions and safe-integer cent precision without recomputing", () => {
  const value = bundle({ approved: true });
  for (const line of ["103", "105", "109", "113A", "113C", "115"]) value.snapshot.calculation.lines[line] = Number.MAX_SAFE_INTEGER;
  value.snapshot.calculation.rulesVersion = "historical-reviewed-rules"; value.approval.rulesVersion = "historical-reviewed-rules"; refresh(value);
  assert.equal(worksheetLines(value)["115"], "90071992547409.91");
  const html = renderGstReport(value, "html").body.toString();
  assert.match(html, /90071992547409\.91/); assert.match(html, /historical-reviewed-rules/);
});

test("HTML escapes hostile business, party, issue, actor and document text with no active content", () => {
  const attack = '<script src="https://evil.test/x"></script><img onerror="evil()"><form>\'&';
  const value = bundle({ approved: true, documents: [document({ name: attack })], file: { profile: { ...profile, businessName: attack }, entries: [entry({ party: attack, evidenceReference: "javascript:evil()" })] } });
  value.snapshot.approvedBy = { ...actor, displayName: attack }; value.approval.actor = { ...value.snapshot.approvedBy };
  value.snapshot.calculation.issues.push({ code: attack, message: attack }); refresh(value);
  const html = renderGstReport(value, "html").body.toString();
  assert.ok(html.includes("&lt;script src=&quot;https://evil.test/x&quot;&gt;"));
  assert.doesNotMatch(html, /<(?:script|form|iframe|img|object|embed)\b/i);
  assert.doesNotMatch(html.match(/<[^>]*>/g).join(""), /(?:href|src|action)\s*=/i); assert.doesNotMatch(html, /url\s*\(/i);
  assert.match(html, /<caption>/); assert.match(html, /scope="col"/); assert.match(html, /@media print/);
  for (const color of ["#09182b", "#052a44", "#154fea", "#117956", "#f5f7fa"]) assert.ok(html.includes(color));
});

test("CSV neutralizes formula text after whitespace and preserves exact numeric negative cents", async t => {
  const attacks = ["=1+1", " +SUM(A1:A2)", "\t-1+1", "\r@SUM(1)", "\n=1", " \t\r\n=1", "\u00a0=1"];
  const value = bundle({ file: { entries: attacks.map((party, index) => entry({ id: `purchase-${index}`, kind: "purchase", party, documentNumber: `P-${index}`, settlementReason: party, evidenceReference: party })) } });
  const files = await unzip(t, renderGstReport(value, "zip").body);
  const rows = readCsv(files["entries.csv"].toString());
  for (let index = 0; index < attacks.length; index++) {
    assert.equal(rows[index].party, "'" + attacks[index]); assert.equal(rows[index].evidenceReference, "'" + attacks[index]);
    assert.equal(rows[index].signedGross, "-105.00"); assert.equal(rows[index].remaining, "-105.00");
  }
  assert.match(files["entries.csv"].toString(), /,-105\.00,/); assert.doesNotMatch(files["entries.csv"].toString(), /'-105\.00/);
});

test("portable ZIP is independently readable with complete fixed entries, CRCs, evidence and provenance", async t => {
  const doc = document({ name: "../../escape.html" });
  const value = bundle({ approved: true, documents: [doc], file: { entries: [entry({ evidenceId: doc.id })] } });
  const output = renderGstReport(value, "zip"), files = await unzip(t, output.body);
  assert.equal(output.mime, "application/zip");
  assert.deepEqual(Object.keys(files).sort(), ["snapshot.json", "approval.json", "worksheet.html", "return-lines.csv", "entries.csv", "adjustments.csv", "accounts.csv", "bank-rows.csv", "match-allocations.csv", "evidence-index.csv", "audit-provenance.json", "documents/doc-1.pdf"].sort());
  assert.deepEqual(files["snapshot.json"], Buffer.from(value.snapshotJson)); assert.equal(sha(files["snapshot.json"]), value.approval.digest); assert.deepEqual(JSON.parse(files["approval.json"]), value.approval);
  assert.deepEqual(files["documents/doc-1.pdf"], doc.data); assert.equal(sha(files["documents/doc-1.pdf"]), doc.digest);
  const evidence = readCsv(files["evidence-index.csv"].toString());
  assert.ok(evidence.some(row => row.type === "uploaded_document" && row.documentId === doc.id && row.archivePath === "documents/doc-1.pdf" && row.digest === doc.digest));
  assert.ok(evidence.some(row => row.type === "retained_original" && row.entryId === "sale-1" && row.evidenceReference === "Retained original INV-1" && row.verified === "true"));
  assert.deepEqual(JSON.parse(files["audit-provenance.json"]).events, value.snapshot.file.events);
  assert.equal(JSON.parse(files["audit-provenance.json"]).asOfDate, "2026-10-28");
  const draftFiles = await unzip(t, renderGstReport(bundle(), "zip").body); assert.equal(JSON.parse(draftFiles["approval.json"]), null); assert.match(draftFiles["worksheet.html"].toString(), /DRAFT/);
});

test("report trust-boundary errors reject unknown formats, changed snapshots/digests and unsafe document paths", () => {
  assert.throws(() => renderGstReport(bundle(), "pdf"), error => error.status === 400 && /format/i.test(error.message));
  const mismatched = bundle({ approved: true }); mismatched.snapshot.file.profile.businessName = "Changed after freeze";
  assert.throws(() => renderGstReport(mismatched, "html"), /integrity|snapshot/i);
  const wrongDigest = bundle({ approved: true }); wrongDigest.approval.digest = "0".repeat(64);
  assert.throws(() => renderGstReport(wrongDigest, "json"), /digest|integrity/i);
  assert.throws(() => renderGstReport(bundle({ documents: [document({ id: "../escape" })] }), "zip"), /document|identifier|path/i);
  const changedDocument = bundle({ documents: [document({ data: Buffer.from("changed") })] });
  assert.throws(() => renderGstReport(changedDocument, "zip"), /digest|integrity/i);
});

test("printable issues are visibly bounded to 100 while exact JSON keeps every blocker", () => {
  const value = bundle(); value.snapshot.calculation.issues = Array.from({ length: 301 }, (_, i) => ({ code: `block-${i}`, message: `Distinct blocker ${i}` })); refresh(value);
  const html = renderGstReport(value, "html").body.toString();
  assert.match(html, /Showing first 100 of 301/); assert.match(html, /Distinct blocker 99/); assert.doesNotMatch(html, /Distinct blocker 100/);
  assert.equal(JSON.parse(renderGstReport(value, "json").body).calculation.issues.length, 301);
});

test("exports are deterministic and never mutate inputs or leak document bytes into JSON", () => {
  const value = bundle({ documents: [document()] }), before = structuredClone(value);
  for (const format of ["html", "csv", "json", "zip"]) {
    const first = renderGstReport(value, format), second = renderGstReport(value, format);
    assert.deepEqual(first, second); assert.match(first.filename, new RegExp(`^gst-file-1-r3-draft\\.${format}$`));
  }
  assert.deepEqual(value, { ...before, documents: before.documents.map(doc => ({ ...doc, data: Buffer.from(doc.data) })) });
  assert.doesNotMatch(renderGstReport(value, "json").body.toString(), /"type":"Buffer"|"data":\[/);
});

test("packages exceeding 128 MiB fail visibly before allocating a final ZIP", () => {
  const data = Buffer.alloc(128 * 1024 * 1024);
  const value = bundle({ documents: [document({ data, size: data.length, digest: "0".repeat(64) })] });
  assert.throws(() => renderGstReport(value, "zip"), error => error.status === 409 && error.code === "GST_REPORT_CAPACITY" && /128 MiB/i.test(error.message));
});

test("real SQLite acceptance file exports all-source math, approvals and unchanged old-version documents after reopen", async t => {
  const directory = await mkdtemp(join(tmpdir(), "gst-reports-storage-")), database = await openDatabase({ dbPath: join(directory, "test.sqlite") });
  t.after(async () => { await database.close(); await rm(directory, { recursive: true, force: true }); });
  const config = { database, audit: async () => {}, clock: () => new Date("2026-10-28T18:00:00Z") }, gst = await createGst(config);
  let detail = await gst.create({ profile }, owner); const id = detail.file.id;
  const sources = [entry({ documentNumber: "SALE-1", settlementType: "unresolved" }), entry({ documentNumber: "SALE-2", netCents: 5000, taxCents: 250, grossCents: 5250 }), entry({ kind: "purchase", documentNumber: "PO-1", party: "Synthetic supplier", netCents: 4000, taxCents: 200, grossCents: 4200, settlementType: "unresolved" }), entry({ kind: "purchase", documentNumber: "FEE-1", netCents: 300, taxCents: 0, grossCents: 300, taxCode: "exempt", settlementType: "unresolved" }), entry({ kind: "purchase", documentNumber: "MEAL-1", netCents: 2000, taxCents: 100, grossCents: 2100, expenseCategory: "meals", settlementType: "unresolved" }), entry({ kind: "sales_credit", documentNumber: "SCN-1", netCents: 2000, taxCents: 100, grossCents: 2100, creditReference: "SALE-1", creditTaxPreviouslyAccounted: true, creditRevenueCents: 2000, reviewReason: "Reviewed merchandise return with prescribed note", settlementType: "unresolved" }), entry({ kind: "purchase_credit", documentNumber: "PCN-1", party: "Synthetic supplier", netCents: 1000, taxCents: 50, grossCents: 1050, creditReference: "PO-1", creditItcPreviouslyClaimedCents: 0, unclaimedCreditReductionCents: 50, reviewReason: "Reviewed unclaimed purchase credit", settlementType: "unresolved" })];
  for (const { id: ignored, ...source } of sources) detail = await gst.saveEntry(id, { revision: detail.file.revision, entry: source }, owner);
  for (const item of [adjustment({ kind: "prior_itc", line: "106", amountCents: 75, reference: "PRIOR-1", originalPeriodEnd: "2024-12-31", claimDeadline: "2028-12-31", previouslyClaimed: false }), adjustment({ kind: "bad_debt_writeoff", line: "107", amountCents: 100, reference: "BD-2024", originalPeriodEnd: "2024-12-31", originalGrossCents: 10500, originalTaxCents: 500, affectedGrossCents: 2100, claimDeadline: "2028-12-31", previouslyClaimed: false }), adjustment({ kind: "instalment", line: "110", amountCents: 50, reference: "INST-1" })]) {
    const { id: ignored, ...source } = item; detail = await gst.saveAdjustment(id, { revision: detail.file.revision, adjustment: source }, owner);
  }
  detail = await gst.saveAccount(id, { revision: detail.file.revision, account: { name: "Synthetic bank", type: "bank", periodStart: profile.periodStart, periodEnd: profile.periodEnd, openingCents: 10000, closingCents: 12800 } }, owner);
  const accountId = detail.file.accounts[0].id, sourceByNumber = Object.fromEntries(detail.file.entries.map(source => [source.documentNumber, source.id]));
  const movements = [[10200, [["SALE-1", 10500], ["FEE-1", -300]]], [-3150, [["PO-1", -4200], ["PCN-1", 1050]]], [-2100, [["MEAL-1", -2100]]], [-2100, [["SCN-1", -2100]]], [-50, []]];
  for (const [index, [amountCents, allocations]] of movements.entries()) {
    detail = await gst.saveBankRow(id, { revision: detail.file.revision, row: { accountId, date: "2025-06-01", reference: `BANK-${index}`, amountCents, ...(allocations.length ? {} : { classification: "non_gst", reason: "Reviewed instalment INST-1", reviewed: true }) } }, owner);
    if (allocations.length) detail = await gst.saveMatch(id, { revision: detail.file.revision, match: { bankRowId: detail.file.bankRows.at(-1).id, allocations: allocations.map(([number, amountCents]) => ({ entryId: sourceByNumber[number], amountCents })) } }, owner);
  }
  detail = await gst.saveDocument(id, { revision: detail.file.revision, name: "synthetic.pdf", mime: "application/pdf", base64: Buffer.from("%PDF-1.7\noriginal approval evidence").toString("base64") }, owner);
  detail = await gst.saveEntry(id, { revision: detail.file.revision, entry: { ...detail.file.entries[0], evidenceId: detail.documents[0].id } }, owner);
  detail = await gst.saveAttestations(id, { revision: detail.file.revision, attestations }, owner);
  assert.deepEqual(detail.calculation.issues, []); assert.deepEqual(detail.reconciliation.issues, []);
  assert.deepEqual(detail.calculation.lines, { "101": 13000, "103": 750, "104": 0, "105": 750, "106": 275, "107": 200, "108": 475, "109": 275, "110": 50, "111": 0, "112": 50, "113A": 225, "205": 0, "405": 0, "113B": 0, "113C": 225, "114": 0, "115": 225 });
  detail = await gst.approve(id, { revision: detail.file.revision }, owner);
  const approvalId = detail.currentApprovalId, original = await gst.exportFiles(id, {}), originalArchive = renderGstReport(original, "zip");
  assert.equal(worksheetLines(original)["115"], "2.25"); assert.equal(sha(renderGstReport(original, "json").body), original.approval.digest);
  const files = await unzip(t, originalArchive.body), bankRows = readCsv(files["bank-rows.csv"].toString());
  assert.equal(bankRows.at(-1).amount, "-0.50"); assert.equal(readCsv(files["match-allocations.csv"].toString()).length, 6);
  detail = await gst.reopen(id, { revision: detail.file.revision, reason: "Review a source correction" }, owner);
  detail = await gst.saveProfile(id, { revision: detail.file.revision, profile: { businessName: "Changed current business" } }, owner);
  detail = await gst.saveDocument(id, { revision: detail.file.revision, name: "later.pdf", mime: "application/pdf", base64: Buffer.from("%PDF-1.7\nlater evidence").toString("base64") }, owner);
  const newDocument = detail.documents.find(document => document.digest !== original.documents[0].digest);
  await gst.saveEntry(id, { revision: detail.file.revision, entry: { ...detail.file.entries[0], evidenceId: newDocument.id, description: "Updated current evidence" } }, owner);
  const restarted = await createGst(config), old = await restarted.exportFiles(id, { approvalId });
  assert.deepEqual(renderGstReport(old, "zip"), originalArchive); assert.equal(old.snapshotJson, original.snapshotJson); assert.equal(old.documents.length, 1);
  assert.equal(old.snapshot.file.entries[0].evidenceId, original.documents[0].id);
  const current = await restarted.exportFiles(id, {}); assert.equal(current.documents.length, 2); assert.equal(current.snapshot.file.entries[0].evidenceId, newDocument.id); assert.match(renderGstReport(current, "html").body.toString(), /DRAFT/);
});
