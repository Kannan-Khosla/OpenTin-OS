import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync, readFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import pg from "pg";

const sqliteQueues = new Map();

function mutex() {
  let tail = Promise.resolve();
  return async (operation) => {
    const previous = tail;
    let unlock;
    tail = new Promise((done) => { unlock = done; });
    await previous;
    try { return await operation(); } finally { unlock(); }
  };
}

// Only application SQL reaches this adapter; values always remain parameters.
export function postgresSql(sql) {
  let index = 0;
  const translate = (part) => part
      .replace(/\bAS\s+([A-Za-z_][A-Za-z_0-9]*)/gi, (match, name) => /[a-z]/.test(name) && /[A-Z]/.test(name) ? `AS "${name}"` : match)
      .replace(/\?/g, () => `$${++index}`);
  const quoted = /\b[eE]'(?:''|\\[\s\S]|[^'\\])*'|'(?:''|[^'])*'|"(?:""|[^"])*"|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/|(\$(?:[A-Za-z_][A-Za-z_0-9]*)?\$)[\s\S]*?\1/g;
  let result = "";
  let start = 0;
  for (const token of sql.matchAll(quoted)) {
    result += translate(sql.slice(start, token.index)) + token[0];
    start = token.index + token[0].length;
  }
  return result + translate(sql.slice(start));
}

function integer(value) {
  const result = Number(value);
  if (!Number.isSafeInteger(result)) throw new Error("Database integer exceeds the supported range.");
  return result;
}

function postgresConfig(databaseUrl) {
  const url = new URL(databaseUrl);
  if (!["postgres:", "postgresql:"].includes(url.protocol)) throw new Error("DATABASE_URL must be a PostgreSQL URL.");
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  // pg merges URL options after explicit config; no URL option may replace the
  // verified TLS policy, hostname, search path, or connection timeouts below.
  url.search = "";
  const caFile = local ? "" : process.env.MINUTE_BOOK_DATABASE_CA_FILE || (process.env.DYNO ? "/usr/lib/ssl/certs/ca-certificates.crt" : "");
  if (caFile && !existsSync(caFile)) throw new Error("The configured database CA file is unavailable.");
  return {
    connectionString: url.href,
    ssl: local ? false : { rejectUnauthorized: true, ...(caFile ? { ca: readFileSync(caFile, "utf8") } : {}) },
    max: 2,
    connectionTimeoutMillis: 10000,
    idleTimeoutMillis: 30000,
    application_name: "opentin-minute-book",
    types: { getTypeParser: (oid, format) => [20, 1700].includes(oid) && format !== "binary" ? integer : pg.types.getTypeParser(oid, format) },
  };
}

function validateNamespace(namespace) {
  if (typeof namespace !== "string" || !/^[a-z][a-z0-9_]{0,62}$/.test(namespace)) throw new Error("Invalid database namespace.");
}

function createPool(databaseUrl) {
  const pool = new pg.Pool(postgresConfig(databaseUrl));
  pool.on("error", (error) => console.error("Database connection lost:", error.code || error.name));
  return pool;
}

async function lockNamespaces(client, namespaces) {
  for (const namespace of [...namespaces].sort()) {
    await client.query("SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))", [namespace]);
  }
}

async function schemaTransaction(pool, namespaces, operation) {
  const client = await pool.connect();
  let releaseError;
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL statement_timeout TO '15000ms'");
    await lockNamespaces(client, namespaces);
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch (rollbackError) { releaseError = rollbackError; }
    throw error;
  } finally { client.release(releaseError); }
}

function namespaceConflict(message) {
  return Object.assign(new Error(message), { status: 409, code: "namespace_conflict" });
}

export async function reserveNamespaces({ databaseUrl, namespaces } = {}) {
  if (!databaseUrl) throw new Error("PostgreSQL is required to reserve database namespaces.");
  if (!Array.isArray(namespaces) || !namespaces.length || new Set(namespaces).size !== namespaces.length) throw new Error("Provide distinct database namespaces to reserve.");
  const names = [...namespaces];
  names.forEach(validateNamespace);
  const pool = createPool(databaseUrl);
  let owned;
  try {
    owned = await schemaTransaction(pool, names, async (client) => {
      const reservations = [];
      for (const name of names) {
        // Plain CREATE is deliberate: a restore can never enter an old schema.
        await client.query(`CREATE SCHEMA "${name}"`);
        const { rows } = await client.query("SELECT oid::text AS oid FROM pg_catalog.pg_namespace WHERE nspname=$1", [name]);
        reservations.push({ name, oid: rows[0].oid });
      }
      return reservations;
    });
  } catch (error) {
    if (["42P06", "23505"].includes(error.code)) throw namespaceConflict("One or more destination database namespaces already exist.");
    throw error;
  } finally { await pool.end(); }

  let dropped = false;
  let cleanup;
  return {
    namespaces: [...names],
    drop() {
      if (dropped) return Promise.resolve();
      if (cleanup) return cleanup;
      cleanup = (async () => {
        const cleanupPool = createPool(databaseUrl);
        try {
          await schemaTransaction(cleanupPool, names, async (client) => {
            const remaining = [];
            for (const { name, oid } of owned) {
              const { rows } = await client.query("SELECT oid::text AS oid FROM pg_catalog.pg_namespace WHERE nspname=$1", [name]);
              if (!rows.length) continue;
              if (rows[0].oid !== oid) throw namespaceConflict("A reserved database namespace was replaced; cleanup was refused.");
              remaining.push(name);
            }
            for (const name of remaining) await client.query(`DROP SCHEMA "${name}" CASCADE`);
          });
          dropped = true;
        } finally { await cleanupPool.end(); }
      })().finally(() => { cleanup = undefined; });
      return cleanup;
    },
  };
}

