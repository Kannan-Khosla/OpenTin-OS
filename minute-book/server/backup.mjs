import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
  scrypt as scryptCallback,
} from "node:crypto";
import { promisify } from "node:util";
import { gzipSync, gunzipSync } from "node:zlib";
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  mkdirSync,
  readdirSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createLedger, fail } from "./ledger.mjs";
import { createAuth } from "./auth.mjs";
import { createStoreLedger } from "./store-ledger.mjs";
import { createReceipts } from "./receipts.mjs";
import { createWooCommerce, reencryptWooSettings } from "./woocommerce.mjs";
import { reserveNamespaces } from "./database.mjs";
import { initializeAccounting } from "./accounting.mjs";
import { initializeGst } from "./gst.mjs";

const scrypt = promisify(scryptCallback);
const magic = Buffer.from("OTMBK001");
const postgresMagic = Buffer.from("OTMBK002");
const names = [
  "minute-book.sqlite",
  "store.sqlite",
  "accounts.sqlite",
  "woocommerce.json",
];
// shortcut: browser backups are capped at 128 MB; use host volume backups for larger books.
const backupLimit = 128 * 1024 * 1024;
const jsonLimit = 180 * 1024 * 1024;
function validatePassword(password) {
  if (
    typeof password !== "string" ||
    password.length < 15 ||
    password.length > 128
  )
    fail("Use a backup passphrase of 15–128 characters.");
}
async function key(password, salt) {
  return scrypt(password, salt, 32, {
    N: 32768,
    r: 8,
    p: 1,
    maxmem: 64 * 1024 * 1024,
  });
}
const databaseNames = names.filter((name) => name.endsWith(".sqlite"));
const bookTables = [
  "products", "transactions", "line_items", "outbox", "idempotency", "metadata",
  "book_records", "book_postings", "cash_sessions", "cash_movements", "receipts", "expense_receiving_links",
];
const gstTables = new Set(["gst_files", "gst_documents", "gst_approvals"]);
const tablesByDatabase = {
  "minute-book.sqlite": bookTables,
  "store.sqlite": [...bookTables, "store_metadata", "store_sales", "external_financial_events", "financial_sync", "inventory_checkout_commands"],
  "accounts.sqlite": ["auth_users", "auth_events", "auth_settings", "woo_connection", "auth_role_profiles", "auth_identities", "accounting_connection", "accounting_mappings", "accounting_documents", "erpnext_connection", "erpnext_mappings", "erpnext_documents", ...gstTables],
};
const accountingTables = new Set(["accounting_connection", "accounting_mappings", "accounting_documents", "accounting_oauth_flows", "erpnext_connection", "erpnext_mappings", "erpnext_documents"]);
const additiveTables = new Set(["expense_receiving_links", "external_financial_events", "financial_sync", "inventory_checkout_commands", "auth_role_profiles", "auth_identities", ...accountingTables, ...gstTables]);
// Ephemeral authorization, quote caches and worker leases must never regain authority on restore.
const excludedTables = {
  "minute-book.sqlite": [],
  "store.sqlite": ["store_quotes", "store_operations"],
  "accounts.sqlite": ["auth_identity_sessions", "auth_identity_flows", "auth_identity_logout_replays", "auth_sessions", "auth_attempts", "auth_bootstrap", "accounting_oauth_flows", "website_bridge_nonces"],
};
const object = (value) => value && typeof value === "object" && !Array.isArray(value);
function sameNames(left, right) {
  if (!Array.isArray(left) || left.length !== right.length) return false;
  const expected = [...right].sort();
  return [...left].sort().every((name, i) => name === expected[i]);
}
const identifier = (name) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error("Unsupported database identifier.");
  return `"${name}"`;
};
function settingsKey(value) {
  if (typeof value !== "string" || Buffer.from(value, "base64").length !== 32 || Buffer.from(value, "base64").toString("base64") !== value)
    fail("Set a valid MINUTE_BOOK_SETTINGS_KEY for encrypted connection settings.");
  return value;
}
function tooLarge() {
  fail("This book exceeds the 128 MB browser backup limit. Use a database or host snapshot.", 413);
}
function validateDatabases(databases) {
  if (!object(databases) || !sameNames(Object.keys(databases), databaseNames))
    throw new Error("Provide the three Minute Book databases for backup.");
  const dialect = databases[databaseNames[0]]?.dialect;
  if (!["sqlite", "postgres"].includes(dialect) || databaseNames.some((name) => databases[name]?.dialect !== dialect))
    throw new Error("Backup database backends must match.");
  return dialect;
}
async function encrypt(content, password, header) {
  const salt = randomBytes(16), iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", await key(password, salt), iv);
  cipher.setAAD(header);
  const encrypted = Buffer.concat([cipher.update(gzipSync(content)), cipher.final()]);
  return Buffer.concat([header, salt, iv, cipher.getAuthTag(), encrypted]);
}
async function lockedSnapshot(databases, operation, position = 0) {
  if (position === databaseNames.length) return operation();
  return databases[databaseNames[position]].transaction(() => lockedSnapshot(databases, operation, position + 1));
}
async function columns(database, table) {
  return database.prepare("SELECT column_name,data_type,is_nullable,is_identity FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=? ORDER BY ordinal_position").all(table);
}
async function validateTables(database, name) {
  const actual = (await database.prepare("SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname=current_schema()").all()).map((row) => row.tablename);
  const allowed = [...tablesByDatabase[name], ...excludedTables[name]];
  if (actual.some(table => !allowed.includes(table)) || allowed.some(table => table !== "website_bridge_nonces" && !accountingTables.has(table) && !gstTables.has(table) && !actual.includes(table)))
    fail("The database schema is not supported by this backup version.", 409);
}
async function makePostgresBackup({ databases, password, settingsKey: sourceKey }) {
  settingsKey(sourceKey);
  const payload = { version: 2, backend: "postgres", createdAt: new Date().toISOString(), settingsKey: sourceKey, databases: {} };
  // Bound the logical archive before compression; do not load an unbounded BYTEA result set.
  let bytes = Buffer.byteLength(JSON.stringify(payload));
  await lockedSnapshot(databases, async () => {
    for (const name of databaseNames) {
      const database = databases[name];
      await validateTables(database, name);
      const tables = {};
      for (const table of tablesByDatabase[name]) {
        const metadata = await columns(database, table);
        if (!metadata.length && (accountingTables.has(table) || gstTables.has(table))) continue;
        const columnNames = metadata.map((column) => column.column_name);
        const saved = { columns: columnNames, rows: [] };
        bytes += Buffer.byteLength(JSON.stringify({ [table]: saved })) + 64;
        const { size } = await database.prepare(`SELECT COALESCE(SUM(pg_column_size(t)),0) AS size FROM ${identifier(table)} t`).get();
        if (size > backupLimit - bytes) tooLarge();
        const batchSize = ["receipts", "gst_documents"].includes(table) ? 4 : ["gst_files", "gst_approvals"].includes(table) ? 1 : 500;
        for (let offset = 0; ; offset += batchSize) {
          const order = columnNames.includes("rowid") ? '"rowid"' : table === "line_items" ? '"transaction_id","product_id"' : identifier(columnNames[0]);
          const batch = await database.prepare(`SELECT ${columnNames.map(identifier).join(",")} FROM ${identifier(table)} ORDER BY ${order} LIMIT ? OFFSET ?`).all(batchSize, offset);
          for (const row of batch) {
            const cells = metadata.map((column) => column.data_type === "bytea" && row[column.column_name] !== null ? row[column.column_name].toString("base64") : row[column.column_name]);
            bytes += Buffer.byteLength(JSON.stringify(cells)) + 1;
            if (bytes > backupLimit) tooLarge();
            saved.rows.push(cells);
          }
          if (batch.length < batchSize) break;
        }
        tables[table] = saved;
      }
      payload.databases[name] = { tables };
    }
  });
  const connection = payload.databases["accounts.sqlite"].tables.woo_connection;
  if (connection.rows.length !== 1) fail("Connection settings are unavailable for backup.");
  try {
    reencryptWooSettings({ encryptedSettings: connection.rows[0][connection.columns.indexOf("encrypted_settings")], sourceKey, destinationKey: sourceKey });
  } catch { fail("The connection settings key does not match this database."); }
  const serialized = Buffer.from(JSON.stringify(payload));
  if (serialized.length > backupLimit) tooLarge();
  return encrypt(serialized, password, postgresMagic);
}
export async function makeBackup({ databases, settingsPath, settingsKey: sourceKey, password }) {
  validatePassword(password);
  if (validateDatabases(databases) === "postgres")
    return makePostgresBackup({ databases, password, settingsKey: sourceKey });
  const directory = mkdtempSync(join(tmpdir(), "opentin-backup-"));
  try {
    const files = {};
    let size = 0;
    for (const name of databaseNames) {
      const path = join(directory, name);
      await databases[name].prepare("VACUUM INTO ?").run(path);
      size += statSync(path).size;
      if (size > backupLimit) tooLarge();
      files[name] = readFileSync(path).toString("base64");
    }
    if (settingsPath) {
      try {
        if (statSync(settingsPath).size > 64 * 1024) fail("Connection settings are too large to back up.", 413);
        files["woocommerce.json"] = readFileSync(settingsPath).toString("base64");
      } catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    return encrypt(Buffer.from(JSON.stringify({ version: 1, createdAt: new Date().toISOString(), files })), password, magic);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

export async function restoreBackup({ archive, password, destination, databaseUrl, namespacePrefix, settingsKey: destinationKey }) {
  validatePassword(password);
  if (
    !Buffer.isBuffer(archive) ||
    archive.length < 53 ||
    archive.length > jsonLimit ||
    (!archive.subarray(0, 8).equals(magic) && !archive.subarray(0, 8).equals(postgresMagic))
  )
    fail("Choose a valid Minute Book encrypted backup.");
  let decoded;
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      await key(password, archive.subarray(8, 24)),
      archive.subarray(24, 36),
    );
    decipher.setAAD(archive.subarray(0, 8));
    decipher.setAuthTag(archive.subarray(36, 52));
    decoded = JSON.parse(
      gunzipSync(
        Buffer.concat([
          decipher.update(archive.subarray(52)),
          decipher.final(),
        ]),
        { maxOutputLength: archive.subarray(0, 8).equals(postgresMagic) ? backupLimit : jsonLimit },
      ).toString("utf8"),
    );
  } catch {
    fail("The backup is damaged or the passphrase is incorrect.");
  }
  if (archive.subarray(0, 8).equals(postgresMagic)) {
    if (decoded?.version !== 2 || decoded.backend !== "postgres") fail("Unsupported backup contents.");
    return restorePostgresBackup({ decoded, databaseUrl, namespacePrefix, settingsKey: destinationKey });
  }
  if (databaseUrl || namespacePrefix) fail("A SQLite archive must be restored to a new local directory.");
  if (
    decoded?.version !== 1 ||
    !decoded.files ||
    typeof decoded.files !== "object" ||
    Array.isArray(decoded.files) ||
    !decoded.files["minute-book.sqlite"] ||
    !decoded.files["store.sqlite"] ||
    !decoded.files["accounts.sqlite"] ||
    Object.keys(decoded.files).some((name) => !names.includes(name))
  )
    fail("Unsupported backup contents.");
  if (typeof destination !== "string" || !destination)
    fail("Choose a new restore directory.");
  const target = resolve(destination);
  try {
    if (readdirSync(target).length)
      fail(
        "Restore requires a new or empty directory. Existing data will not be overwritten.",
        409,
      );
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const directory = mkdtempSync(join(tmpdir(), "opentin-restore-"));
  try {
    let total = 0;
    for (const [name, base64] of Object.entries(decoded.files)) {
      if (
        typeof base64 !== "string" ||
        /[^A-Za-z0-9+/=]/.test(base64) ||
        base64.length % 4 !== 0
      )
        fail("Invalid backup file data.");
      const content = Buffer.from(base64, "base64");
      if (content.toString("base64") !== base64)
        fail("Invalid backup file data.");
      total += content.length;
      if (total > backupLimit + 65536)
        fail("Backup exceeds the supported size.");
      const path = join(directory, name);
      writeFileSync(path, content, { mode: 0o600, flag: "wx" });
      if (name.endsWith(".sqlite")) {
        const db = new DatabaseSync(path, { readOnly: true });
        try {
          if (
            db.prepare("PRAGMA integrity_check").get().integrity_check !== "ok"
          )
            fail("A backup database failed its integrity check.");
        } finally {
          db.close();
        }
      } else {
        try {
          const settings = JSON.parse(content.toString("utf8"));
          if (
            !settings ||
            typeof settings !== "object" ||
            Array.isArray(settings)
          )
            throw new Error();
        } catch {
          fail("Invalid connection settings in backup.");
        }
      }
    }
    // Restored devices must sign in again, even if an old session cookie survived.
    const accounts = new DatabaseSync(join(directory, "accounts.sqlite"));
    try {
      for (const table of excludedTables["accounts.sqlite"]) {
        if (accounts.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table))
          accounts.exec(`DELETE FROM ${identifier(table)}`);
      }
      // A restored archive must not recover authority to a third-party accounting company.
      if (accounts.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='accounting_connection'").get()) accounts.exec("DELETE FROM accounting_connection");
      if (accounts.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='erpnext_connection'").get()) accounts.exec("DELETE FROM erpnext_connection");
      if (accounts.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='gst_files'").get()) accounts.exec("UPDATE gst_files SET restored_review_required=1");
    } finally {
      accounts.close();
    }
    mkdirSync(target, { recursive: true, mode: 0o700 });
    if (readdirSync(target).length)
      fail("Restore destination changed. Choose a new directory.", 409);
    for (const name of Object.keys(decoded.files))
      writeFileSync(join(target, name), readFileSync(join(directory, name)), {
        mode: 0o600,
        flag: "wx",
      });
    return {
      directory: target,
      createdAt: decoded.createdAt,
      files: Object.keys(decoded.files),
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function validateLogicalArchive(decoded) {
  if (!object(decoded.databases) || !sameNames(Object.keys(decoded.databases), databaseNames) ||
      typeof decoded.createdAt !== "string" || !Number.isFinite(Date.parse(decoded.createdAt)))
    fail("Unsupported backup contents.");
  settingsKey(decoded.settingsKey);
  for (const name of databaseNames) {
    const database = decoded.databases[name];
    if (!object(database) || !sameNames(Object.keys(database), ["tables"]) || !object(database.tables) ||
        Object.keys(database.tables).some(table => !tablesByDatabase[name].includes(table)) || tablesByDatabase[name].some(table => !additiveTables.has(table) && !Object.hasOwn(database.tables, table)))
      fail("Unsupported backup database contents.");
    for (const table of tablesByDatabase[name]) {
      const data = database.tables[table];
      if (!data && additiveTables.has(table)) continue;
      if (!object(data) || !sameNames(Object.keys(data), ["columns", "rows"]) || !Array.isArray(data.columns) ||
          !data.columns.length || data.columns.some((column) => typeof column !== "string") ||
          new Set(data.columns).size !== data.columns.length || !Array.isArray(data.rows))
        fail("Unsupported backup table contents.");
    }
  }
}
function restoredCell(value, column) {
  if (value === null) {
    if (column.is_nullable !== "YES") fail("A required backup field is missing.");
    return null;
  }
  switch (column.data_type) {
    case "text":
      if (typeof value !== "string" || value.includes("\0")) fail("Invalid text in backup data.");
      return value;
    case "integer":
    case "bigint":
      if (!Number.isSafeInteger(value) || (column.data_type === "integer" && (value < -2_147_483_648 || value > 2_147_483_647)))
        fail("Invalid number in backup data.");
      return value;
    case "bytea": {
      if (typeof value !== "string") fail("Invalid receipt data in backup.");
      const bytes = Buffer.from(value, "base64");
      if (bytes.toString("base64") !== value) fail("Invalid receipt data in backup.");
      return bytes;
    }
    default: fail("The backup contains an unsupported database field.");
  }
}
async function restoreTable(database, table, data) {
  const metadata = await columns(database, table);
  const names = metadata.map((column) => column.column_name);
  if (!sameNames(data.columns, names)) fail("The backup schema does not match this app version.");
  const positions = names.map((name) => data.columns.indexOf(name));
  const insert = database.prepare(`INSERT INTO ${identifier(table)} (${names.map(identifier).join(",")}) VALUES (${names.map(() => "?").join(",")})`);
  for (const row of data.rows) {
    if (!Array.isArray(row) || row.length !== names.length) fail("A backup row has unsupported fields.");
    const cells = metadata.map((column, i) => restoredCell(row[positions[i]], column));
    await insert.run(...cells);
  }
  // Explicit identities preserve posting/drawer boundaries; future inserts must continue beyond them.
  for (const column of metadata.filter((column) => column.is_identity === "YES")) {
    const { sequence } = await database.prepare("SELECT pg_get_serial_sequence(?,?) AS sequence").get(`${identifier(database.namespace)}.${identifier(table)}`, column.column_name);
    const { maximum } = await database.prepare(`SELECT MAX(${identifier(column.column_name)}) AS maximum FROM ${identifier(table)}`).get();
    if (maximum !== null && (!Number.isSafeInteger(maximum) || maximum < 1)) fail("Invalid backup sequence.");
    await database.prepare("SELECT setval(?::regclass,?,?)").get(sequence, maximum ?? 1, maximum !== null);
  }
}
async function restorePostgresBackup({ decoded, databaseUrl, namespacePrefix, settingsKey: destinationKey }) {
  validateLogicalArchive(decoded);
  if (!databaseUrl) fail("Set DATABASE_URL for a PostgreSQL restore.");
  if (typeof namespacePrefix !== "string" || !/^[a-z][a-z0-9_]{0,56}$/.test(namespacePrefix))
    fail("Choose a new database namespace prefix of 1–57 lowercase letters, digits or underscores, starting with a letter.");
  settingsKey(destinationKey);
  const namespaces = [`${namespacePrefix}_demo`, `${namespacePrefix}_store`, `${namespacePrefix}_auth`];
  const reservation = await reserveNamespaces({ databaseUrl, namespaces });
  let demo, store, auth;
  const close = async () => {
    const settled = await Promise.allSettled([demo?.close(), store?.close(), auth?.close()]);
    const failure = settled.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
  };
  try {
    // These migrations come only from this installed app. No DDL or SQL is read from the archive.
    auth = await createAuth({ databaseUrl, namespace: namespaces[2], secureCookies: true, setupToken: randomBytes(32).toString("base64url") });
    await initializeAccounting(auth.database);
    await initializeGst(auth.database);
    const woo = await createWooCommerce({ settingsDatabase: auth.database, settingsKey: destinationKey, transport: async () => { throw new Error("Restore cannot contact WooCommerce."); } });
    const cleanHealth = (await auth.database.prepare("SELECT health_json FROM woo_connection WHERE id=1").get()).health_json;
    demo = await createLedger({ databaseUrl, namespace: namespaces[0], seed: false });
    store = await createStoreLedger({ databaseUrl, namespace: namespaces[1], woo });
    await createReceipts({ database: demo.database, transaction: demo.transaction });
    await createReceipts({ database: store.database, transaction: store.transaction });
    const databases = { "minute-book.sqlite": demo.database, "store.sqlite": store.database, "accounts.sqlite": auth.database };
    await lockedSnapshot(databases, async () => {
      await auth.database.exec("DELETE FROM auth_settings; DELETE FROM auth_bootstrap; DELETE FROM woo_connection;");
      await store.database.exec("DELETE FROM store_metadata;");
      if (decoded.databases["store.sqlite"].tables.financial_sync) await store.database.exec("DELETE FROM financial_sync;");
      for (const name of databaseNames) {
        const database = databases[name];
        await validateTables(database, name);
        for (const table of tablesByDatabase[name]) {
          if (decoded.databases[name].tables[table]) {
            if (accountingTables.has(table)) await database.exec(`DELETE FROM ${identifier(table)}`);
            await restoreTable(database, table, decoded.databases[name].tables[table]);
          }
        }
      }
      await auth.database.exec("DELETE FROM accounting_connection; DELETE FROM accounting_oauth_flows; DELETE FROM erpnext_connection;");
      await auth.database.exec("UPDATE gst_files SET restored_review_required=1");
      const { count } = await auth.database.prepare("SELECT COUNT(*) AS count FROM auth_users WHERE role='owner' AND disabled=0").get();
      if (count < 1) fail("The backup must contain an enabled owner account.");
      if ((await auth.database.prepare("SELECT COUNT(*) AS count FROM auth_settings").get()).count !== 1)
        fail("The backup must contain business settings.");
      const connection = await auth.database.prepare("SELECT encrypted_settings FROM woo_connection WHERE id=1").get();
      if (!connection) fail("The backup must contain connection settings.");
      let encrypted;
      try { encrypted = reencryptWooSettings({ encryptedSettings: connection.encrypted_settings, sourceKey: decoded.settingsKey, destinationKey }); }
      catch { fail("The backup connection settings could not be authenticated."); }
      await auth.database.prepare("UPDATE woo_connection SET encrypted_settings=?,revision=?,health_json=?,health_token='' WHERE id=1").run(encrypted, randomUUID(), cleanHealth);
    });
    // Reading with the destination key proves the restored settings can be used on restart.
    await woo.getSettings();
    await close();
    return { backend: "postgres", namespacePrefix, namespaces, createdAt: decoded.createdAt };
  } catch (error) {
    try { await close(); }
    finally { await reservation.drop(); }
    throw error;
  }
}
