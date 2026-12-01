import {
  ArrowDownLeft,
  ArrowDownToLine,
  ArrowRight,
  ArrowUpRight,
  Banknote,
  CircleDollarSign,
  Package,
  Plus,
  ReceiptText,
  Wallet,
} from "lucide-react";
import {
  dateLabel,
  inPeriod,
  methodLabel,
  money,
  today,
  totals,
  api,
  periodRange,
  query,
} from "./ledger.js";
import { useEffect, useState } from "react";

export function Status({ transaction: t }) {
  const [label, style] =
    t.channel === "website"
      ? [t.type === "refund" ? "Website refund" : t.paymentVerified ? "Website payment verified" : "Website record", "neutral"]
      : t.type === "expense_reversal"
      ? ["Correction", "neutral"]
      : t.type === "refund"
        ? ["Woo refund record", "neutral"]
        : t.reversedBy
          ? ["Reversed", "neutral"]
          : t.paymentStatus === "partially_refunded"
            ? ["Partially refunded", "neutral"]
            : t.source === "woocommerce" &&
                (t.requiresReconciliation ||
                  t.paymentStatus === "needs_attention" ||
                  t.fulfillmentStatus === "needs_attention")
              ? ["Needs attention", "warning"]
              : t.source === "woocommerce" && t.paymentStatus === "refunded"
                ? ["Refunded", "neutral"]
                : t.status === "cancelled"
                  ? ["Cancelled", "neutral"]
                  : t.status === "pending"
                    ? ["Awaiting payment", "warning"]
                    : t.type === "expense"
                      ? ["Recorded", "success"]
                      : t.source === "woocommerce"
                        ? t.fulfillmentStatus === "completed"
                          ? ["Completed", "success"]
                          : ["Paid · handoff pending", "warning"]
                        : t.syncStatus === "synced"
                          ? ["Demo synced", "success"]
                          : ["Demo sync queued", "warning"];
  return (
    <span className={`status-badge ${style}`}>
      <span />
      {label}
    </span>
  );
}

