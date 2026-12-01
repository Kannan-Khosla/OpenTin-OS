import { useEffect, useRef, useState } from "react";
import {
  ArrowDownToLine,
  ArrowLeft,
  ArrowRight,
  Banknote,
  Check,
  Plus,
  RefreshCw,
  Search,
} from "lucide-react";
import {
  api,
  cents,
  dateLabel,
  methodLabel,
  money,
  periodRange,
  query,
  today,
  workspace,
} from "./ledger.js";
import { ExpenseBreakdown, TransactionTable } from "./Overview.jsx";
import { Dialog } from "./Dialogs.jsx";

export function History({
  expenses = false,
  period,
  revision,
  onSelect,
  owner,
}) {
  const [filters, setFilters] = useState({
    search: "",
    method: "",
    status: "",
  });
  const [page, setPage] = useState(1);
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const parameters = {
    ...periodRange(period),
    ...filters,
    ...(expenses ? { type: "expenses" } : {}),
    page,
    pageSize: 50,
  };
  const search = query(parameters);
  const requestedSearch = useRef(search);
  useEffect(() => {
    setPage(1);
  }, [period, expenses]);
  useEffect(() => {
    let active = true;
    if (requestedSearch.current !== search) setData(null);
    requestedSearch.current = search;
    setError("");
    api("/history?" + search)
      .then((result) => {
        if (active) setData(result);
      })
      .catch((err) => {
        if (active) setError(err.message);
      });
    return () => {
      active = false;
    };
  }, [search, revision, retry]);
  return (
    <section className="panel all-transactions">
      <form
        className="filter-bar"
        data-filter-form
        onSubmit={(event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          setPage(1);
          setFilters({
            search: form.get("search"),
            method: form.get("method"),
            status: form.get("status"),
          });
        }}
      >
        <label className="search-field">
          <Search size={18} />
          <input
            name="search"
            aria-label="Search transactions"
            placeholder="Merchant, reference, category or note…"
            maxLength={200}
          />
        </label>
        <label className="filter-select">
          <span className="sr-only">Payment method</span>
          <select name="method">
            <option value="">All methods</option>
            {Object.entries(methodLabel).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="filter-select">
          <span className="sr-only">Transaction status</span>
          <select name="status">
            <option value="">All statuses</option>
            <option value="completed">Recorded</option>
            <option value="pending">Pending</option>
            <option value="cancelled">Cancelled</option>
          </select>
        </label>
        <button className="button secondary">Search</button>
      </form>
      {error && (
        <div className="form-error padded" role="alert">
          <span>{error}</span>{" "}
          <button className="text-button" onClick={() => setRetry((value) => value + 1)}>Try again</button>
        </div>
      )}
      {!data ? (
        !error && <p className="padded" role="status" aria-busy="true">Loading entries…</p>
      ) : (
        <>
          <TransactionTable
            records={data.transactions}
            onSelect={onSelect}
            emptyTitle="No matching entries"
            emptyText="Try another search or period, or add an expense."
          />
          <div className="table-footer pagination">
            <span>
              {data.total.toLocaleString()} entries · Page {data.page} of{" "}
              {Math.max(1, data.totalPages)}
            </span>
            <div>
              <button
                className="icon-button"
                aria-label="Previous page"
                disabled={page <= 1}
                onClick={() => setPage(page - 1)}
              >
                <ArrowLeft size={18} />
              </button>
              <button
                className="icon-button"
                aria-label="Next page"
                disabled={!data.hasNextPage}
                onClick={() => setPage(page + 1)}
              >
                <ArrowRight size={18} />
              </button>
              {owner && (
                <a
                  className="button secondary"
                  href={`/api/export?${query({ ...parameters, page: undefined, pageSize: undefined, workspace: workspace() })}`}
                  download
                >
                  <ArrowDownToLine size={16} />
                  Export filtered
                </a>
              )}
            </div>
          </div>
        </>
      )}
    </section>
  );
}

export function Reports({ revision, owner }) {
  const [range, setRange] = useState(periodRange("month"));
  const [data, setData] = useState(null),
    [error, setError] = useState("");
  const search = query(range);
  useEffect(() => {
    let active = true;
    setData(null);
    setError("");
    api("/report?" + search)
      .then((result) => {
        if (active) setData(result);
      })
      .catch((err) => {
        if (active) setError(err.message);
      });
    return () => {
      active = false;
    };
  }, [search, revision]);
  return (
    <>
      <form
        className="panel range-form"
        data-filter-form
        onSubmit={(event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          setRange({ from: form.get("from"), to: form.get("to") });
        }}
      >
        <label className="field">
          From
          <input type="date" name="from" defaultValue={range.from} />
        </label>
        <label className="field">
          Through
          <input type="date" name="to" defaultValue={range.to} max={today()} />
        </label>
        <button className="button primary">Update report</button>
        {owner && (
          <a
            className="button secondary"
            href={`/api/export?${query({ ...range, workspace: workspace() })}`}
            download
          >
            <ArrowDownToLine size={16} />
            Download entries
          </a>
        )}
      </form>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {data ? (
        <>
          <div className="metric-grid">
            {[
              [
                "Net sales",
                data.totals.netSalesCents,
                "Gross sales less recorded refunds",
              ],
              [
                "Net expenses",
                data.totals.netExpensesCents,
                "Expenses less corrections",
              ],
              [
                "Net movement",
                data.totals.netCents,
                "Recorded inflows less outflows",
              ],
              [
                "Cash movement",
                data.totals.cashMovementCents,
                "Excludes float and drawer transfers",
              ],
            ].map(([name, value, hint], i) => (
              <section
                key={name}
                className={`metric ${i === 0 ? "metric-primary" : ""}`}
              >
                <div>
                  <span>{name}</span>
                  <Banknote size={18} />
                </div>
                <strong>{money(value)}</strong>
                <small>{hint}</small>
              </section>
            ))}
          </div>
          <div className="dashboard-middle">
            <section className="panel">
              <div className="panel-heading">
                <div>
                  <h2>Payment methods</h2>
                  <p>Every recorded entry in this range.</p>
                </div>
              </div>
              <div className="report-rows">
                {data.methods.map((method) => (
                  <div key={method.method}>
                    <span>{methodLabel[method.method]}</span>
                    <span>
                      <small>Money in</small>
                      <strong>{money(method.moneyInCents)}</strong>
                    </span>
                    <span>
                      <small>Money out</small>
                      <strong>{money(method.moneyOutCents)}</strong>
                    </span>
                    <span>
                      <small>Net</small>
                      <strong>{money(method.netCents)}</strong>
                    </span>
                  </div>
                ))}
              </div>
            </section>
            <ExpenseBreakdown categories={data.categories} transactions={[]} />
          </div>
          <section className="panel">
            <div className="panel-heading">
              <div>
                <h2>Daily summary</h2>
                <p>
                  {data.totals.entryCount.toLocaleString()} entries across the
                  full book for these dates.
                </p>
              </div>
            </div>
            <div className="table-scroll">
              <table className="transaction-table report-table">
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Sales</th>
                    <th>Refunds</th>
                    <th>Net expenses</th>
                    <th>Net movement</th>
                  </tr>
                </thead>
                <tbody>
                  {data.daily
                    .slice()
                    .reverse()
                    .map((day) => (
                      <tr key={day.date}>
                        <td>{dateLabel(day.date, { dateStyle: "medium" })}</td>
                        <td>{money(day.grossSalesCents)}</td>
                        <td>{money(day.refundsCents)}</td>
                        <td>{money(day.netExpensesCents)}</td>
                        <td>{money(day.netCents)}</td>
                      </tr>
                    ))}
                </tbody>
              </table>
              {!data.daily.length && (
                <p className="empty-inline padded">
                  No recorded activity in this date range.
                </p>
              )}
            </div>
          </section>
          <p className="overview-footnote">
            CAD · Minute Book entries only. Refunds reflect WooCommerce records.
            This report is an operating ledger; net movement is not profit or a
            bank balance.
          </p>
        </>
      ) : (
        !error && <p>Preparing your report…</p>
      )}
    </>
  );
}

export function CashBook({ owner, revision, onSaved }) {
  const [data, setData] = useState(null),
    [error, setError] = useState(""),
    [dialog, setDialog] = useState(null),
    [busy, setBusy] = useState(false),
    [loading, setLoading] = useState(true);
  const key = useRef(crypto.randomUUID());
  const dialogSession = useRef(null);
  const submitting = useRef(false);
  const request = useRef(0);
  const mounted = useRef(false);
  async function refresh() {
    const version = ++request.current;
    setLoading(true);
    try {
      const result = await api("/cash");
      if (mounted.current && version === request.current) { setData(result); setError(""); }
    } catch (err) {
      if (mounted.current && version === request.current) setError(err.message);
    } finally { if (mounted.current && version === request.current) setLoading(false); }
  }
  useEffect(() => {
    mounted.current = true;
    refresh();
    return () => { mounted.current = false; request.current += 1; };
  }, [revision]);
  function open(kind) {
    dialogSession.current = active
      ? { id: active.id, expectedCents: active.expectedCents }
      : null;
    key.current = crypto.randomUUID();
    setDialog(kind);
    setError("");
  }
  async function submit(event) {
    event.preventDefault();
    if (submitting.current) return;
    const form = new FormData(event.currentTarget);
    const value = cents(form.get("amount"));
    if (!Number.isSafeInteger(value) || value < 0) {
      setError("Enter a valid amount with up to two decimal places.");
      return;
    }
    const body = { idempotencyKey: key.current, note: form.get("note") };
    if (dialog !== "open") body.sessionId = dialogSession.current?.id;
    if (dialog === "open") body.openingCents = value;
    else if (dialog === "close") body.countedCents = value;
    else {
      body.amountCents = value;
      body.direction = dialog;
    }
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      await api(
        "/cash/" + (dialog === "in" || dialog === "out" ? "move" : dialog),
        body,
      );
      setDialog(null);
      await refresh();
      onSaved("Cash book updated.");
    } catch (err) {
      setError(err.message);
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }
  const active = data?.active;
  if (!data) return <section className="panel cash-desk padded">{error ? <div className="form-error" role="alert"><span>{error}</span>{" "}<button className="text-button" onClick={refresh} disabled={loading}>Try again</button></div> : <p role="status" aria-busy="true">Loading cash book…</p>}</section>;
  const unavailable = loading || Boolean(error);
  return (
    <>
      {error && !dialog && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {loading && <p role="status" aria-busy="true">Refreshing cash book…</p>}
      <section className="panel cash-desk">
        <div className="panel-heading">
          <div>
            <p className="eyebrow">YOUR CASH DRAWER</p>
            <h2>{active ? "Ready for the day." : "Start with a count."}</h2>
            <p>
              {active
                ? `Opened ${new Date(active.openedAt).toLocaleString()}`
                : "Count the cash on hand, then open a session to keep the day in balance."}
            </p>
          </div>
          <span className={`status-badge ${active ? "success" : "neutral"}`}>
            {active ? "Session open" : "No open session"}
          </span>
        </div>
        {active ? (
          <>
            <div className="cash-metrics">
              <div>
                <small>Opening float</small>
                <strong>{money(active.openingCents)}</strong>
              </div>
              <div>
                <small>Recorded cash in</small>
                <strong>{money(active.cashInCents)}</strong>
              </div>
              <div>
                <small>Recorded cash out</small>
                <strong>{money(active.cashOutCents)}</strong>
              </div>
              <div className="cash-expected">
                <small>Expected in drawer</small>
                <strong>{money(active.expectedCents)}</strong>
              </div>
            </div>
            <div className="cash-actions">
              <button className="button secondary" disabled={unavailable} onClick={() => open("in")}>
                <Plus size={17} />
                Add cash
              </button>
              <button className="button secondary" disabled={unavailable} onClick={() => open("out")}>
                Remove cash
              </button>
              {owner && (
                <button
                  className="button primary"
                  disabled={unavailable || Boolean(active.closeBlockedReason)}
                  onClick={() => open("close")}
                >
                  <Check size={17} />
                  Count & close
                </button>
              )}
            </div>
            {active.closeBlockedReason && (
              <p className="form-error padded">{active.closeBlockedReason}</p>
            )}
            <p className="panel-note">
              Float and cash transfers are separate from sales and expenses.
              Each new entry affects this session when it is recorded, even if
              its expense date is earlier.
            </p>
            {active.movements?.length > 0 && (
              <div className="report-rows">
                {active.movements.map((move, i) => (
                  <div key={move.id || i}>
                    <span>{move.note || move.type || move.direction}</span>
                    <strong>{money(move.amountCents)}</strong>
                  </div>
                ))}
              </div>
            )}
          </>
        ) : (
          <div className="padded">
            <button className="button primary" disabled={unavailable} onClick={() => open("open")}>
              <Banknote size={17} />
              Open cash session
            </button>
          </div>
        )}
      </section>
      <section className="panel">
        <div className="panel-heading">
          <div>
            <h2>Closing history</h2>
            <p>Your last cash counts, preserved for reconciliation.</p>
          </div>
          <button
            className="icon-button"
            aria-label="Refresh cash book"
            disabled={loading}
            onClick={refresh}
          >
            <RefreshCw size={17} />
          </button>
        </div>
        <div className="table-scroll">
          <table className="transaction-table report-table">
            <thead>
              <tr>
                <th>Closed</th>
                <th>Expected</th>
                <th>Counted</th>
                <th>Difference</th>
              </tr>
            </thead>
            <tbody>
              {data?.recent.map((session) => (
                <tr key={session.id}>
                  <td>{new Date(session.closedAt).toLocaleString()}</td>
                  <td>{money(session.expectedCents)}</td>
                  <td>{money(session.countedCents)}</td>
                  <td>
                    <span
                      className={`status-badge ${session.varianceCents === 0 ? "success" : "warning"}`}
                    >
                      {session.varianceCents === 0
                        ? "Balanced"
                        : money(session.varianceCents)}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {!data?.recent.length && (
            <p className="empty-inline padded">
              Closed sessions will appear here.
            </p>
          )}
        </div>
      </section>
      {dialog && (
        <Dialog
          title={
            dialog === "open"
              ? "Open your cash drawer"
              : dialog === "close"
                ? "Count and close"
                : dialog === "in"
                  ? "Add cash to the drawer"
                  : "Remove cash from the drawer"
          }
          eyebrow="CASH BOOK"
          pending={busy}
          onClose={() => !busy && setDialog(null)}
        >
          <form
            onSubmit={submit}
            onChange={() => {
              if (!busy) key.current = crypto.randomUUID();
            }}
          >
            <fieldset disabled={busy} style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}>
            <label className="field">
              {dialog === "open"
                ? "Opening cash"
                : dialog === "close"
                  ? "Cash counted"
                  : "Amount"}{" "}
              · CAD
              <input
                name="amount"
                inputMode="decimal"
                placeholder="0.00"
                required
              />
            </label>
            {dialog === "close" && (
              <p className="form-hint">
                Expected at opening:{" "}
                {money(dialogSession.current?.expectedCents || 0)}. Any
                difference is preserved in the closing record.
              </p>
            )}
            <label className="field">
              {dialog === "open" ? "Note (optional)" : "Reason or closing note"}
              <textarea
                name="note"
                rows={3}
                maxLength={500}
                required={dialog !== "open"}
              />
            </label>
            {error && (
              <p className="form-error" role="alert">
                {error}
              </p>
            )}
            <div className="dialog-footer">
              <button
                type="button"
                className="button secondary"
                disabled={busy}
                onClick={() => setDialog(null)}
              >
                Cancel
              </button>
              <button className="button primary" disabled={busy}>
                {busy
                  ? "Saving…"
                  : dialog === "close"
                    ? "Close session"
                    : "Save cash entry"}
              </button>
            </div>
            </fieldset>
          </form>
        </Dialog>
      )}
    </>
  );
}
