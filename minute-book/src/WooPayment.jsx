import { useEffect, useRef, useState } from "react";
import {
  Check,
  ArrowRight,
  ExternalLink,
  PackageCheck,
  RefreshCw,
} from "lucide-react";
import { Dialog } from "./Dialogs.jsx";
import PaymentLink from "./PaymentLink.jsx";
import { api, money } from "./ledger.js";
import { moduleLink } from "./workspace.js";
import { canManageCounterSale } from "./transactionDisplay.js";

const fulfillmentLabels = {
  unallocated: "Reservation needs attention",
  reserved: "Stock reserved",
  picked: "Stock picked · completion pending",
  completed: "Inventory completed",
  needs_attention: "Inventory needs attention",
};
export default function WooPayment({
  transaction,
  connection,
  onClose,
  onRefresh,
  onSaved,
  suite,
  onLeave = () => true,
}) {
  const [record, setRecord] = useState(transaction);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [cancelConfirm, setCancelConfirm] = useState(false);
  const [lastChecked, setLastChecked] = useState(null);
  const [online, setOnline] = useState(() => navigator.onLine);
  const [visible, setVisible] = useState(() => document.visibilityState !== "hidden");
  const recordRef = useRef(transaction);
  const generation = useRef(0);
  const mounted = useRef(false);
  const inFlight = useRef(null);
  const updateRef = useRef(null);
  const callbacks = useRef({ onRefresh, onSaved });
  callbacks.current = { onRefresh, onSaved };

  useEffect(() => {
    mounted.current = true;
    const connectionChanged = () => setOnline(navigator.onLine);
    const visibilityChanged = () => setVisible(document.visibilityState !== "hidden");
    window.addEventListener("online", connectionChanged);
    window.addEventListener("offline", connectionChanged);
    document.addEventListener("visibilitychange", visibilityChanged);
    return () => {
      mounted.current = false;
      generation.current += 1;
      window.removeEventListener("online", connectionChanged);
      window.removeEventListener("offline", connectionChanged);
      document.removeEventListener("visibilitychange", visibilityChanged);
    };
  }, []);
  useEffect(() => {
    generation.current += 1;
    recordRef.current = transaction;
    setRecord(transaction);
    setError("");
    setCancelConfirm(false);
    setLastChecked(null);
    // A slow overview response must not replace this dialog's newer payment check.
    // Reopening the dialog or selecting another sale starts with its server snapshot.
  }, [transaction.id]);

  async function update(action) {
    const current = recordRef.current;
    if (inFlight.current || !navigator.onLine || !canManageCounterSale(current)) return;
    if (action === "complete" && (current.paymentStatus !== "paid" || current.paymentVerified !== true || current.fulfillmentStatus === "completed" || current.requiresReconciliation || current.error)) return;
    if (action === "cancel" && (!cancelConfirm || current.paymentStatus !== "pending" || current.paymentVerified || current.requiresReconciliation)) return;
    const request = { id: current.id, generation: generation.current };
    inFlight.current = request;
    const isCurrent = () => mounted.current && generation.current === request.generation && recordRef.current.id === request.id;
    setBusy(action);
    setError("");
    try {
      const result = await api(
        action === "complete" || action === "cancel"
          ? `/sales/${request.id}/${action}`
          : `/payments/${request.id}/${action === "simulate" ? "simulate" : "refresh"}`,
        {},
      );
      if (!isCurrent()) return;
      if (result.transaction?.id !== request.id) throw new Error("The store returned a different sale. Check this order again before continuing.");
      recordRef.current = result.transaction;
      setRecord(result.transaction);
      setCancelConfirm(false);
      setLastChecked(new Date());
      await callbacks.current.onRefresh?.();
      if (
        isCurrent() &&
        action === "complete" &&
        result.transaction.fulfillmentStatus === "completed"
      )
        callbacks.current.onSaved?.(connection?.localTest ? "Test sale completed. Local Inventory updated." : "Sale completed in WooCommerce. Inventory updated.");
      if(isCurrent() && action === "cancel" && result.transaction.paymentStatus === "cancelled")
        callbacks.current.onSaved?.("Unpaid sale cancelled. Stock reservation released.");
    } catch (err) {
      if (!isCurrent()) return;
      setCancelConfirm(false);
      if (err.transaction?.id === request.id) {
        recordRef.current = err.transaction;
        setRecord(err.transaction);
      }
      setError(err.message || "Payment could not be checked. Try this existing sale again.");
    } finally {
      if (inFlight.current === request) inFlight.current = null;
      if (mounted.current) setBusy("");
    }
  }
  updateRef.current = update;
  const manageable = canManageCounterSale(record);
  const paid = record.paymentStatus === "paid" && record.paymentVerified === true;
  const completed = record.fulfillmentStatus === "completed";
  const needsAttention = !!(record.requiresReconciliation || record.error || record.paymentStatus === "needs_attention" || record.fulfillmentStatus === "needs_attention");
  const pendingCard = manageable && record.method === "card" && record.paymentStatus === "pending" && !record.paymentVerified && !completed;
  const canPoll = pendingCard && !needsAttention && !error && !cancelConfirm && online && visible;
  useEffect(() => {
    if (!canPoll) return;
    const timer = window.setInterval(() => updateRef.current("refresh"), 5000);
    return () => window.clearInterval(timer);
  }, [canPoll, record.id]);

  const refunded = ["refunded", "partially_refunded"].includes(
    record.paymentStatus,
  );
  const paymentLabel = paid
    ? "Payment verified"
    : needsAttention
      ? "Sale needs attention"
      : record.paymentStatus === "cancelled"
        ? "Cancelled"
        : record.paymentStatus === "failed"
          ? "Payment failed"
          : refunded
            ? "Refund recorded in WooCommerce"
            : record.paymentVerified || record.paymentStatus === "paid"
              ? "Payment needs verification"
              : "Awaiting verified payment";
  const inventoryUrl = moduleLink(suite, "inventory", { kind: "order", id: record.wooOrderId });
  return (
    <Dialog
      pending={busy === "complete" || busy === "cancel"}
      title={
        record.wooOrderId
          ? `${connection?.localTest ? "Local test" : "WooCommerce"} order #${record.wooOrderId}`
          : "Your store sale"
      }
      eyebrow={
        connection?.localTest ? "LOCAL SIMULATION · NO REAL CHARGES" : record.method === "card" && connection?.wooPayments?.testMode
          ? "WOOPAYMENTS · TEST MODE"
          : "WOOCOMMERCE SALE"
      }
      onClose={onClose}
    >
      <div className="payment-preview woo-payment">
        <strong>{money(record.amountCents)}</strong>
        <span>
          CAD ·{" "}
          {paymentLabel}
        </span>
        <p>
          {fulfillmentLabels[record.fulfillmentStatus] ||
            "Checking inventory status"}
        </p>
      </div>
      {record.cashReceivedCents != null && (
        <div className="change-due">
          <span>Cash received {money(record.cashReceivedCents)}</span>
          <strong>Change {money(record.changeCents || 0)}</strong>
        </div>
      )}
      {record.error && (
        <p className="form-error" role="status">
          {record.error}
        </p>
      )}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {pendingCard && !needsAttention && !error && (record.paymentUrl
        ? <PaymentLink key={`${record.id}:${record.paymentUrl}`} url={record.paymentUrl} orderNumber={record.wooOrderNumber || record.wooOrderId} amountCents={record.amountCents} testMode={connection?.wooPayments?.testMode} localTest={connection?.localTest === true} />
        : <p className="form-error" role="status">The store has not returned a checkout link. Check this existing sale to recover its payment link.</p>)}
      {manageable && <div className="payment-check-status" role="status" aria-live="polite">
        <p>{!online
          ? "Offline · automatic checks are paused. Reconnect to check this same order."
          : busy === "refresh"
            ? "Checking payment with the store…"
            : error || needsAttention
              ? "Automatic checks are paused. Retry this existing sale before taking another payment."
              : canPoll
                ? "Waiting for store confirmation · checking every 5 seconds."
                : pendingCard && !visible
                  ? "Automatic checks resume when this window is visible."
                  : paid
                    ? "Payment confirmed by the store. Complete the sale after handing over the goods."
                    : "Automatic payment checks are stopped."}</p>
        {lastChecked && <small>Last checked {lastChecked.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</small>}
      </div>}
      <div className="payment-actions">
        {pendingCard && !needsAttention && connection?.capabilities?.cancelSales && <button className="button secondary" disabled={!!busy || !online} onClick={() => setCancelConfirm(true)}>Cancel unpaid sale</button>}
        {connection?.localTest && pendingCard && <button className="button secondary" disabled={!!busy || !online} onClick={() => update("simulate")}>Simulate test payment</button>}
        {inventoryUrl && <a className="button secondary" href={inventoryUrl} onClick={(event) => { if (!onLeave()) event.preventDefault(); }}>Open Inventory fulfilment <ArrowRight size={17} /></a>}
        {record.orderAdminUrl && (
          <a
            className="button secondary"
            href={record.orderAdminUrl}
            target="_blank"
            rel="noreferrer"
          >
            View order or refund in WooCommerce <ExternalLink size={17} />
          </a>
        )}
        {manageable && <button
          className="button secondary"
          onClick={() => update("refresh")}
          disabled={!!busy || !online}
        >
          <RefreshCw
            size={17}
            className={busy === "refresh" ? "spinning" : ""}
          />
          {busy === "refresh"
            ? "Checking…"
            : error
              ? "Retry payment check"
              : needsAttention
              ? "Recover this sale"
              : "Check payment & inventory"}
        </button>}
        {manageable && paid && !completed && !needsAttention && (
          <button
            className="button primary"
            disabled={!!busy || !online}
            onClick={() => update("complete")}
          >
            <PackageCheck size={18} />
            {busy === "complete"
              ? "Completing…"
              : "Complete sale & update stock"}
          </button>
        )}
        {completed && (
          <button className="button primary" onClick={onClose}>
            <Check size={17} />
            Done
          </button>
        )}
      </div>
      {cancelConfirm && <div className="accounting-confirm" role="group" aria-label="Confirm unpaid cancellation"><p>Close this order and release its reservation? The server will refuse if a payment may have started. Closing the payment window alone keeps the reservation.</p><div className="payment-actions"><button className="button primary" disabled={!!busy || !online} onClick={() => update("cancel")}>{busy === "cancel" ? "Cancelling…" : "Confirm unpaid cancellation"}</button><button className="button secondary" disabled={!!busy} onClick={() => setCancelConfirm(false)}>Keep sale open</button></div></div>}
      {record.refundedCents > 0 && (
        <div className="note-block">
          <strong>Recorded refunds: {money(record.refundedCents)}</strong>
          <p>
            The original sale and separate refund entries stay in your book.
            Manual WooCommerce refunds require you to return the money
            separately. Check physical returns in the inventory system.
          </p>
        </div>
      )}
      <p className="form-hint">
        Complete the sale after the goods are handed over. Opening checkout does
        not mark an order paid. Closing this window keeps the same order in your
        book.
      </p>
    </Dialog>
  );
}