export function TransactionTable({
  records,
  onSelect,
  emptyTitle = "Your book starts here",
  emptyText = "Record a sale or add an expense to see it here.",
}) {
  if (!records.length)
    return (
      <div className="empty">
        <ReceiptText size={30} />
        <h3>{emptyTitle}</h3>
        <p>{emptyText}</p>
      </div>
    );
  return (
    <div className="table-scroll">
      <table className="transaction-table">
        <thead>
          <tr>
            <th>Transaction</th>
            <th>Date</th>
            <th>Payment</th>
            <th>Status</th>
            <th className="amount-cell">Amount</th>
            <th>
              <span className="sr-only">Details</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {records.map((t) => (
            <tr key={t.id}>
              <td>
                <button
                  className="transaction-name"
                  onClick={() => onSelect(t)}
                >
                  <span className={`transaction-icon ${t.type}`}>
                    {t.type === "sale" ? (
                      <ArrowDownLeft size={19} />
                    ) : (
                      <ArrowUpRight size={19} />
                    )}
                  </span>
                  <span>
                    <strong>{t.description}</strong>
                    <small>{t.channel === "website" ? "Website" : t.category || "Off-website sale"}</small>
                    <span className="mobile-transaction-meta">
                      {t.source === "woocommerce" ? (
                        <Status transaction={t} />
                      ) : t.status === "pending" ? (
                        "Awaiting payment"
                      ) : t.status === "cancelled" ? (
                        "Cancelled"
                      ) : (
                        dateLabel(t.date)
                      )}
                    </span>
                  </span>
                </button>
              </td>
              <td className="date-cell">{dateLabel(t.date)}</td>
              <td>{methodLabel[t.method] || (t.channel === "website" ? "Store payment" : "—")}</td>
              <td>
                <Status transaction={t} />
              </td>
              <td
                className={`amount-cell ${["sale", "expense_reversal"].includes(t.type) && t.status === "completed" ? "positive" : ""}`}
              >
                {t.status !== "completed"
                  ? ""
                  : ["sale", "expense_reversal"].includes(t.type)
                    ? "+"
                    : "−"}
                {money(t.amountCents)}
              </td>
              <td>
                <button
                  className="icon-button"
                  aria-label={`View ${t.description}`}
                  onClick={() => onSelect(t)}
                >
                  <ArrowUpRight size={16} />
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function CashFlow({ report }) {
  const days = Array.from({ length: 7 }, (_, i) => {
    const date = new Date(`${today()}T12:00:00`);
    date.setDate(date.getDate() - 6 + i);
    const iso = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
    return {
      label: dateLabel(iso, { weekday: "short" }),
      date: dateLabel(iso),
      sales: report.daily.find((day) => day.date === iso)?.moneyInCents || 0,
      expenses:
        report.daily.find((day) => day.date === iso)?.moneyOutCents || 0,
    };
  });
  const max = Math.max(10000, ...days.flatMap((d) => [d.sales, d.expenses]));
  const roundedMax = Math.ceil(max / 10000) * 10000;
  const week = {
    sales: report.totals.moneyInCents,
    expenses: report.totals.moneyOutCents,
  };
  return (
    <section className="panel cash-flow">
      <div className="panel-heading">
        <div>
          <h2>Money in, money out</h2>
          <p>A little clarity for your everyday business.</p>
        </div>
        <span className="subtle-pill">Last 7 days</span>
      </div>
      <div className="chart-legend">
        <span>
          <i className="legend-sales" />
          Money in <b>{money(week.sales)}</b>
        </span>
        <span>
          <i className="legend-expenses" />
          Money out <b>{money(week.expenses)}</b>
        </span>
      </div>
      <div
        className="chart"
        role="img"
        aria-label={`Daily money in and out for the last seven days. In ${money(week.sales)}, out ${money(week.expenses)}. Detailed values follow in the table.`}
      >
        <div className="chart-axis">
          {[1, 0.75, 0.5, 0.25, 0].map((ratio) => (
            <span key={ratio}>
              {money(roundedMax * ratio).replace(".00", "")}
            </span>
          ))}
        </div>
        <div className="plot">
          <div className="chart-grid">
            {[1, 2, 3, 4, 5].map((i) => (
              <i key={i} />
            ))}
          </div>
          <div className="bars">
            {days.map((day) => (
              <div className="bar-group" key={day.date}>
                <div
                  className="bar-pair"
                  title={`${day.date}: in ${money(day.sales)}, out ${money(day.expenses)}`}
                >
                  <div
                    className="bar sales-bar"
                    style={{ height: `${(day.sales / roundedMax) * 100}%` }}
                  />
                  <div
                    className="bar expenses-bar"
                    style={{ height: `${(day.expenses / roundedMax) * 100}%` }}
                  />
                </div>
                <span>{day.label}</span>
              </div>
            ))}
          </div>
        </div>
      </div>
      <table className="sr-only">
        <caption>Daily cash flow</caption>
        <thead>
          <tr>
            <th>Date</th>
            <th>Money in</th>
            <th>Money out</th>
          </tr>
        </thead>
        <tbody>
          {days.map((d) => (
            <tr key={d.date}>
              <th>{d.date}</th>
              <td>{money(d.sales)}</td>
              <td>{money(d.expenses)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

export function ExpenseBreakdown({
  transactions = [],
  categories: summaryCategories,
}) {
  const byCategory = {};
  transactions
    .filter((t) => t.type === "expense" && t.status === "completed")
    .forEach((t) => {
      byCategory[t.category] = (byCategory[t.category] || 0) + t.amountCents;
    });
  const categories = summaryCategories
    ? summaryCategories.map((row) => [row.category, row.amountCents])
    : Object.entries(byCategory).sort((a, b) => b[1] - a[1]);
  const total = categories.reduce((sum, [, value]) => sum + value, 0);
  return (
    <section className="panel expense-breakdown">
      <div className="panel-heading">
        <div>
          <h2>Where it goes</h2>
          <p>Your expenses, by category.</p>
        </div>
        <ReceiptText size={20} className="muted" />
      </div>
      <div className="expense-total">
        <strong>{money(total)}</strong>
        <span>Total expenses in selected period</span>
      </div>
      <div className="segmented-bar" aria-hidden="true">
        {categories.map(([name, value], i) => (
          <span
            key={name}
            className={`category-color-${i % 5}`}
            style={{
              width: `${total > 0 ? Math.max(0, value / total) * 100 : 0}%`,
            }}
          />
        ))}
      </div>
      <div className="category-list">
        {categories.length ? (
          categories.map(([name, value], i) => (
            <div key={name}>
              <span>
                <i className={`category-color-${i % 5}`} />
                {name}
              </span>
              <strong>{money(value)}</strong>
            </div>
          ))
        ) : (
          <p className="empty-inline">No expenses in this period.</p>
        )}
      </div>
    </section>
  );
}

export default function Overview({
  state,
  period,
  onSelect,
  onNavigate,
  onExpense,
  canWrite = true,
  canManageConnections = true,
}) {
  const [report, setReport] = useState(null),
    [weekReport, setWeekReport] = useState(null),
    [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    setError("");
    Promise.all([
      api("/report?" + query(periodRange(period))),
      api("/report?" + query(periodRange("week"))),
    ])
      .then(([current, week]) => {
        if (active) {
          setReport(current);
          setWeekReport(week);
        }
      })
      .catch((err) => {
        if (active) setError(err.message);
      });
    return () => {
      active = false;
    };
  }, [period, state]);
  if (error)
    return (
      <p className="form-error" role="alert">
        Reports could not be loaded. {error}
      </p>
    );
  if (!report || !weekReport) return <p>Preparing your overview…</p>;
  const records = state.transactions.filter((t) => inPeriod(t, period));
  const summary = {
    sales: report.totals.netSalesCents,
    expenses: report.totals.netExpensesCents,
    cash: report.totals.cashMovementCents,
  };
  const pending = state.outbox.filter(
    (event) => event.status === "pending",
  ).length;
  const metrics = [
    {
      title: "Net sales",
      value: summary.sales,
      icon: CircleDollarSign,
      hint: "Recorded sales less refunds",
      className: "metric-primary",
    },
    {
      title: "Business expenses",
      value: summary.expenses,
      icon: ReceiptText,
      hint: "Expenses less recorded corrections",
    },
    {
      title: "Net movement",
      value: summary.sales - summary.expenses,
      icon: Wallet,
      hint: "Recorded sales minus expenses",
    },
    {
      title: "Cash movement",
      value: summary.cash,
      icon: Banknote,
      hint: "Cash sales minus cash expenses",
    },
  ];
  return (
    <>
      <div className="metric-grid">
        {metrics.map(({ title, value, icon: Icon, hint, className = "" }) => (
          <section className={`metric ${className}`} key={title}>
            <div>
              <span>{title}</span>
              <Icon size={19} />
            </div>
            <strong>{money(value)}</strong>
            <small>{hint}</small>
          </section>
        ))}
      </div>
      <div className="dashboard-middle">
        <CashFlow report={weekReport} />
        <ExpenseBreakdown categories={report.categories} />
      </div>
      <div className="dashboard-bottom">
        <section className="panel recent-transactions">
          <div className="panel-heading">
            <div>
              <h2>Recent activity</h2>
              <p>The latest entries in your book.</p>
            </div>
            <button
              className="text-button"
              onClick={() => onNavigate("transactions")}
            >
              View all <ArrowRight size={16} />
            </button>
          </div>
          <TransactionTable records={records.slice(0, 5)} onSelect={onSelect} />
        </section>
        <aside className="right-rail">
          {canWrite && <section className="quick-note">
            <div className="small-label">
              <span />A SMALL HABIT. A CLEARER PICTURE.
            </div>
            <h2>
              Keep the little
              <br />
              things in the book.
            </h2>
            <p>
              That delivery fee. Those packing supplies. Give every expense a
              home.
            </p>
            <button className="button secondary" onClick={onExpense}>
              <Plus size={17} />
              Add an expense
            </button>
          </section>}
          <button
            className="sync-summary"
            onClick={() => onNavigate("connections")}
            disabled={!canManageConnections}
          >
            <span className="sync-summary-icon">
              <Package size={20} />
            </span>
            <span>
              <strong>
                {state.mode === "store"
                  ? state.connection?.connected
                    ? state.catalogue?.stale
                      ? "Store refresh needs attention"
                      : "WooCommerce connected"
                    : "Connect your WooCommerce store"
                  : pending
                    ? `${pending} demo ${pending === 1 ? "sale" : "sales"} to sync`
                    : "Your local book is up to date"}
              </strong>
              <small>
                {state.mode === "store"
                  ? state.catalogue?.lastRefreshedAt
                    ? `Last refreshed ${new Date(state.catalogue.lastRefreshedAt).toLocaleTimeString()}`
                    : "No product sync yet"
                  : "Live inventory not connected"}
              </small>
            </span>
            <ArrowRight size={17} />
          </button>
        </aside>
      </div>
      <p className="overview-footnote">
        <ArrowDownToLine size={13} />
        Amounts in CAD.{" "}
        {state.mode === "store"
          ? "Minute Book entries only; website sales are not included."
          : "Demo data only."}{" "}
        Net movement is not profit; cash movement is not your cash balance.
      </p>
    </>
  );
}
