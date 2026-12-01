import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { openDatabase, postgresSql, reserveNamespaces } from "../server/database.mjs";

const databaseUrl = process.env.MINUTE_BOOK_TEST_DATABASE_URL;
const namespaceName = () => `mbtest_db_${randomUUID().replaceAll("-", "")}`;
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};

async function fixture(t, dialect) {
  const directory = await mkdtemp(join(tmpdir(), "minute-book-database-"));
  const options = { dbPath: join(directory, "book.sqlite"), namespace: namespaceName(), databaseUrl: dialect === "postgres" ? databaseUrl : undefined };
  const handles = [];
  const schemas = [options.namespace];
  const open = async () => {
    const db = await openDatabase(options);
    handles.push(db);
    return db;
  };
  t.after(async () => {
    await Promise.all(handles.map((db) => db.close()));
    if (dialect === "postgres") {
      const cleanup = await openDatabase(options);
      try { await cleanup.exec(schemas.map((name) => `DROP SCHEMA IF EXISTS "${name}" CASCADE`).join(";")); }
      finally { await cleanup.close(); }
    }
    await rm(directory, { recursive: true, force: true });
  });
  return { db: await open(), open, options, trackNamespace: (name) => schemas.push(name) };
}

test("Postgres placeholders preserve quoted SQL and camelCase result names", () => {
  assert.equal(postgresSql("SELECT '?' AS label, ? AS amountCents, \"?\" FROM t -- ?\nWHERE id=?"), "SELECT '?' AS label, $1 AS \"amountCents\", \"?\" FROM t -- ?\nWHERE id=$2");
  assert.equal(postgresSql(String.raw`SELECT E'escaped\'?' AS label, $body$? AS amountCents$body$, $$?$$, ? AS paidCents /* ? */`), String.raw`SELECT E'escaped\'?' AS label, $body$? AS amountCents$body$, $$?$$, $1 AS "paidCents" /* ? */`);
});

test("Postgres TLS configuration cannot be overridden by URL query options", async (t) => {
  const configurations = [];
  t.mock.method(pg, "Pool", function(config) {
    configurations.push(config);
    return {
      on() { return this; },
      async connect() { return { query: async () => ({ rows: [], command: "COMMIT" }), release() {} }; },
      async end() {},
    };
  });
  const previous = { DYNO: process.env.DYNO, MINUTE_BOOK_DATABASE_CA_FILE: process.env.MINUTE_BOOK_DATABASE_CA_FILE };
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });
  delete process.env.DYNO;
  delete process.env.MINUTE_BOOK_DATABASE_CA_FILE;
  const remote = await openDatabase({ databaseUrl: "postgres://fixture:synthetic@database.example.test/book?ssl=false&sslmode=no-verify&host=localhost&options=-c%20search_path%3Dpublic", namespace: namespaceName() });
  await remote.close();
  assert.equal(new URL(configurations[0].connectionString).search, "");
  const remoteParameters = new pg.Client(configurations[0]).connectionParameters;
  assert.equal(remoteParameters.host, "database.example.test");
  assert.equal(remoteParameters.ssl.rejectUnauthorized, true);

  process.env.DYNO = "web.fixture";
  process.env.MINUTE_BOOK_DATABASE_CA_FILE = "/nonexistent/minute-book-test-only-ca.pem";
  const local = await openDatabase({ databaseUrl: "postgres://fixture:synthetic@127.0.0.1/book?host=database.example.test&ssl=true", namespace: namespaceName() });
  await local.close();
  const localParameters = new pg.Client(configurations[1]).connectionParameters;
  assert.equal(localParameters.host, "127.0.0.1");
  assert.equal(localParameters.ssl, false);
  await assert.rejects(openDatabase({ databaseUrl: "postgres://fixture:synthetic@database.example.test/book" }), /CA file is unavailable/);
  assert.equal(configurations.length, 2);
});

test("namespace validation rejects invalid or duplicate destinations before connecting", async () => {
  await assert.rejects(openDatabase({ namespace: 'unsafe";DROP SCHEMA public;' }), /Invalid database namespace/);
  await assert.rejects(reserveNamespaces({ namespaces: ["one"] }), /PostgreSQL is required/);
  await assert.rejects(reserveNamespaces({ databaseUrl: "postgres://127.0.0.1/book", namespaces: ["one", "one"] }), /distinct database namespaces/);
  await assert.rejects(reserveNamespaces({ databaseUrl: "postgres://127.0.0.1/book", namespaces: ["one", "not-a-name"] }), /Invalid database namespace/);
});

