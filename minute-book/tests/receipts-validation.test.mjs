import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { validateReceiptFile, createReceipts, receiptLimit } from "../server/receipts.mjs";
import { openDatabase } from "../server/database.mjs";

const data = Buffer.from("%PDF-1.7\nsynthetic retained original");
const body = { name: " original.pdf ", mime: "application/pdf", base64: data.toString("base64") };
test("shared receipt validation returns checked canonical bytes, size and digest", () => {
  assert.deepEqual(validateReceiptFile(body), { name: "original.pdf", mime: body.mime, data, size: data.length, digest: createHash("sha256").update(data).digest("hex") });
});
test("shared receipt validation preserves filename, type, magic, canonical base64 and byte limits", () => {
  for (const patch of [{ extra: true }, { name: "../x.pdf" }, { name: "a".repeat(161) }, { name: "x\ny" }, { base64: "AB==" }, { base64: "a" }, { base64: "" }]) assert.throws(() => validateReceiptFile({ ...body, ...patch }));
  assert.throws(() => validateReceiptFile({ ...body, mime: "text/html" }), e => e.status === 415);
  assert.throws(() => validateReceiptFile({ ...body, mime: "image/png" }), e => e.status === 415);
  assert.throws(() => validateReceiptFile({ ...body, base64: Buffer.alloc(receiptLimit + 1).toString("base64") }), e => e.status === 413);
  for (const [mime, bytes] of [["image/jpeg", [255,216,255]], ["image/png", [137,80,78,71,13,10,26,10]]]) assert.deepEqual(validateReceiptFile({ ...body, mime, base64: Buffer.from(bytes).toString("base64") }).data, Buffer.from(bytes));
});
test("receipt saves still validate actual expense before examining a file", async t => {
  const database = await openDatabase(); t.after(() => database.close());
  const receipts = await createReceipts({ database, transaction: async () => { throw Object.assign(new Error("Expense missing first"), { status: 404 }); } });
  await assert.rejects(receipts.save("missing", null), /Expense missing first/);
});
