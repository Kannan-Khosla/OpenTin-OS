import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReceipts, receiptLimit } from "../server/receipts.mjs";
import { openDatabase } from "../server/database.mjs";
import { makeBackup, restoreBackup } from "../server/backup.mjs";
import { initializeAccounting } from "../server/accounting.mjs";

test("private receipts validate bytes, bound uploads, deduplicate and stay linked to expenses", async () => {
  const db = await openDatabase({dbPath: ":memory:"});
  try {
    const receipts = await createReceipts({
      database: db,
      transaction: (id) => {
        if (id === "missing") throw Object.assign(new Error(), { status: 404 });
        return { type: id === "expense" ? "expense" : "sale" };
      },
    });
    const body = {
      name: "receipt.pdf",
      mime: "application/pdf",
      base64: Buffer.from("%PDF-1.4\nfixture").toString("base64"),
    };
    const saved = await receipts.save("expense", body, { id: "owner" });
    assert.equal((await receipts.save("expense", body, { id: "owner" })).id, saved.id);
    assert.equal((await receipts.list("expense")).length, 1);
    assert.equal((await receipts.get(saved.id)).data.toString(), "%PDF-1.4\nfixture");
    assert.equal((await receipts.list("expense"))[0].data, undefined);
    await assert.rejects(() => receipts.save("sale", body), /expense/);
    await assert.rejects(
      () => receipts.save("expense", { ...body, mime: "image/png" }),
      /contents/,
    );
    await assert.rejects(
      () => receipts.save("expense", { ...body, name: "../../private" }),
      /name/,
    );
    await assert.rejects(
      () =>
        receipts.save("expense", {
          ...body,
          base64: Buffer.alloc(receiptLimit + 1).toString("base64"),
        }),
      /4 MB/,
    );
    for (let i = 0; i < 4; i++)
      await receipts.save("expense", {
        ...body,
        base64: Buffer.from("%PDF-" + i).toString("base64"),
      });
    await assert.rejects(
      () =>
        receipts.save("expense", {
          ...body,
          base64: Buffer.from("%PDF-extra").toString("base64"),
        }),
      /five/,
    );
  } finally {
    await db.close();
  }
});

test("encrypted backup restores consistent private databases, rejects tampering and never overwrites data", async () => {
  const directory = mkdtempSync(join(tmpdir(), "opentin-backup-test-"));
  const dbs = Object.fromEntries(await Promise.all(
    ["minute-book.sqlite", "store.sqlite", "accounts.sqlite"].map(async (name) => [name, await openDatabase({dbPath: ":memory:"})]),
  ));
  try {
    for (const db of Object.values(dbs))
      await db.exec(
        "CREATE TABLE fixture(value TEXT); INSERT INTO fixture VALUES('saved');",
      );
    await dbs["accounts.sqlite"].exec(
      "CREATE TABLE auth_sessions(id TEXT); INSERT INTO auth_sessions VALUES('old-session'); CREATE TABLE auth_bootstrap(token_hash TEXT); INSERT INTO auth_bootstrap VALUES('old-bootstrap');",
    );
    await initializeAccounting(dbs["accounts.sqlite"]);
    await dbs["accounts.sqlite"].prepare("UPDATE accounting_connection SET encrypted_settings=? WHERE id='quickbooks'").run("opaque synthetic authorization only");
    await dbs["accounts.sqlite"].prepare("INSERT INTO accounting_oauth_flows VALUES(?,?,?,?,?)").run("a".repeat(64), "synthetic-owner", "sandbox", "2030-01-01T00:00:00Z", "2026-10-27T00:00:00Z");
    await dbs["accounts.sqlite"].prepare("INSERT INTO accounting_documents VALUES(?,?,?,?,?,?,?,?,?)").run("review-draft", "demo", null, "expense", "draft", 1, '{"description":"Preserve this review draft"}', "2026-10-27", "2026-10-27");
    await dbs["accounts.sqlite"].prepare("INSERT INTO erpnext_connection VALUES(?,?,?,?,?,?,?)").run("erpnext", "synthetic-fingerprint", "Fixture Company", "CAD", "{}", "2026-10-28", 0);
    await dbs["accounts.sqlite"].prepare("INSERT INTO erpnext_documents VALUES(?,?,?,?,?,?,?,?,?)").run("erp-review-draft", "store", null, "expense", "draft", 1, '{"description":"Preserve ERPNext review draft"}', "2026-10-28", "2026-10-28");
    await dbs["accounts.sqlite"].prepare("INSERT INTO erpnext_mappings VALUES(?,?,?,?,?)").run("erpnext", 1, '{"expenseAccountId":"Expense - FC"}', "fixture-company", "2026-10-28");
    const settingsPath = join(directory, "woocommerce.json");
    writeFileSync(
      settingsPath,
      JSON.stringify({ consumerSecret: "synthetic-secret" }),
    );
    const password = "a distinct backup passphrase";
    const archive = await makeBackup({
      databases: dbs,
      settingsPath,
      password,
    });
    assert.equal(archive.includes(Buffer.from("synthetic-secret")), false);
    const destination = join(directory, "restored");
    await restoreBackup({ archive, password, destination });
    const restored = new DatabaseSync(join(destination, "accounts.sqlite"), {
      readOnly: true,
    });
    assert.equal(
      restored.prepare("SELECT value FROM fixture").get().value,
      "saved",
    );
    assert.equal(
      restored.prepare("SELECT COUNT(*) AS n FROM auth_sessions").get().n,
      0,
    );
    assert.equal(restored.prepare("SELECT COUNT(*) AS n FROM auth_bootstrap").get().n, 0);
    assert.equal(restored.prepare("SELECT COUNT(*) AS n FROM accounting_connection").get().n, 0);
    assert.equal(restored.prepare("SELECT COUNT(*) AS n FROM accounting_oauth_flows").get().n, 0);
    assert.equal(JSON.parse(restored.prepare("SELECT document_json FROM accounting_documents").get().document_json).description, "Preserve this review draft");
    assert.equal(restored.prepare("SELECT COUNT(*) AS n FROM erpnext_connection").get().n, 0);
    assert.equal(JSON.parse(restored.prepare("SELECT document_json FROM erpnext_documents").get().document_json).description, "Preserve ERPNext review draft");
    assert.equal(restored.prepare("SELECT revision FROM erpnext_mappings").get().revision, 1);
    restored.close();
    assert.equal(
      JSON.parse(readFileSync(join(destination, "woocommerce.json"), "utf8"))
        .consumerSecret,
      "synthetic-secret",
    );
    await assert.rejects(
      restoreBackup({ archive, password, destination }),
      /empty directory/,
    );
    await assert.rejects(
      restoreBackup({
        archive,
        password: "this is the wrong passphrase",
        destination: join(directory, "bad"),
      }),
      /incorrect/,
    );
    const damaged = Buffer.from(archive);
    damaged[damaged.length - 1] ^= 1;
    await assert.rejects(
      restoreBackup({
        archive: damaged,
        password,
        destination: join(directory, "bad"),
      }),
      /damaged/,
    );
  } finally {
    await Promise.all(Object.values(dbs).map((db) => db.close()));
    rmSync(directory, { recursive: true, force: true });
  }
});