for (const dialect of ["sqlite", ...(process.env.MINUTE_BOOK_TEST_DATABASE_URL ? ["postgres"] : [])]) {
  test(`${dialect} transactions are isolated, reentrant, and rollback all writes`, async () => {
    const namespace = `mbtest_db_${randomUUID().replaceAll("-", "")}`;
    const options = { namespace, databaseUrl: dialect === "postgres" ? process.env.MINUTE_BOOK_TEST_DATABASE_URL : undefined };
    const db = await openDatabase(options);
    const second = dialect === "postgres" ? await openDatabase(options) : db;
    try {
      await db.exec("CREATE TABLE tally (id TEXT PRIMARY KEY, amount INTEGER NOT NULL)");
      await db.prepare("INSERT INTO tally VALUES(?,?)").run("one", 0);
      await Promise.all(Array.from({ length: 12 }, (_, index) => (index % 2 ? second : db).transaction(async () => {
        const connection = index % 2 ? second : db;
        const before = await connection.prepare("SELECT amount AS amountCents FROM tally WHERE id=?").get("one");
        await new Promise((done) => setTimeout(done, 1));
        await connection.transaction(() => connection.prepare("UPDATE tally SET amount=? WHERE id=?").run(before.amountCents + 1, "one"));
      })));
      assert.equal((await db.prepare("SELECT amount FROM tally").get()).amount, 12);
      await assert.rejects(db.transaction(async () => {
        await db.prepare("UPDATE tally SET amount=?").run(500);
        throw new Error("cancel this transaction");
      }), /cancel this/);
      assert.equal((await second.prepare("SELECT amount FROM tally").get()).amount, 12);
      if (dialect === "postgres") {
        await second.close();
        const reopened = await openDatabase(options);
        assert.equal((await reopened.prepare("SELECT amount FROM tally").get()).amount, 12);
        await reopened.close();
      }
    } finally {
      if (dialect === "postgres") await db.exec(`DROP SCHEMA "${namespace}" CASCADE`);
      if (second !== db) await second.close();
      await db.close();
    }
  });

  test(`${dialect} close drains admitted work and rejects new work without aborting a transaction`, async (t) => {
    const { db, open } = await fixture(t, dialect);
    await db.exec("CREATE TABLE work (id INTEGER PRIMARY KEY)");
    const entered = deferred();
    const proceed = deferred();
    const first = db.transaction(async () => {
      assert.equal(db.isTransaction, true);
      entered.resolve();
      await proceed.promise;
      await assert.rejects(db.close(), /active transaction/);
      await db.prepare("INSERT INTO work VALUES(?)").run(1);
    });
    await entered.promise;
    assert.equal(db.isTransaction, false);
    const queued = db.transaction(() => db.prepare("INSERT INTO work VALUES(?)").run(2));
    const closing = db.close();
    try {
      await assert.rejects(db.prepare("SELECT * FROM work").all(), /Database is closed/);
      await assert.rejects(db.transaction(() => {}), /Database is closed/);
    } finally { proceed.resolve(); }
    await Promise.all([first, queued, closing, db.close()]);
    const reopened = await open();
    assert.deepEqual((await reopened.prepare("SELECT id FROM work ORDER BY id").all()).map((row) => row.id), [1, 2]);
  });

  test(`${dialect} detached transaction work cannot reuse a committed context`, async (t) => {
    const { db } = await fixture(t, dialect);
    await db.exec("CREATE TABLE tally (amount INTEGER NOT NULL)");
    const proceed = deferred();
    let detached;
    await db.transaction(async () => {
      await db.prepare("INSERT INTO tally VALUES(?)").run(1);
      detached = proceed.promise.then(() => {
        assert.equal(db.isTransaction, false);
        return db.prepare("UPDATE tally SET amount=?").run(99);
      });
    });
    proceed.resolve();
    await assert.rejects(detached, /Transaction context has expired/);
    assert.equal((await db.prepare("SELECT amount FROM tally").get()).amount, 1);
  });
}

