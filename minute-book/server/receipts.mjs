import { createHash, randomUUID } from "node:crypto";
import { fail } from "./ledger.mjs";

export const receiptLimit = 4 * 1024 * 1024;
const columns =
  "id,transaction_id AS transactionId,name,mime,size,created_at AS createdAt,actor";

export function validateReceiptFile(body) {
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    Object.keys(body).some((k) => !["name", "mime", "base64"].includes(k))
  )
    fail("Send a receipt file.");
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 160 || /[\x00-\x1f\x7f/\\]/.test(name))
    fail("Use a file name of up to 160 characters without path separators.");
  if (!["image/jpeg", "image/png", "application/pdf"].includes(body.mime))
    fail("Choose a JPEG, PNG or PDF receipt.", 415);
  if (
    typeof body.base64 !== "string" ||
    body.base64.length > Math.ceil(receiptLimit / 3) * 4 ||
    /[^A-Za-z0-9+/=]/.test(body.base64) ||
    body.base64.length % 4 !== 0
  )
    fail("The receipt must be no larger than 4 MB.", 413);
  const data = Buffer.from(body.base64, "base64");
  if (!data.length || data.length > receiptLimit)
    fail("Choose a file between 1 byte and 4 MB.", 413);
  if (data.toString("base64") !== body.base64)
    fail("Send valid base64 file data.");
  const valid =
    body.mime === "image/jpeg"
      ? data.subarray(0, 3).equals(Buffer.from([255, 216, 255]))
      : body.mime === "image/png"
        ? data
            .subarray(0, 8)
            .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        : data.subarray(0, 5).toString("ascii") === "%PDF-";
  if (!valid)
    fail("The file contents do not match the selected receipt type.", 415);
  const digest = createHash("sha256").update(data).digest("hex");
  return { name, mime: body.mime, size: data.length, digest, data };
}

export async function createReceipts({ database: db, transaction }) {
  await db.transaction(() => db.exec(`CREATE TABLE IF NOT EXISTS receipts (
    id TEXT PRIMARY KEY, transaction_id TEXT NOT NULL, name TEXT NOT NULL,
    mime TEXT NOT NULL, size INTEGER NOT NULL, digest TEXT NOT NULL, data ${db.dialect === "postgres" ? "BYTEA" : "BLOB"} NOT NULL,
    created_at TEXT NOT NULL, actor TEXT NOT NULL,
    UNIQUE(transaction_id,digest)
  ); CREATE INDEX IF NOT EXISTS receipts_transaction ON receipts(transaction_id);`));
  async function expense(id) {
    if (typeof id !== "string" || id.length > 100)
      fail("Choose a valid expense.");
    if ((await transaction(id)).type !== "expense")
      fail("Receipts belong to expense entries.");
  }
  async function list(id) {
    await expense(id);
    return db
      .prepare(
        `SELECT ${columns} FROM receipts WHERE transaction_id=? ORDER BY created_at,id`,
      )
      .all(id);
  }
  async function save(id, body, actor) {
    await expense(id);
    const { name, data, digest } = validateReceiptFile(body);
    return db.transaction(async () => {
      await expense(id);
      const existing = await db
        .prepare(
          `SELECT ${columns} FROM receipts WHERE transaction_id=? AND digest=?`,
        )
        .get(id, digest);
      if (existing) return existing;
      if ((await list(id)).length >= 5)
        fail("An expense can have up to five receipt files.", 409);
      const receiptId = randomUUID();
      await db.prepare("INSERT INTO receipts VALUES(?,?,?,?,?,?,?,?,?)").run(
        receiptId,
        id,
        name,
        body.mime,
        data.length,
        digest,
        data,
        new Date().toISOString(),
        actor?.id || "local",
      );
      return db
        .prepare(`SELECT ${columns} FROM receipts WHERE id=?`)
        .get(receiptId);
    });
  }
  async function get(id) {
    const receipt = await db
      .prepare(`SELECT ${columns},data FROM receipts WHERE id=?`)
      .get(id);
    if (!receipt) fail("Receipt not found.", 404);
    return { ...receipt, data: Buffer.from(receipt.data) };
  }
  return { list, save, get };
}