export async function openDatabase({ dbPath = ":memory:", databaseUrl, namespace = "minute_book_demo" } = {}) {
  validateNamespace(namespace);
  const context = new AsyncLocalStorage();
  let closing = false;
  let closePromise;
  const transactionContext = () => {
    const active = context.getStore();
    if (active && !active.active) throw new Error("Transaction context has expired.");
    return active;
  };
  const ensureOpen = () => {
    if (closing) throw new Error("Database is closed.");
  };
  if (!databaseUrl) {
    if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    const raw = new DatabaseSync(dbPath);
    try { raw.exec("PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;"); }
    catch (error) { raw.close(); throw error; }
    const queueKey = dbPath === ":memory:" ? Symbol() : resolve(dbPath);
    const queue = sqliteQueues.get(queueKey) || { run: mutex(), references: 0 };
    queue.references++;
    sqliteQueues.set(queueKey, queue);
    const execute = (operation) => {
      if (transactionContext()) return operation();
      ensureOpen();
      return queue.run(operation);
    };
    const db = {
      dialect: "sqlite", namespace,
      get isTransaction() { return Boolean(context.getStore()?.active); },
      exec: async (sql) => execute(() => raw.exec(sql)),
      prepare(sql) {
        return {
          get: async (...values) => execute(() => raw.prepare(sql).get(...values)),
          all: async (...values) => execute(() => raw.prepare(sql).all(...values)),
          run: async (...values) => execute(() => raw.prepare(sql).run(...values)),
        };
      },
      transaction: async (operation) => {
        if (transactionContext()) return operation();
        ensureOpen();
        return queue.run(async () => {
          const active = { active: true };
          try {
            raw.exec("BEGIN IMMEDIATE");
            try { const result = await context.run(active, operation); raw.exec("COMMIT"); return result; }
            catch (error) { raw.exec("ROLLBACK"); throw error; }
          } finally { active.active = false; }
        });
      },
      close: async () => {
        if (context.getStore()?.active) throw new Error("Cannot close a database from its active transaction.");
        if (!closePromise) {
          closing = true;
          closePromise = queue.run(() => {
            raw.close();
            if (--queue.references === 0) sqliteQueues.delete(queueKey);
          });
        }
        return closePromise;
      },
    };
    return db;
  }
  const pool = createPool(databaseUrl);
  const schema = `"${namespace}"`;
  let inFlight = 0;
  let drained;
  const checkout = async (operation) => {
    const active = transactionContext();
    if (active) return operation(active.client);
    ensureOpen();
    inFlight++;
    let client;
    try {
      client = await pool.connect();
      await client.query(`SET search_path TO ${schema}, pg_catalog`);
      await client.query("SET statement_timeout TO '15000ms'");
      return await operation(client);
    } finally {
      client?.release();
      if (--inFlight === 0) drained?.();
    }
  };
  try { await schemaTransaction(pool, [namespace], (client) => client.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`)); }
  catch (error) { await pool.end(); throw error; }
  const db = {
    dialect: "postgres", namespace,
    get isTransaction() { return Boolean(context.getStore()?.active); },
    exec: async (sql) => checkout((client) => client.query(sql)),
    prepare(sql) {
      const translated = postgresSql(sql);
      const query = (values) => checkout((client) => client.query(translated, values));
      return {
        get: async (...values) => (await query(values)).rows[0],
        all: async (...values) => (await query(values)).rows,
        run: async (...values) => { const result = await query(values); return { changes: result.rowCount, lastInsertRowid: result.rows[0]?.sequence ?? result.rows[0]?.rowid }; },
      };
    },
    transaction: async (operation) => {
      if (transactionContext()) return operation();
      return checkout(async (client) => {
        await client.query("BEGIN");
        const active = { active: true, client };
        try {
          // A business book has one writer at a time, including overlapping releases.
          await lockNamespaces(client, [namespace]);
          let result;
          try { result = await context.run(active, operation); }
          finally { active.active = false; }
          const commit = await client.query("COMMIT");
          if (commit.command === "ROLLBACK") throw new Error("The database transaction was aborted and rolled back.");
          return result;
        } catch (error) {
          try { await client.query("ROLLBACK"); } catch { /* Preserve the operation failure. */ }
          throw error;
        } finally { active.active = false; }
      });
    },
    close: async () => {
      if (context.getStore()?.active) throw new Error("Cannot close a database from its active transaction.");
      if (!closePromise) {
        closing = true;
        closePromise = (async () => {
          if (inFlight) await new Promise((done) => { drained = done; });
          await pool.end();
        })();
      }
      return closePromise;
    },
  };
  return db;
}
