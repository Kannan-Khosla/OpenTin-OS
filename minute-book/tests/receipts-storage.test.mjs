import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../server/database.mjs";
import { createReceipts } from "../server/receipts.mjs";

const databaseUrl = process.env.MINUTE_BOOK_TEST_DATABASE_URL;
if (databaseUrl && !["127.0.0.1", "localhost", "[::1]"].includes(new URL(databaseUrl).hostname))
  throw new Error("PostgreSQL receipt fixtures require a local test database.");
for (const postgres of [false, true]) {
  test(`${postgres ? "PostgreSQL" : "SQLite"} receipts preserve bytes and serialize duplicate uploads and the five-file cap`, { skip: postgres && !databaseUrl }, async (t) => {
    const namespace = `receipt_test_${randomBytes(8).toString("hex")}`;
    const directory = postgres ? null : await mkdtemp(join(tmpdir(), "minute-book-receipts-"));
    const options = postgres ? { databaseUrl, namespace } : { dbPath: join(directory, "book.sqlite") };
    const first = await openDatabase(options); const second = await openDatabase(options);
    t.after(async () => {
      try { if (postgres) await first.exec(`DROP SCHEMA "${namespace}" CASCADE`); }
      finally {
        await Promise.all([first.close(), second.close()]);
        if (directory) await rm(directory, { recursive: true, force: true });
      }
    });
    const transaction = async (id) => {
      if (!["expense-one", "expense-two"].includes(id)) throw Object.assign(new Error("Expense not found."), { status: 404 });
      return { id, type: "expense" };
    };
    const a = await createReceipts({ database: first, transaction });
    const b = await createReceipts({ database: second, transaction });
    const bytes = (i) => Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 255, i]);
    const file = (i) => ({ name: `receipt-${i}.png`, mime: "image/png", base64: bytes(i).toString("base64") });
    const actor = { id: "fixture-actor" };
    const duplicate = await Promise.all([a.save("expense-one", file(1), actor), b.save("expense-one", file(1), actor)]);
    assert.equal(duplicate[0].id, duplicate[1].id);
    assert.equal(duplicate[0].transactionId, "expense-one"); assert.equal(duplicate[0].actor, actor.id);
    assert.equal(typeof duplicate[0].createdAt, "string");
    assert.deepEqual((await b.get(duplicate[0].id)).data, bytes(1));
    const uploads = await Promise.allSettled(Array.from({ length: 7 }, (_, i) => (i % 2 ? a : b).save("expense-one", file(i + 2), actor)));
    assert.equal(uploads.filter((r) => r.status === "fulfilled").length, 4);
    assert.ok(uploads.filter((r) => r.status === "rejected").every((r) => r.reason.status === 409));
    assert.equal((await a.list("expense-one")).length, 5);
    const separate = await b.save("expense-two", file(1), actor);
    assert.notEqual(separate.id, duplicate[0].id);
    await assert.rejects(a.save("expense-two", { ...file(2), mime: "application/pdf" }, actor), (error) => error.status === 415);
    await assert.rejects(a.list("missing"), (error) => error.status === 404);
    assert.equal((await b.list("expense-two")).length, 1);
  });
}