test("Postgres concurrent startup and restore reservations never overwrite an existing schema", { skip: !databaseUrl }, async (t) => {
  const { db, options, trackNamespace } = await fixture(t, "postgres");
  const concurrentNamespace = namespaceName();
  trackNamespace(concurrentNamespace);
  const attempts = await Promise.allSettled(Array.from({ length: 8 }, () => openDatabase({ databaseUrl, namespace: concurrentNamespace })));
  const starts = attempts.filter((entry) => entry.status === "fulfilled").map((entry) => entry.value);
  try {
    for (const attempt of attempts) assert.equal(attempt.status, "fulfilled", attempt.reason?.message);
    await starts[0].exec("CREATE TABLE preserved (amount INTEGER NOT NULL); INSERT INTO preserved VALUES(42)");
  }
  finally { await Promise.all(starts.map((entry) => entry.close())); }
  const newName = namespaceName();
  trackNamespace(newName);
  await assert.rejects(reserveNamespaces({ databaseUrl, namespaces: [newName, concurrentNamespace] }), (error) => error.status === 409);
  assert.equal((await db.prepare("SELECT count(*) AS total FROM pg_catalog.pg_namespace WHERE nspname=?").get(newName)).total, 0);
  assert.equal((await db.prepare(`SELECT amount FROM "${concurrentNamespace}".preserved`).get()).amount, 42);

  const names = [namespaceName(), namespaceName(), namespaceName()];
  names.forEach(trackNamespace);
  const outcomes = await Promise.allSettled([
    reserveNamespaces({ databaseUrl, namespaces: names }),
    reserveNamespaces({ databaseUrl, namespaces: [...names].reverse() }),
  ]);
  assert.equal(outcomes.filter((entry) => entry.status === "fulfilled").length, 1);
  assert.equal(outcomes.find((entry) => entry.status === "rejected").reason.status, 409);
  const reservation = outcomes.find((entry) => entry.status === "fulfilled").value;
  t.after(() => reservation.drop());
  const restored = await openDatabase({ ...options, namespace: names[0] });
  try { await restored.exec("CREATE TABLE restored (id INTEGER PRIMARY KEY); INSERT INTO restored VALUES(1)"); }
  finally { await restored.close(); }
  await Promise.all([reservation.drop(), reservation.drop()]);
  for (const name of names) assert.equal((await db.prepare("SELECT count(*) AS total FROM pg_catalog.pg_namespace WHERE nspname=?").get(name)).total, 0);
});

test("Postgres reservation cleanup refuses a replacement schema and keeps the other owned schemas", { skip: !databaseUrl }, async (t) => {
  const { db, trackNamespace } = await fixture(t, "postgres");
  const names = [namespaceName(), namespaceName()];
  names.forEach(trackNamespace);
  const reservation = await reserveNamespaces({ databaseUrl, namespaces: names });
  await db.exec(`DROP SCHEMA "${names[1]}"; CREATE SCHEMA "${names[1]}"`);
  await assert.rejects(reservation.drop(), (error) => error.status === 409 && /replaced/.test(error.message));
  for (const name of names) assert.equal((await db.prepare("SELECT count(*) AS total FROM pg_catalog.pg_namespace WHERE nspname=?").get(name)).total, 1);
});

test("Postgres rejects unsafe integers and a caught statement failure cannot report a committed transaction", { skip: !databaseUrl }, async (t) => {
  const { db } = await fixture(t, "postgres");
  assert.equal((await db.prepare("SELECT 9007199254740991::bigint AS amountCents").get()).amountCents, Number.MAX_SAFE_INTEGER);
  await assert.rejects(db.prepare("SELECT 9007199254740992::bigint AS amountCents").get(), /integer exceeds/);
  await assert.rejects(db.prepare("SELECT 1.25::numeric AS amountCents").get(), /integer exceeds/);
  await db.exec("CREATE TABLE tally (id INTEGER PRIMARY KEY)");
  await assert.rejects(db.transaction(async () => {
    await db.prepare("INSERT INTO tally VALUES(?)").run(1);
    await assert.rejects(db.prepare("INSERT INTO tally VALUES(?)").run(1), /duplicate key/);
  }), /aborted and rolled back/);
  assert.equal((await db.prepare("SELECT count(*) AS total FROM tally").get()).total, 0);
});
