import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAuth } from "../server/auth.mjs";
import { createLedger } from "../server/ledger.mjs";
import { createStoreLedger } from "../server/store-ledger.mjs";
import { createReceipts } from "../server/receipts.mjs";
import { createWooCommerce } from "../server/woocommerce.mjs";
import { initializeAccounting } from "../server/accounting.mjs";
import { createGst } from "../server/gst.mjs";
import { makeBackup, restoreBackup } from "../server/backup.mjs";
import { renderGstReport } from "../server/gst-reports.mjs";
import { fixtureDatabase } from "./fixture-database.mjs";

const password = "Synthetic encrypted GST backup passphrase";
const ownerPassword = "Synthetic GST archive owner password";
const profile = { businessName: "Synthetic GST archive Ltd.", gstNumber: "123456789RT0001", province: "AB", currency: "CAD", method: "regular", periodStart: "2025-01-01", periodEnd: "2025-12-31", reportingFrequency: "annual", periodConfirmed: true, registrationDate: "2020-01-01", intendedFilingDate: "2027-01-01", originalReturnConfirmed: true, ordinaryBusinessConfirmed: true };
const attestations = { recordsComplete: true, taxTreatmentReviewed: true, priorClaimsChecked: true, adjustmentsReviewed: true, bankAccountsComplete: true };
const source = { kind: "sale", taxDate: "2025-08-01", documentDate: "2025-08-01", documentNumber: "S-1", party: "Synthetic Customer", netCents: 10000, taxCents: 500, otherTaxCents: 0, grossCents: 10500, taxCode: "gst5", taxPointConfirmed: true, taxReviewed: true, evidenceReference: "Retained original S-1", evidenceVerified: true, settlementType: "unpaid", settlementReason: "Invoice outstanding at year end", settlementReviewed: true };
const clock = () => new Date("2026-10-28T18:00:00Z");
const evidence = Buffer.from("%PDF-1.7\nSynthetic private GST archive evidence");

async function fixture(t, postgres, withGst) {
  const directory = await mkdtemp(join(tmpdir(), "gst-backup-")), sourceFixture = fixtureDatabase(), targetFixture = fixtureDatabase();
  const databaseUrl = postgres ? process.env.MINUTE_BOOK_TEST_DATABASE_URL : undefined;
  if (databaseUrl && !["127.0.0.1", "localhost", "[::1]"].includes(new URL(databaseUrl).hostname)) throw new Error("GST archive fixtures require local PostgreSQL.");
  const handles = [], calls = [];
  const setupToken = "Synthetic GST archive bootstrap token only";
  async function models(path, namespacePrefix, settingsKey, token) {
    const auth = await createAuth({ dbPath: join(path, "accounts.sqlite"), databaseUrl, namespace: `${namespacePrefix}_auth`, setupToken: token });
    handles.push(auth);
    const woo = await createWooCommerce({ settingsPath: join(path, "woocommerce.json"), settingsDatabase: databaseUrl ? auth.database : undefined, settingsKey, transport: async (...args) => { calls.push(args); throw new Error("GST restore cannot contact providers."); } });
    const demo = await createLedger({ dbPath: join(path, "minute-book.sqlite"), databaseUrl, namespace: `${namespacePrefix}_demo`, seed: false }); handles.push(demo);
    const store = await createStoreLedger({ dbPath: join(path, "store.sqlite"), databaseUrl, namespace: `${namespacePrefix}_store`, woo }); handles.push(store);
    await createReceipts({ database: demo.database, transaction: demo.transaction }); await createReceipts({ database: store.database, transaction: store.transaction });
    return { auth, databases: { "minute-book.sqlite": demo.database, "store.sqlite": store.database, "accounts.sqlite": auth.database } };
  }
  t.after(async () => {
    await Promise.all(handles.map(handle => handle.close()));
    if (postgres) { await sourceFixture.cleanup(); await targetFixture.cleanup(); }
    await rm(directory, { recursive: true, force: true });
  });
  const settingsKey = randomBytes(32).toString("base64"), destinationKey = randomBytes(32).toString("base64");
  const original = await models(directory, sourceFixture.options.namespacePrefix, settingsKey, setupToken);
  const owner = (await original.auth.setup({ username: "gst-archive-owner", displayName: "Synthetic archive owner", password: ownerPassword, setupToken })).user;
  await initializeAccounting(original.auth.database);
  const gst = withGst ? await createGst({ database: original.auth.database, audit: async () => {}, clock }) : null;
  const destination = join(directory, "restored");
  return { ...original, gst, owner, calls,
    async restore() {
      const archive = await makeBackup({ databases: original.databases, settingsPath: join(directory, "woocommerce.json"), settingsKey, password });
      assert.equal(archive.includes(evidence), false); assert.equal(archive.includes(Buffer.from(profile.businessName)), false);
      await restoreBackup({ archive, password, ...(databaseUrl ? { databaseUrl, namespacePrefix: targetFixture.options.namespacePrefix, settingsKey: destinationKey } : { destination }) });
      const restored = await models(destination, targetFixture.options.namespacePrefix, destinationKey);
      return { ...restored, gst: await createGst({ database: restored.auth.database, audit: async () => {}, clock }) };
    }
  };
}

