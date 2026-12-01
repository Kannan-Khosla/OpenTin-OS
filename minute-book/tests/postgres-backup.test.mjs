import test from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scryptSync } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import { createAuth } from "../server/auth.mjs";
import { createLedger, businessDate } from "../server/ledger.mjs";
import { createStoreLedger } from "../server/store-ledger.mjs";
import { createReceipts } from "../server/receipts.mjs";
import { createWooCommerce } from "../server/woocommerce.mjs";
import { openDatabase, reserveNamespaces } from "../server/database.mjs";
import { makeBackup, restoreBackup } from "../server/backup.mjs";
import { createAccounting, initializeAccounting } from "../server/accounting.mjs";

const databaseUrl = process.env.MINUTE_BOOK_TEST_DATABASE_URL;
if (databaseUrl && !["127.0.0.1", "localhost", "[::1]"].includes(new URL(databaseUrl).hostname))
  throw new Error("PostgreSQL backup fixtures require a local test database.");
const pgTest = (label, fn) => test(label, { skip: !databaseUrl }, fn);
const passphrase = "Encrypted database fixture passphrase";
const accountPassword = "Owner fixture password for backup";
const prefix = () => `backup_test_${randomBytes(8).toString("hex")}`;
const names = (prefix) => ["demo", "store", "auth"].map((suffix) => `${prefix}_${suffix}`);
const key = () => randomBytes(32).toString("base64");
const noNetwork = async () => { throw new Error("Fixture must not contact WooCommerce."); };
const expense = (overrides = {}) => ({ merchant: "Archive fixture", amountCents: 1899, method: "cash", category: "Other", date: businessDate(), note: "Private fixture note", idempotencyKey: randomUUID(), ...overrides });

