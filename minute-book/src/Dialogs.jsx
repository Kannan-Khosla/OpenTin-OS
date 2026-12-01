import { useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { usePendingWorkflow } from "./os/usePendingWorkflow.js";
import {
  ArrowDownLeft,
  ArrowUpRight,
  Check,
  CreditCard,
  ArrowRight,
  ReceiptText,
  Wifi,
  X,
} from "lucide-react";
import {
  api,
  cents,
  dateLabel,
  methodLabel,
  money,
  today,
  workspace,
} from "./ledger.js";
import ReceiptFiles from "./ReceiptFiles.jsx";
import { moduleLink } from "./workspace.js";
import { canManageCounterSale, transactionChannel } from "./transactionDisplay.js";

export function Dialog({ title, eyebrow, children, onClose, wide = false, pending = false }) {
  const ref = useRef(null);
  const titleId = useId();
  const opener = useRef(document.activeElement);
  usePendingWorkflow(ref, pending);
  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog.scrollIntoView({ block: "start" });
    (dialog.querySelector("input:not([readonly]):not([disabled]),button:not([disabled])") || dialog).focus({ preventScroll: true });
    return () => {
      if (opener.current instanceof HTMLElement && opener.current.isConnected) opener.current.focus();
    };
  }, []);
  return createPortal(
    <dialog
      open
      ref={ref}
      className={`dialog workflow-panel ${wide ? "dialog-wide" : ""}`}
      aria-labelledby={titleId}
      aria-modal="false"
      aria-busy={pending}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        if (!pending) onClose();
      }}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!pending) onClose();
      }}
    >
      <div className="dialog-heading">
        <div>
          <span className="eyebrow">{eyebrow}</span>
          <h2 id={titleId}>{title}</h2>
        </div>
        <button
          className="icon-button"
          aria-label="Close dialog"
          disabled={pending}
          onClick={onClose}
        >
          <X size={20} />
        </button>
      </div>
      {children}
    </dialog>,
    document.getElementById("books-workflow-panel") || document.body,
  );
}

export function ExpenseDialog({ categories, onClose, onSaved, receiving }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const key = useRef(crypto.randomUUID());
  const submitting = useRef(false);
  async function submit(event) {
    event.preventDefault();
    if (submitting.current) return;
    const form = new FormData(event.currentTarget);
    const amountCents = cents(form.get("amount"));
    if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
      setError("Enter a positive amount with no more than two decimal places.");
      return;
    }
    setError("");
    submitting.current = true;
    setBusy(true);
    try {
      await api("/expenses", {
        merchant: form.get("merchant"),
        category: form.get("category"),
        amountCents,
        method: form.get("method"),
        date: form.get("date"),
        note: form.get("note"),
        ...(receiving ? { receivingId: String(receiving.id) } : {}),
        idempotencyKey: key.current,
      });
      onSaved("Expense added to your book.");
    } catch (err) {
      setError(err.message);
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }
  return (
    <Dialog
      title="Add an expense"
      eyebrow="EVERY DETAIL, ACCOUNTED FOR"
      pending={busy}
      onClose={onClose}
    >
      <form
        onSubmit={submit}
        onChange={() => {
          if (!busy) key.current = crypto.randomUUID();
        }}
      >
        <fieldset disabled={busy} style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}>
        {receiving && <div className="linked-expense-note"><strong>From receiving {receiving.number || `#${receiving.id}`}</strong><p>Stock has already been received. Saving this expense records money paid and does not change inventory.</p></div>}
        <div className="amount-input">
          <label htmlFor="expense-amount">How much did you spend?</label>
          <div>
            <span>$</span>
            <input
              id="expense-amount"
              name="amount"
              placeholder="0.00"
              defaultValue={receiving?.currency === "CAD" && Number.isSafeInteger(receiving.amountCents) ? (receiving.amountCents / 100).toFixed(2) : ""}
              inputMode="decimal"
              required
              aria-describedby="expense-currency"
            />
            <span id="expense-currency">CAD</span>
          </div>
        </div>
        <label className="field">
          Merchant
          <input
            name="merchant"
            defaultValue={receiving?.supplier || ""}
            placeholder="e.g. Packaging supplier"
            maxLength={120}
            required
          />
        </label>
        <div className="form-row">
          <label className="field">
            Category
            <select name="category" required>
              {categories.map((category) => (
                <option key={category}>{category}</option>
              ))}
            </select>
          </label>
          <label className="field">
            Date
            <input
              type="date"
              name="date"
              defaultValue={today()}
              max={today()}
              required
            />
          </label>
        </div>
        <label className="field">
          Paid with
          <select name="method">
            <option value="cash">Cash</option>
            <option value="card">Business card</option>
            <option value="etransfer">E-transfer</option>
          </select>
        </label>
        <label className="field">
          Note <span className="optional">Optional</span>
          <textarea
            name="note"
            maxLength={500}
            rows={3}
            placeholder="What was this expense for?"
            defaultValue={receiving ? `Receiving ${receiving.number || `#${receiving.id}`}` : ""}
          />
        </label>
        {receiving && <label className="receiving-confirmation"><input type="checkbox" required />I confirm this payment was made and the amount and date are correct.</label>}
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <p className="form-hint">
          <ReceiptText size={15} /> Saved in your{" "}
          {workspace() === "store" ? "Business" : "local demo"} ledger. No payment
          is made.
        </p>
        <div className="dialog-footer">
          <button
            type="button"
            className="button secondary"
            onClick={onClose}
            disabled={busy}
          >
            Cancel
          </button>
          <button className="button primary" disabled={busy}>
            <Check size={17} />
            {busy ? "Saving…" : "Save expense"}
          </button>
        </div>
        </fieldset>
      </form>
    </Dialog>
  );
}