for (const postgres of [false, true]) {
  const dialect = postgres ? "PostgreSQL" : "SQLite";
  test(`${dialect} GST encrypted backup preserves intake, evidence and exact frozen approvals, requiring restored review`, { skip: postgres && !process.env.MINUTE_BOOK_TEST_DATABASE_URL }, async t => {
    const f = await fixture(t, postgres, true);
    await assert.rejects(f.auth.audit(f.owner, "gst.file.create", "unsupported-workspace", "synthetic-file", {}), /Invalid audit event/);
    let d = await f.gst.create({ profile }, f.owner);
    d = await f.gst.saveEntry(d.file.id, { revision: d.file.revision, entry: source }, f.owner);
    d = await f.gst.saveDocument(d.file.id, { revision: d.file.revision, name: "synthetic.pdf", mime: "application/pdf", base64: evidence.toString("base64") }, f.owner);
    const sourceBytes = Buffer.from("Invented intake backup original");
    const intake = { path: "folder/source.txt", name: "source.txt", mime: "text/plain", size: sourceBytes.length, digest: createHash("sha256").update(sourceBytes).digest("hex"), kind: "text", text: sourceBytes.toString(), tables: [], warnings: [] };
    d = await f.gst.commitIntake(d.file.id, { revision: d.file.revision, uploadId: "synthetic-backup-upload", documents: [intake, { ...intake, path: "other/source.txt" }] }, f.owner);
    d = await f.gst.reviewIntake(d.file.id, { revision: d.file.revision, documentId: d.file.intakeDocuments[0].id, decision: "included", reason: "Retained synthetic source reviewed", reviewed: true, entryIds: [d.file.entries[0].id] }, f.owner);
    d = await f.gst.saveAttestations(d.file.id, { revision: d.file.revision, attestations }, f.owner);
    d = await f.gst.approve(d.file.id, { revision: d.file.revision }, f.owner);
    const frozen = await f.gst.exportFiles(d.file.id), frozenJson = renderGstReport(frozen, "json").body;
    let draft = await f.gst.create({ profile: { ...profile, gstNumber: "987654321RT0001" } }, f.owner);
    draft = await f.gst.saveAttestations(draft.file.id, { revision: draft.file.revision, attestations }, f.owner);
    await f.auth.database.prepare("UPDATE accounting_connection SET encrypted_settings=? WHERE id='quickbooks'").run("opaque synthetic connection authority");
    const restored = await f.restore(), db = restored.auth.database;
    assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM auth_sessions").get()).count, 0);
    assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM accounting_connection").get()).count, 0);
    assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM accounting_oauth_flows").get()).count, 0);
    assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM erpnext_connection").get()).count, 0);
    assert.equal((await restored.auth.login({ username: "gst-archive-owner", password: ownerPassword })).user.id, f.owner.id);
    const current = await restored.gst.get(d.file.id);
    assert.equal(current.restoredReviewRequired, true); assert.deepEqual(current.file, d.file);
    assert.equal(current.file.intakeDocuments[0].aliases.length, 2); assert.equal(current.file.intakeDocuments[0].decision, "included");
    const restoredFrozen = await restored.gst.exportFiles(d.file.id);
    assert.equal(restoredFrozen.approval.digest, frozen.approval.digest); assert.equal(restoredFrozen.snapshotJson, frozen.snapshotJson);
    assert.deepEqual(renderGstReport(restoredFrozen, "json").body, frozenJson);
    assert.deepEqual((await restored.gst.getDocument(d.file.id, d.documents[0].id)).data, evidence);
    assert.equal((await restored.gst.get(draft.file.id)).restoredReviewRequired, true);
    await assert.rejects(restored.gst.approve(draft.file.id, { revision: draft.file.revision }, f.owner), /reopen and review/);
    draft = await restored.gst.reopen(draft.file.id, { revision: draft.file.revision, reason: "Explicit synthetic restore review" }, f.owner);
    assert.equal(draft.restoredReviewRequired, false); assert.ok(Object.values(draft.file.attestations).every(value => value === false));
    assert.deepEqual(renderGstReport(await restored.gst.exportFiles(d.file.id, { approvalId: frozen.approval.id }), "json").body, frozenJson);
    assert.equal(f.calls.length, 0);
  });

  test(`${dialect} pre-GST archives restore and initialize additive historical tables`, { skip: postgres && !process.env.MINUTE_BOOK_TEST_DATABASE_URL }, async t => {
    const f = await fixture(t, postgres, false), restored = await f.restore();
    assert.deepEqual((await restored.gst.state()).files, []);
    const detail = await restored.gst.create({ profile: {} }, f.owner);
    assert.equal(detail.file.status, "draft"); assert.equal(detail.restoredReviewRequired, false);
    assert.equal(f.calls.length, 0);
  });
}
