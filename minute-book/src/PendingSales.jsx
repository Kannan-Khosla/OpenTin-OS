import { useEffect, useState } from "react";
import { ArrowRight, ChevronLeft, ChevronRight } from "lucide-react";
import { api, money } from "./ledger.js";

export default function PendingSales({ revision, onResume }) {
  const [page, setPage] = useState(1);
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    setError("");
    api(`/sales/open?page=${page}`, undefined, "store").then(value => {
      if (!active) return;
      if (page > 1 && !value.transactions.length) { setPage(page - 1); return; }
      setResult(value);
    }).catch(err => { if (active) setError(err.message); });
    return () => { active = false; };
  }, [page, revision, retry]);
  return (
    <section className="panel open-sales" aria-labelledby="open-sales-title">
      <div className="panel-heading"><div><h2 id="open-sales-title">Unfinished sales</h2><p>Resume the same order to collect payment or finish the handoff.</p></div>{result && <span className="subtle-pill">{result.total} open</span>}</div>
      {error ? <p className="form-error" role="alert">{error} <button className="text-button" onClick={() => setRetry(value => value + 1)}>Try again</button></p> : !result ? <p role="status">Loading open sales…</p> : !result.total ? <p className="form-hint">All counter sales are up to date.</p> : <>
        <ul className="open-sales-list">{result.transactions.map(transaction => <li key={transaction.id}>
          <button className="open-sale" onClick={() => onResume(transaction)}>
            <span><strong>{transaction.wooOrderId ? `Order #${transaction.wooOrderId}` : "Sale needs recovery"}</strong><span>{transaction.description}</span><span>{transaction.paymentStatus === "paid" ? "Payment verified · handoff pending" : transaction.requiresReconciliation ? "Needs attention · recover existing sale" : "Awaiting payment"}</span></span>
            <span><strong>{money(transaction.amountCents)}</strong><ArrowRight size={18} aria-hidden="true" /></span>
          </button>
        </li>)}</ul>
        {result.total > result.pageSize && <nav className="open-sales-pages" aria-label="Open-sales pages">
          <button className="button secondary" disabled={page === 1} onClick={() => { setResult(null); setPage(value => value - 1); }}><ChevronLeft size={16} /> Previous</button>
          <span>Page {result.page} of {Math.ceil(result.total / result.pageSize)}</span>
          <button className="button secondary" disabled={page * result.pageSize >= result.total} onClick={() => { setResult(null); setPage(value => value + 1); }}>Next <ChevronRight size={16} /></button>
        </nav>}
      </>}
    </section>
  );
}