export function TransactionDialog({
  transaction: t,
  onClose,
  onResume,
  owner = false,
  onSaved,
  suite,
  onLeave = () => true,
}) {
  const [correction, setCorrection] = useState(false),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const reverseKey = useRef(crypto.randomUUID());
  const submitting = useRef(false);
  async function reverse(event) {
    event.preventDefault();
    if (submitting.current) return;
    const form = new FormData(event.currentTarget);
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      await api(`/expenses/${t.id}/reverse`, {
        reason: form.get("reason"),
        idempotencyKey: reverseKey.current,
      });
      onSaved(
        "Expense reversed. The original entry is preserved. Add the corrected expense when ready.",
      );
    } catch (err) {
      setError(err.message);
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }
  return (
    <Dialog
      pending={busy}
      title={t.description}
      eyebrow={
        t.type === "sale"
          ? "SALE DETAILS"
          : t.type === "expense"
            ? "EXPENSE DETAILS"
            : "LEDGER ADJUSTMENT"
      }
      onClose={onClose}
    >
      <div className={`detail-total ${t.type}`}>
        <span className="detail-symbol">
          {t.type === "sale" ? <ArrowDownLeft /> : <ArrowUpRight />}
        </span>
        <strong>
          {["expense", "refund"].includes(t.type) ? "−" : "+"}
          {money(t.amountCents)}
        </strong>
        <span>CAD</span>
      </div>
      <dl className="detail-list">
        <div><dt>Source</dt><dd>{transactionChannel(t)}</dd></div>
        <div>
          <dt>Date</dt>
          <dd>{dateLabel(t.date, { dateStyle: "long" })}</dd>
        </div>
        <div>
          <dt>Payment method</dt>
          <dd>{methodLabel[t.method] || (t.channel === "website" ? "Store payment" : "Not recorded")}</dd>
        </div>
        <div>
          <dt>Status</dt>
          <dd>
            {t.status === "completed"
              ? "Recorded"
              : t.status === "pending"
                ? t.source === "woocommerce"
                  ? "Awaiting verified payment"
                  : "Awaiting demo payment"
                : "Cancelled"}
          </dd>
        </div>
        <div>
          <dt>Category</dt>
          <dd>{t.category || (t.channel === "website" ? "Website sale" : "Off-website sale")}</dd>
        </div>
        <div>
          <dt>Reference</dt>
          <dd>{t.reference || t.id}</dd>
        </div>
        {t.type === "sale" && (
          <div>
            <dt>Inventory</dt>
            <dd>
              {t.channel === "website" ? "Open Inventory for fulfilment details" : t.source === "woocommerce"
                ? (t.fulfillmentStatus || "Awaiting store status").replaceAll(
                    "_",
                    " ",
                  )
                : t.syncStatus === "synced"
                  ? "Demo event delivered"
                  : t.syncStatus === "pending"
                    ? "Demo event queued"
                    : "No event yet"}
            </dd>
          </div>
        )}
        {t.cashReceivedCents != null && (
          <>
            <div>
              <dt>Cash received</dt>
              <dd>{money(t.cashReceivedCents)}</dd>
            </div>
            <div>
              <dt>Change given</dt>
              <dd>{money(t.changeCents || 0)}</dd>
            </div>
          </>
        )}
      </dl>
      {moduleLink(suite, "inventory", { kind: "order", id: t.wooOrderId }) && <a className="button secondary linked-record-action" href={moduleLink(suite, "inventory", { kind: "order", id: t.wooOrderId })} onClick={(event) => { if (!onLeave()) event.preventDefault(); }}>Open order in Inventory <ArrowRight size={16} /></a>}
      {moduleLink(suite, "inventory", { kind: "receiving", id: t.receivingId }) && <a className="button secondary linked-record-action" href={moduleLink(suite, "inventory", { kind: "receiving", id: t.receivingId })} onClick={(event) => { if (!onLeave()) event.preventDefault(); }}>View receiving record <ArrowRight size={16} /></a>}
      {t.type === "refund" && <p className="form-hint">This records a financial refund. Physical returns and stock adjustments are managed separately in Inventory.</p>}
      {t.items?.length > 0 && (
        <div className="detail-items">
          {t.items.map((item, i) => (
            <div key={`${item.productId}-${i}`}>
              <span>
                {item.quantity} × {item.name}
                {t.source === "woocommerce" && moduleLink(suite, "inventory", { kind: "product", id: item.productId, variationId: item.variationId }) && <a className="text-button" href={moduleLink(suite, "inventory", { kind: "product", id: item.productId, variationId: item.variationId })} onClick={(event) => { if (!onLeave()) event.preventDefault(); }}>View stock <ArrowRight size={13} /></a>}
              </span>
              <strong>{money(item.quantity * item.unitPriceCents)}</strong>
            </div>
          ))}
        </div>
      )}
      {t.note && (
        <div className="note-block">
          <span className="eyebrow">NOTE</span>
          <p>{t.note}</p>
        </div>
      )}
      {t.reason && <p className="note-block">{t.reason}</p>}
      {t.type === "expense" && <ReceiptFiles transactionId={t.id} />}
      {t.reversedBy && (
        <p className="form-hint">
          This expense has a separate reversal entry. The original amount
          remains in the audit history.
        </p>
      )}
      {t.type === "expense" && owner && !t.reversedBy && (
        <div className="correction-box">
          {!correction ? (
            <button className="text-button" onClick={() => setCorrection(true)}>
              Correct this expense
            </button>
          ) : (
            <form onSubmit={reverse}>
              <fieldset disabled={busy} style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}>
              <h3>Reverse this entry</h3>
              <p>
                The original stays in your book. A separate correction offsets
                it; you can then add the correct expense.
              </p>
              <label className="field">
                Reason
                <textarea name="reason" required maxLength={500} rows={2} />
              </label>
              {error && (
                <p className="form-error" role="alert">
                  {error}
                </p>
              )}
              <button className="button secondary" disabled={busy}>
                {busy ? "Saving…" : "Save reversal"}
              </button>
              </fieldset>
            </form>
          )}
        </div>
      )}
      {t.type === "refund" && (
        <p className="form-hint">
          This is a refund recorded in WooCommerce. A manual refund entry does
          not prove money was returned by the processor or that goods were
          returned to stock.
        </p>
      )}
      <p className="form-hint">
        {t.channel === "website" ? "Imported website financial record. Manage fulfilment and physical returns in Inventory; this entry does not operate a counter sale." : t.source === "woocommerce"
          ? `WooCommerce order ${t.wooOrderId ? `#${t.wooOrderId}` : "creation awaiting confirmation"}. Payment and inventory are checked with your store.`
          : workspace() === "store"
            ? "Stored in this store's expense book."
            : "Local demo record. Live inventory is not connected."}
      </p>
      <div className="dialog-footer">
        {canManageCounterSale(t) ? (
          <button className="button primary" disabled={busy} onClick={() => onResume(t)}>
            Manage WooCommerce sale
          </button>
        ) : t.status === "pending" && t.method === "card" ? (
          <button className="button primary" disabled={busy} onClick={() => onResume(t)}>
            Resume demo payment
          </button>
        ) : (
          <button className="button primary" disabled={busy} onClick={onClose}>
            Done
          </button>
        )}
      </div>
    </Dialog>
  );
}