async function models(namespacePrefix, settingsKey, setupToken) {
  const auth = await createAuth({ databaseUrl, namespace: `${namespacePrefix}_auth`, secureCookies: true, setupToken });
  let demo, store;
  try {
  const woo = await createWooCommerce({ settingsDatabase: auth.database, settingsKey, transport: noNetwork });
  demo = await createLedger({ databaseUrl, namespace: `${namespacePrefix}_demo`, seed: true });
  store = await createStoreLedger({ databaseUrl, namespace: `${namespacePrefix}_store`, woo });
  const receipts = await createReceipts({ database: store.database, transaction: store.transaction });
  await createReceipts({ database: demo.database, transaction: demo.transaction });
  return { auth, woo, demo, store, receipts,
    databases: { "minute-book.sqlite": demo.database, "store.sqlite": store.database, "accounts.sqlite": auth.database },
    async close() { await Promise.all([demo.close(), store.close(), auth.close()]); },
  };
  } catch (error) {
    await Promise.all([demo?.close(), store?.close(), auth.close()]);
    throw error;
  }
}
async function fixture(t) {
  const sourcePrefix = prefix(), sourceKey = key(), setupToken = randomBytes(32).toString("base64url");
  const reserved = await reserveNamespaces({ databaseUrl, namespaces: names(sourcePrefix) });
  const source = await models(sourcePrefix, sourceKey, setupToken);
  const handles = [source], destinations = new Set();
  t.after(async () => {
    await Promise.all(handles.map((handle) => handle.close()));
    await reserved.drop();
    const cleanup = await openDatabase({ databaseUrl, namespace: `${sourcePrefix}_cleanup` });
    try {
      for (const target of destinations) for (const namespace of names(target)) await cleanup.exec(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`);
      await cleanup.exec(`DROP SCHEMA "${sourcePrefix}_cleanup" CASCADE`);
    } finally { await cleanup.close(); }
  });
  const owner = await source.auth.setup({ username: "owner", displayName: "Archive owner", password: accountPassword, setupToken });
  await source.woo.saveSettings({ storeUrl: "https://opentin.ca", consumerKey: `ck_${"1".repeat(40)}`, consumerSecret: `cs_${"2".repeat(40)}` });
  return { source, sourceKey, sourcePrefix, owner,
    target() { const next = prefix(); destinations.add(next); return next; },
    async open(target, settingsKey) { const result = await models(target, settingsKey); handles.push(result); return result; },
    async archive() { return makeBackup({ databases: source.databases, settingsKey: sourceKey, password: passphrase }); },
    async exists(target) { return (await source.auth.database.prepare("SELECT COUNT(*) AS count FROM pg_catalog.pg_namespace WHERE nspname IN (?,?,?)").get(...names(target))).count; },
  };
}
function changeArchive(archive, mutate) {
  const header = archive.subarray(0, 8), salt = archive.subarray(8, 24), iv = archive.subarray(24, 36);
  const encryptionKey = scryptSync(passphrase, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey, iv);
  decipher.setAAD(header); decipher.setAuthTag(archive.subarray(36, 52));
  const decoded = JSON.parse(gunzipSync(Buffer.concat([decipher.update(archive.subarray(52)), decipher.final()])));
  mutate(decoded);
  const freshIv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", encryptionKey, freshIv);
  cipher.setAAD(header);
  const encrypted = Buffer.concat([cipher.update(gzipSync(Buffer.from(JSON.stringify(decoded)))), cipher.final()]);
  return Buffer.concat([header, salt, freshIv, cipher.getAuthTag(), encrypted]);
}

pgTest("Checkout backups retain durable commands and exclude website authentication nonces",async t=>{
  const f=await fixture(t);
  await f.source.store.database.exec('CREATE TABLE IF NOT EXISTS inventory_checkout_commands(sale_id TEXT NOT NULL,phase TEXT NOT NULL,actor_id TEXT NOT NULL,body_json TEXT NOT NULL,proof_json TEXT,PRIMARY KEY(sale_id,phase))');
  await f.source.store.database.prepare('INSERT INTO inventory_checkout_commands VALUES(?,?,?,?,?)').run('synthetic-sale','intent',f.owner.user.id,'{"saleId":"synthetic-sale"}',null);
  await f.source.auth.database.exec('CREATE TABLE website_bridge_nonces(nonce TEXT PRIMARY KEY,expires_at INTEGER NOT NULL)');
  await f.source.auth.database.prepare('INSERT INTO website_bridge_nonces VALUES(?,?)').run(randomUUID(),2000000000);
  const archive=await f.archive(),target=f.target(),destinationKey=key();
  await restoreBackup({archive,password:passphrase,databaseUrl,namespacePrefix:target,settingsKey:destinationKey});
  const restored=await f.open(target,destinationKey);
  assert.equal((await restored.store.database.prepare('SELECT body_json FROM inventory_checkout_commands').get()).body_json,'{"saleId":"synthetic-sale"}');
  const nonceTables=await restored.auth.database.prepare("SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema=current_schema() AND table_name='website_bridge_nonces'").get();
  assert.equal(nonceTables.n,0);
});

pgTest("Accounting backups preserve review metadata and restore without OAuth authority", async t => {
  const f = await fixture(t);
  const db = f.source.auth.database;
  const accounting = await createAccounting({ database: db, books: { demo: f.source.demo, store: f.source.store },
    quickbooks: { status: async () => ({ connected: false, financialWritesEnabled: false }) } });
  const saved = await accounting.saveDocument({ workspace: "store", kind: "expense", date: "2026-10-27", description: "Synthetic accounting backup draft",
    netCents: 1200, taxCents: 60, lines: [], classificationReviewed: false, taxReviewed: false }, f.owner.user);
  const now = new Date().toISOString();
  await db.prepare("UPDATE accounting_connection SET encrypted_settings=? WHERE id='quickbooks'").run("Opaque synthetic token blob for restore test only");
  await db.prepare("INSERT INTO accounting_oauth_flows VALUES(?,?,?,?,?)").run("a".repeat(64), f.owner.user.id, "sandbox", now, now);
  await db.prepare("INSERT INTO erpnext_connection VALUES(?,?,?,?,?,?,?)").run("erpnext", "synthetic-fingerprint", "Fixture Company", "CAD", "{}", now, 0);
  await db.prepare("INSERT INTO erpnext_documents VALUES(?,?,?,?,?,?,?,?,?)").run("erp-review-draft", "store", null, "expense", "draft", 1, '{"description":"Preserve ERPNext review draft"}', now, now);
  await db.prepare("INSERT INTO erpnext_mappings VALUES(?,?,?,?,?)").run("erpnext", 1, '{"expenseAccountId":"Expense - FC"}', "fixture-company", now);
  const archive = await f.archive();
  assert.equal(archive.includes(Buffer.from("Opaque synthetic token blob")), false);
  const target = f.target(), destinationKey = key();
  await restoreBackup({ archive, password: passphrase, databaseUrl, namespacePrefix: target, settingsKey: destinationKey });
  const restored = await f.open(target, destinationKey);
  assert.equal((await restored.auth.database.prepare("SELECT COUNT(*) AS count FROM accounting_connection").get()).count, 0);
  assert.equal((await restored.auth.database.prepare("SELECT COUNT(*) AS count FROM accounting_oauth_flows").get()).count, 0);
  assert.equal((await restored.auth.database.prepare("SELECT COUNT(*) AS count FROM erpnext_connection").get()).count, 0);
  assert.equal(JSON.parse((await restored.auth.database.prepare("SELECT document_json FROM erpnext_documents").get()).document_json).description, "Preserve ERPNext review draft");
  assert.equal((await restored.auth.database.prepare("SELECT revision FROM erpnext_mappings").get()).revision, 1);
  const document = await restored.auth.database.prepare("SELECT document_json FROM accounting_documents WHERE id=?").get(saved.document.id);
  assert.equal(JSON.parse(document.document_json).description, "Synthetic accounting backup draft");
  assert.equal((await db.prepare("SELECT encrypted_settings FROM accounting_connection").get()).encrypted_settings, "Opaque synthetic token blob for restore test only");
  await initializeAccounting(restored.auth.database);
  assert.equal((await restored.auth.database.prepare("SELECT encrypted_settings FROM accounting_connection").get()).encrypted_settings, "");
});

pgTest("PostgreSQL encrypted backup restores records, receipts, identities and rekeyed Woo credentials into new namespaces", async (t) => {
  const f = await fixture(t);
  const drawer = await f.source.store.openCash({ openingCents: 10000, note: "Opening cash", idempotencyKey: randomUUID() }, f.owner.user);
  const original = await f.source.store.expense(expense({ receivingId: '51' }));
  const bookkeeper = await f.source.auth.addUser({ username: 'bookkeeper', displayName: 'Bookkeeper fixture', password: accountPassword, role: 'bookkeeper' }, f.owner.user);
  await f.source.auth.database.prepare('INSERT INTO auth_identities VALUES (?,?,?,?)').run('https://identity.example.invalid', 'fixture-staff', bookkeeper.id, new Date().toISOString());
  const bytes = Buffer.from("%PDF-1.4\nPrivate scanned receipt\n");
  const receipt = await f.source.receipts.save(original.transaction.id, { name: "invoice.pdf", mime: "application/pdf", base64: bytes.toString("base64") }, f.owner.user);
  await f.source.auth.saveBusinessSettings({ businessName: "Archive shop", timezone: "America/Vancouver" }, f.owner.user);
  const pendingId = randomUUID(), now = new Date().toISOString();
  const savedQuote = { subtotalCents: 1000, taxCents: 50, totalCents: 1050, items: [{ productId: "101", name: "Fixture product", quantity: 1, bucket: "real", unitPriceCents: 1000, lineSubtotalCents: 1000, lineTaxCents: 50, lineTotalCents: 1050 }] };
  await f.source.store.database.prepare("INSERT INTO store_sales(id,client_key,request_hash,request_json,quote_json,note,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)")
    .run(pendingId, randomUUID(), "fixture-hash", JSON.stringify({ saleId: pendingId, method: "card", items: [{productId: "101", quantity: 1, bucket: "real"}] }), JSON.stringify(savedQuote), "Pending remote reconciliation", now, now);
  await f.source.store.database.prepare("INSERT INTO store_operations VALUES(?,?,?,?)").run(pendingId, "old-worker", Date.now() + 120000, 1);
  await f.source.store.database.prepare("INSERT INTO store_quotes VALUES(?,?,?)").run("old-quote", "{}", "{}");
  await f.source.auth.database.prepare("INSERT INTO auth_bootstrap VALUES(1,?)").run("retired-setup-hash");
  await f.source.auth.database.prepare("INSERT INTO auth_attempts VALUES(?,?,?)").run("retired-rate-key", 3, Date.now());
  const originalRevision = (await f.source.woo.getSettings()).settingsRevision;
  const archive = await f.archive();
  assert.equal(archive.subarray(0, 8).toString(), "OTMBK002");
  for (const secret of [f.sourceKey, "Private scanned receipt", `cs_${"2".repeat(40)}`, "Archive shop"])
    assert.equal(archive.includes(Buffer.from(secret)), false);
  const target = f.target(), destinationKey = key();
  const result = await restoreBackup({ archive, password: passphrase, databaseUrl, namespacePrefix: target, settingsKey: destinationKey });
  assert.deepEqual(result.namespaces, names(target));
  assert.equal(result.settingsKey, undefined);
  const restored = await f.open(target, destinationKey);
  assert.deepEqual(await restored.auth.businessSettings(), { businessName: "Archive shop", timezone: "America/Vancouver" });
  for (const table of ["auth_sessions", "auth_bootstrap", "auth_attempts"])
    assert.equal((await restored.auth.database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()).count, 0);
  const login = await restored.auth.login({ username: "owner", password: accountPassword });
  assert.equal(login.user.id, f.owner.user.id);
  assert.equal((await restored.auth.session({ headers: { cookie: restored.auth.cookie(f.owner.token).split(";")[0] } })).user, null);
  assert.equal((await restored.store.transaction(original.transaction.id)).amountCents, 1899);
  assert.equal((await restored.store.transaction(original.transaction.id)).receivingId, '51');
  assert.equal((await restored.auth.login({ username: 'bookkeeper', password: accountPassword })).user.role, 'bookkeeper');
  assert.equal((await restored.auth.database.prepare('SELECT subject FROM auth_identities WHERE user_id=?').get(bookkeeper.id)).subject, 'fixture-staff');
  assert.deepEqual((await restored.receipts.get(receipt.id)).data, bytes);
  assert.equal((await restored.store.cashState()).active.id, drawer.session.id);
  assert.equal((await restored.store.cashState()).active.expectedCents, 8101);
  const pending = await restored.store.database.prepare("SELECT * FROM store_sales WHERE id=?").get(pendingId);
  assert.equal(pending.requires_reconciliation, 1); assert.equal(pending.result_json, null);
  for (const table of ["store_operations", "store_quotes"])
    assert.equal((await restored.store.database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()).count, 0);
  const settings = await restored.woo.getSettings();
  assert.equal(settings.configured, true); assert.equal(settings.connected, false);
  assert.notEqual(settings.settingsRevision, originalRevision);
  await assert.rejects(createWooCommerce({ settingsDatabase: restored.auth.database, settingsKey: f.sourceKey, transport: noNetwork }), /cannot be decrypted/);
  const before = (await restored.store.database.prepare("SELECT MAX(sequence) AS n FROM book_postings").get()).n;
  await restored.store.expense(expense({ amountCents: 100, method: "card" }));
  assert.equal((await restored.store.database.prepare("SELECT MAX(sequence) AS n FROM book_postings").get()).n, before + 1);
  assert.equal((await restored.demo.state()).products.length, 7);
  await assert.rejects(restoreBackup({ archive, password: passphrase, databaseUrl, namespacePrefix: target, settingsKey: destinationKey }), (error) => error.status === 409);
  assert.equal((await restored.store.transaction(original.transaction.id)).amountCents, 1899);
});

pgTest("PostgreSQL restore authenticates before reserving, rejects archive SQL shape and cleans only its new namespaces", async (t) => {
  const f = await fixture(t), archive = await f.archive(), target = f.target(), destinationKey = key();
  await assert.rejects(restoreBackup({ archive, password: "An incorrect fixture passphrase", databaseUrl, namespacePrefix: target, settingsKey: destinationKey }), /passphrase/);
  assert.equal(await f.exists(target), 0);
  const changed = Buffer.from(archive); changed[changed.length - 1] ^= 1;
  await assert.rejects(restoreBackup({ archive: changed, password: passphrase, databaseUrl, namespacePrefix: target, settingsKey: destinationKey }), /damaged/);
  assert.equal(await f.exists(target), 0);
  const malformed = changeArchive(archive, (decoded) => {
    decoded.databases["accounts.sqlite"].tables.auth_users.columns[0] = "id); DROP SCHEMA public CASCADE; --";
  });
  await assert.rejects(restoreBackup({ archive: malformed, password: passphrase, databaseUrl, namespacePrefix: target, settingsKey: destinationKey }), /schema/);
  assert.equal(await f.exists(target), 0);
  assert.equal((await f.source.auth.users()).length, 1);
  const wrongKey = changeArchive(archive, (decoded) => { decoded.settingsKey = key(); });
  await assert.rejects(restoreBackup({ archive: wrongKey, password: passphrase, databaseUrl, namespacePrefix: target, settingsKey: destinationKey }), /authenticated/);
  assert.equal(await f.exists(target), 0);
  await assert.rejects(makeBackup({ databases: f.source.databases, settingsKey: key(), password: passphrase }), /does not match/);
});

pgTest("PostgreSQL backup waits for a store-to-auth write without taking auth first or mixing the snapshot", async (t) => {
  const f = await fixture(t);
  const writer = await f.open(f.sourcePrefix, f.sourceKey);
  let storeHeld, releaseWriter, demoHeld;
  const storeReady = new Promise((resolve) => { storeHeld = resolve; });
  const release = new Promise((resolve) => { releaseWriter = resolve; });
  const demoReady = new Promise((resolve) => { demoHeld = resolve; });
  let saved;
  const write = writer.store.database.transaction(async () => {
    storeHeld(); await release;
    saved = await writer.store.expense(expense({ method: "card" }));
    await writer.auth.saveBusinessSettings({ businessName: "Snapshot after write" }, f.owner.user);
  });
  await storeReady;
  const demoDatabase = f.source.demo.database;
  const databases = { ...f.source.databases, "minute-book.sqlite": {
    ...demoDatabase,
    transaction: (operation) => demoDatabase.transaction(async () => { demoHeld(); return operation(); }),
  } };
  const backup = makeBackup({ databases, settingsKey: f.sourceKey, password: passphrase });
  await demoReady;
  releaseWriter();
  const [, archive] = await Promise.all([write, backup]);
  const target = f.target(), destinationKey = key();
  await restoreBackup({ archive, password: passphrase, databaseUrl, namespacePrefix: target, settingsKey: destinationKey });
  const restored = await f.open(target, destinationKey);
  assert.equal((await restored.auth.businessSettings()).businessName, "Snapshot after write");
  assert.equal((await restored.store.transaction(saved.transaction.id)).amountCents, 1899);
});
