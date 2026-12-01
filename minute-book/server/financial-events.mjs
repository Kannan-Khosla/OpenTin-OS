import { createHash } from "node:crypto";
import { businessDate, fail } from "./ledger.mjs";

const stable = value => JSON.stringify(value, (_, item) => item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const digest = value => createHash("sha256").update(stable(value)).digest("hex");
const iso = value => typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value) && Number.isFinite(Date.parse(value));
const id = value => typeof value === "string" && /^[1-9]\d{0,14}$/.test(value);
const eventId = value => typeof value === "string" && /^[A-Za-z0-9:_.-]{1,160}$/.test(value);

export async function createFinancialEvents({ database: db, book, woo }) {
  await db.exec(`CREATE TABLE IF NOT EXISTS external_financial_events (
    event_id TEXT PRIMARY KEY, cursor BIGINT NOT NULL UNIQUE, payload_hash TEXT NOT NULL,
    payload_json TEXT NOT NULL, transaction_id TEXT, disposition TEXT NOT NULL
  ); CREATE TABLE IF NOT EXISTS financial_sync (
    id INTEGER PRIMARY KEY CHECK(id=1), cursor BIGINT NOT NULL DEFAULT 0, store_url TEXT NOT NULL DEFAULT '',
    start_at TEXT NOT NULL DEFAULT '', last_success TEXT, last_error TEXT NOT NULL DEFAULT ''
  ); INSERT INTO financial_sync(id) VALUES(1) ON CONFLICT(id) DO NOTHING;`);
  const state = async () => {
    const row = await db.prepare("SELECT * FROM financial_sync WHERE id=1").get();
    return { cursor: row.cursor, startAt: row.start_at || null, lastSuccessAt: row.last_success, lastError: row.last_error, configured: Boolean(row.start_at) };
  };
  async function reconcile() {
    const settings = await woo.getSettings();
    if (!settings.connected || !settings.capabilities.financialEvents) return state();
    const before = await db.prepare("SELECT * FROM financial_sync WHERE id=1").get();
    try {
      const page = await woo.financialEvents(before.cursor, settings.settingsRevision);
      if (!page || !Array.isArray(page.events) || page.events.length > 100 || !iso(page.startAt) || typeof page.hasMore !== "boolean" ||
          !Number.isSafeInteger(page.nextCursor) || page.nextCursor < before.cursor ||
          page.nextCursor !== (page.events.at(-1)?.cursor ?? before.cursor) || page.hasMore && !page.events.length) fail("The financial feed returned an invalid page.", 502);
      await db.transaction(async () => {
        const current = await db.prepare("SELECT * FROM financial_sync WHERE id=1").get();
        if (current.cursor !== before.cursor) return;
        const connection = await woo.getSettings();
        if (connection.storeUrl !== settings.storeUrl || connection.settingsRevision !== settings.settingsRevision) fail("The store connection changed during reconciliation. Retry the same feed page.", 409);
        if ((current.store_url && current.store_url !== settings.storeUrl) || (current.start_at && current.start_at !== page.startAt)) fail("Financial reporting source or start date changed. Reconcile before importing.", 409);
        let cursor = current.cursor;
        for (const event of page.events) {
          if (!event || !Number.isSafeInteger(event.cursor) || event.cursor <= cursor || !eventId(event.eventId) || !id(event.orderId) ||
              !["payment", "refund"].includes(event.kind) || !["website", "minute_book"].includes(event.channel) ||
              !["cash", "card", "etransfer"].includes(event.method) || event.currency !== "CAD" || event.paymentVerified !== true ||
              !Number.isSafeInteger(event.amountCents) || event.amountCents <= 0 || event.amountCents > 100000000 ||
              !iso(event.occurredAt) || Date.parse(event.occurredAt) < Date.parse(page.startAt) || typeof event.orderNumber !== "string" || event.orderNumber.length > 100 || /[\x00-\x1f\x7f]/.test(event.orderNumber) ||
              (event.kind === "payment" ? event.eventId !== `wc:${event.orderId}:paid` : !/^wc:[1-9]\d{0,14}:refund$/.test(event.eventId)) ||
              (event.kind === "refund" ? event.parentEventId !== `wc:${event.orderId}:paid` : event.parentEventId !== null) ||
              (event.channel === "minute_book" ? !/^[0-9a-f-]{36}$/i.test(event.sourceSaleId || "") : event.sourceSaleId !== null)) fail("A financial event could not be verified. No entries from this page were posted.", 502);
          cursor = event.cursor;
          const hash = digest(event);
          const prior = await db.prepare("SELECT payload_hash FROM external_financial_events WHERE event_id=?").get(event.eventId);
          if (prior) { if (prior.payload_hash !== hash) fail("A previously imported financial event changed. Review the source.", 409); continue; }
          let transactionId = null;
          if (event.channel === "minute_book") {
            const refundId = event.kind === "refund" ? event.eventId.split(":")[1] : null;
            const recordId = refundId ? `refund_${event.sourceSaleId}_${refundId}` : event.sourceSaleId;
            const record = await db.prepare(`SELECT r.record_json FROM book_records r
              JOIN book_postings p ON p.transaction_id=r.id
              WHERE r.id=? AND p.type=? AND p.amount_cents=? AND p.method=?`)
              .get(recordId, refundId ? "refund" : "sale", event.amountCents, event.method);
            const entry = record && JSON.parse(record.record_json);
            if (entry?.source !== "woocommerce" || entry.wooOrderId !== event.orderId ||
                (refundId && (entry.originalTransactionId !== event.sourceSaleId || entry.remoteRefundId !== refundId))) {
              fail(`Woo order ${event.orderId} has no matching posted Minute Book ${event.kind}. Refresh the original sale and reconcile this feed page again.`, 409);
            }
          } else {
            transactionId = "wc_" + digest([settings.storeUrl, event.eventId]).slice(0, 32);
            let parent;
            if (event.kind === "refund") {
              const saved = await db.prepare("SELECT transaction_id FROM external_financial_events WHERE event_id=?").get(event.parentEventId);
              if (!saved?.transaction_id) fail("A refund's original payment is outside this book. Review the reporting start date.", 409);
              parent = await book.transaction(saved.transaction_id);
              const refunded = await db.prepare("SELECT COALESCE(SUM(amount_cents),0) AS total FROM book_records WHERE type='refund' AND parent_id=?").get(parent.id);
              if (parent.type !== "sale" || parent.wooOrderId !== event.orderId || parent.method !== event.method || refunded.total + event.amountCents > parent.amountCents) fail("The refund does not reconcile to its original payment.", 409);
            }
            await book.record({ id: transactionId, type: event.kind === "payment" ? "sale" : "refund", description: `Website ${event.kind} · order ${event.orderNumber}`, amountCents: event.amountCents, method: event.method, category: "Website sales", date: businessDate(new Date(event.occurredAt)), createdAt: event.occurredAt, status: "completed", syncStatus: "not_required", source: "woocommerce", channel: "website", cashScope: "external", wooOrderId: event.orderId, wooOrderNumber: event.orderNumber, externalEventId: event.eventId, paymentVerified: true, ...(parent ? { originalTransactionId: parent.id } : {}) });
          }
          await db.prepare("INSERT INTO external_financial_events VALUES(?,?,?,?,?,?)").run(event.eventId, event.cursor, hash, stable(event), transactionId, transactionId ? "posted" : "minute_book_owned");
        }
        await db.prepare("UPDATE financial_sync SET cursor=?,store_url=?,start_at=?,last_success=?,last_error='' WHERE id=1").run(page.nextCursor, settings.storeUrl, page.startAt, new Date().toISOString());
      });
    } catch (error) {
      await db.prepare("UPDATE financial_sync SET last_error=? WHERE id=1").run("Financial reconciliation needs attention. " + (error.status ? error.message : "Retry the same feed page."));
      throw error;
    }
    return state();
  }
  return { state, reconcile };
}