export function PaymentDialog({ transaction, onClose, onSaved }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submitting = useRef(false);
  const keys = useRef({
    succeeded: crypto.randomUUID(),
    cancelled: crypto.randomUUID(),
  });
  async function finish(outcome) {
    if (submitting.current) return;
    submitting.current = true;
    setError("");
    setBusy(true);
    try {
      await api(`/payments/${transaction.id}/simulate`, {
        outcome,
        idempotencyKey: keys.current[outcome],
      });
      onSaved(
        outcome === "succeeded"
          ? "Demo payment recorded. Inventory event queued."
          : "Demo payment cancelled. Stock released.",
      );
    } catch (err) {
      setError(err.message);
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }
  return (
    <Dialog
      title="Try a card payment"
      eyebrow="PAYMENT SIMULATION"
      pending={busy}
      onClose={onClose}
    >
      <div className="payment-preview">
        <div className="contactless-icon">
          <CreditCard size={36} />
          <Wifi size={26} />
        </div>
        <strong>{money(transaction.amountCents)}</strong>
        <span>CAD · Demo transaction</span>
        <p>
          No money moves in this preview. Live Tap to Pay requires your
          processor and a supported phone.
        </p>
      </div>
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      <div className="payment-actions">
        <button
          className="button primary"
          disabled={busy}
          onClick={() => finish("succeeded")}
        >
          <Check size={18} />
          {busy ? "Updating…" : "Simulate successful payment"}
        </button>
        <button
          className="button secondary"
          disabled={busy}
          onClick={() => finish("cancelled")}
        >
          Cancel demo payment
        </button>
      </div>
      <p className="form-hint">
        Closing this window leaves the payment pending. Resume it from
        Transactions.
      </p>
    </Dialog>
  );
}
