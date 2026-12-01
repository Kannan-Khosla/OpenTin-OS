import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createLedger, businessDate } from "../server/ledger.mjs";
import { findWorkspaceRecord, validateReceiving } from "../server/workspace-records.mjs";

test("receiving expense link is repeat safe and cannot double-post under new keys", async t => {
  const ledger = await createLedger({ dbPath: ":memory:", seed: false });
  t.after(() => ledger.close());
  const expense = { merchant: "Fixture supplier", amountCents: 10500, method: "card", date: businessDate(), category: "Inventory & supplies", receivingId: "17", idempotencyKey: randomUUID() };
  assert.equal(await findWorkspaceRecord(ledger, "receiving", "17"), null);
  const saved = await ledger.expense(expense);
  assert.equal((await ledger.expense(expense)).transaction.id, saved.transaction.id);
  assert.equal((await findWorkspaceRecord(ledger, "receiving", "17")).receivingId, "17");
  await assert.rejects(() => ledger.expense({ ...expense, idempotencyKey: randomUUID() }), /already has/);
  assert.equal((await ledger.report()).totals.grossExpensesCents, 10500);
  const valid = { reference: { id: "17", number: "RCV-17", supplier: "Fixture supplier", amountCents: 10500, currency: "CAD", receivedAt: new Date().toISOString() } };
  assert.equal(validateReceiving(valid, "17").amountCents, 10500);
  assert.throws(() => validateReceiving(valid, "18"));
});
