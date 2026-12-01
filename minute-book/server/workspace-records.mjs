import { fail } from "./ledger.mjs";

export function workspaceRecordId(value) {
  if (typeof value !== "string" || !/^[1-9]\d{0,14}$/.test(value)) fail("Choose a valid linked record.");
  return value;
}

export function validateReceiving(value, id) {
  const row = value?.reference;
  if (!row || String(row.id) !== id || row.currency !== "CAD" ||
      ![row.number, row.supplier].every(text => typeof text === "string" && text.length <= 200 && !/[\u0000-\u001f]/u.test(text)) ||
      (row.amountCents !== undefined && (!Number.isSafeInteger(row.amountCents) || row.amountCents < 0 || row.amountCents > 100000000)) ||
      !Number.isFinite(Date.parse(row.receivedAt))) fail("The inventory receiving reference could not be verified.", 502);
  return { id, number: row.number, supplier: row.supplier, currency: "CAD", receivedAt: row.receivedAt, ...(row.amountCents !== undefined ? { amountCents: row.amountCents } : {}) };
}

export async function findWorkspaceRecord(book, kind, id) {
  workspaceRecordId(id);
  const db = book.database;
  if (kind === "receiving") {
    const row = await db.prepare("SELECT transaction_id FROM expense_receiving_links WHERE receiving_id=?").get(id);
    return row ? book.transaction(row.transaction_id) : null;
  }
  const field = db.dialect === "postgres" ? "record_json::jsonb ->> 'wooOrderId'" : "json_extract(record_json,'$.wooOrderId')";
  const row = await db.prepare(`SELECT id FROM book_records WHERE type='sale' AND ${field}=? ORDER BY created_at LIMIT 1`).get(id);
  return row ? book.transaction(row.id) : null;
}
