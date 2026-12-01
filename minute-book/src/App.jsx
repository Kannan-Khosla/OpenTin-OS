import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowDownToLine,
  Banknote,
  ChartNoAxesCombined,
  Settings,
  LogOut,
  ArrowRight,
  BookOpen,
  BookOpenCheck,
  Check,
  ChevronRight,
  CircleHelp,
  CreditCard,
  ExternalLink,
  LayoutDashboard,
  Link2,
  Menu,
  Package,
  Plus,
  ReceiptText,
  RefreshCw,
  Search,
  ShoppingBag,
  SlidersHorizontal,
  Smartphone,
  X,
} from "lucide-react";
import {
  api,
  inPeriod,
  periodRange,
  query,
  selectWorkspace,
  workspace as savedWorkspace,
} from "./ledger.js";
import {
  Dialog,
  ExpenseDialog,
  PaymentDialog,
  TransactionDialog,
} from "./Dialogs.jsx";
import Checkout from "./Checkout.jsx";
import Accounting from "./Accounting.jsx";
import WooConnection from "./WooConnection.jsx";
import WooPayment from "./WooPayment.jsx";
import PendingSales from "./PendingSales.jsx";
import Overview, { ExpenseBreakdown, TransactionTable } from "./Overview.jsx";

import { History, Reports, CashBook } from "./Records.jsx";
import Administration from "./Administration.jsx";
import { bookRoute, canOpenPage } from "./workspace.js";
import { ApplicationSwitcher, LinkedRecord, RestrictedPage, WorkspaceOverview, WorkspaceStatus, useLeaveGuard } from "./Workspace.jsx";
import { OSBrand } from "./os/OSChrome.jsx";

const navigation = [
  { id: "overview", label: "Overview", icon: LayoutDashboard },
  { id: "transactions", label: "Transactions", icon: ArrowRight },
  { id: "expenses", label: "Expenses", icon: ReceiptText },
  { id: "checkout", label: "Take a payment", icon: CreditCard },
  { id: "cash", label: "Cash book", icon: Banknote },
  { id: "reports", label: "Reports", icon: ChartNoAxesCombined },
  { id: "settings", label: "Workspace", icon: Settings },
  { id: "connections", label: "Connections", icon: Link2 },
  { id: "accounting", label: "Accounting", icon: BookOpenCheck },
];
const titles = {
  accounting: "Accounting",
  cash: "Cash book",
  reports: "Reports",
  settings: "Workspace settings",
  overview: "Overview",
  transactions: "Transactions",
  expenses: "Expenses",
  checkout: "Take a payment",
  connections: "Connections",
};
const subtitles = {
  accounting: "Prepare and review accounting in OpenTin. Read official figures from your connected accounting provider.",
  cash: "Open your drawer, track cash movements and close with confidence.",
  reports: "Follow your money across every recorded entry.",
  settings: "Manage people, protect your records and make it your own.",
  overview: "Your sales, spending, and the little things in between.",
  transactions: "A running record of money coming in and going out.",
  expenses: "Keep track of what it takes to run OpenTin.",
  checkout: "Record an off-website sale and keep your book in step.",
  connections: "See what is connected and what needs your attention.",
};

function InventoryStatus({ state, onRefresh, notify, online }) {
  const [busy, setBusy] = useState(false);
  const [simulateFailure, setSimulateFailure] = useState(false);
  const [error, setError] = useState("");
  const pending = state.outbox.filter((event) => event.status === "pending");
  async function sync() {
    setBusy(true);
    setError("");
    try {
      const result = await api("/sync", {
        idempotencyKey: crypto.randomUUID(),
        simulateFailure,
      });
      await onRefresh();
      notify(
        result.failed
          ? "Demo outage simulated. Paid sales stay recorded; inventory events are ready to retry."
          : `${result.delivered} demo inventory ${result.delivered === 1 ? "event" : "events"} delivered locally.`,
      );
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {state.mode === "demo" && (
        <section className="panel outbox">
          <div className="panel-heading">
            <div>
              <h2>Inventory event journal</h2>
              <p>Demo events are stored with the sale, ready for a retry.</p>
            </div>
            <button
              className="button primary"
              onClick={sync}
              disabled={busy || !pending.length}
            >
              <RefreshCw size={16} className={busy ? "spinning" : ""} />
              {busy ? "Simulating…" : "Try demo sync"}
            </button>
          </div>
          <label className="simulate-option">
            <input
              type="checkbox"
              checked={simulateFailure}
              onChange={(event) => setSimulateFailure(event.target.checked)}
              disabled={busy}
            />
            Simulate inventory outage
          </label>
          {!online && (
            <div className="error-banner" role="alert">
              You’re offline. Reconnect before saving or taking a payment.
              Unsaved forms stay on this device while the page remains open.
            </div>
          )}
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          {state.outbox.length ? (
            <div className="event-list">
              {state.outbox.slice(0, 12).map((event) => (
                <div className="event-row" key={event.id}>
                  <span className="event-icon">
                    {event.status === "delivered" ? (
                      <Check size={18} />
                    ) : (
                      <RefreshCw size={18} />
                    )}
                  </span>
                  <div>
                    <strong>
                      {state.transactions.find(
                        (t) => t.id === event.transactionId,
                      )?.description || "Recorded sale"}
                    </strong>
                    <small>{event.id}</small>
                    {event.lastError && (
                      <p className="form-error">{event.lastError}</p>
                    )}
                  </div>
                  <span
                    className={`status-badge ${event.status === "delivered" ? "success" : "warning"}`}
                  >
                    {event.status === "delivered"
                      ? "Demo delivered"
                      : "Demo queued"}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <div className="empty">
              <Package />
              <h3>No inventory events yet</h3>
              <p>Record a cash sale to create your first demo event.</p>
            </div>
          )}
          <p className="panel-note">
            Demo sync only updates this local workspace. No request is sent to
            OpenTin or a payment processor.
          </p>
        </section>
      )}
      <section className="panel stock-preview">
        <div className="panel-heading">
          <div>
            <h2>
              {state.mode === "store" ? "Store inventory" : "Sample inventory"}
            </h2>
            <p>
              {state.mode === "store"
                ? "Availability comes from your WooCommerce inventory. Every sale is checked again before payment."
                : "Local quantities update when you create a sale."}
            </p>
          </div>
          <span className="subtle-pill">
            {state.mode === "store"
              ? `${state.products.length} store products`
              : "Demo catalogue"}
          </span>
        </div>
        <div className="stock-grid">
          {state.products.map((p) => (
            <div key={p.id}>
              <Package size={21} />
              <span>
                <strong>{p.name}</strong>
                <small>{p.sku}</small>
              </span>
              <b>
                {p.stock}
                <small>available</small>
              </b>
            </div>
          ))}
        </div>
      </section>
    </>
  );
}

export default function App({ session, reloadSession, onSignOut }) {
  const owner = session.user.role === "owner";
  const [suite, setSuite] = useState(null);
  const [suiteError, setSuiteError] = useState("");
  const guard = useLeaveGuard();
  const capabilities = suite?.capabilities || {};
  const hasRecords = Boolean(suite && (capabilities.financeRead || capabilities.sales || capabilities.cash));
  useEffect(() => {
    let active = true;
    api("/workspace").then((value) => { if (active) setSuite(value); }).catch((err) => { if (active) setSuiteError(err.message); });
    return () => { active = false; };
  }, []);
  const [online, setOnline] = useState(navigator.onLine);
  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);
  const [workspace, setWorkspace] = useState(savedWorkspace);
  const activeWorkspace = useRef(workspace);
  activeWorkspace.current = workspace;
  const [page, setPage] = useState(
    navigation.some((n) => n.id === bookRoute(location.hash).page)
      ? bookRoute(location.hash).page
      : "overview",
  );
  const acceptedHash = useRef(location.hash || "#overview");
  const [linkedRecord, setLinkedRecord] = useState(() => bookRoute(location.hash).record);
  useEffect(() => { document.title = `${page === "accounting" ? "Accounting" : "Minute Book"} · OpenTin OS`; }, [page]);
  const [state, setState] = useState(null);
  const [error, setError] = useState("");
  const [period, setPeriod] = useState("month");
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("all");
  const [modal, setModal] = useState(null);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [toast, setToast] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const refreshSequence = useRef(0);
  const refresh = useCallback(async () => {
    if (!hasRecords) return;
    if (workspace !== activeWorkspace.current) return;
    const sequence = ++refreshSequence.current;
    try {
      const result = await api("/state", undefined, workspace);
      if (
        sequence === refreshSequence.current &&
        workspace === activeWorkspace.current
      ) {
        setState(result);
        setError("");
      }
    } catch (err) {
      if (
        sequence === refreshSequence.current &&
        workspace === activeWorkspace.current
      )
        setError(`Could not refresh your book. ${err.message}`);
    }
  }, [workspace, hasRecords]);
  useEffect(() => {
    refresh();
    const interval = setInterval(refresh, 10000);
    return () => clearInterval(interval);
  }, [refresh]);
  useEffect(() => {
    if (!owner || workspace !== "store" || !state?.connection?.connected) return;
    let stopped = false;
    const sync = async () => {
      try {
        await api("/woocommerce/refresh", {}, "store");
        if (!stopped) await refresh();
      } catch (err) {
        if (!stopped) setError(`Store refresh needs attention. ${err.message}`);
      }
    };
    sync();
    const interval = setInterval(sync, 30000);
    return () => {
      stopped = true;
      clearInterval(interval);
    };
  }, [owner, workspace, state?.connection?.connected, refresh]);
  useEffect(() => {
    if (!toast) return;
    const timeout = setTimeout(() => setToast(""), 6000);
    return () => clearTimeout(timeout);
  }, [toast]);
  useEffect(() => {
    const handler = () => {
      const route = bookRoute(location.hash);
      const id = route.page;
      if (navigation.some((n) => n.id === id)) {
        if (!guard.leave()) {
          history.replaceState(history.state, "", `${location.pathname}${location.search}${acceptedHash.current}`);
          return;
        }
        acceptedHash.current = location.hash;
        setPage(id);
        setModal(null);
        setLinkedRecord(route.record);
        setMobileOpen(false);
      }
    };
    window.addEventListener("hashchange", handler);
    return () => window.removeEventListener("hashchange", handler);
  }, []);
  function changeWorkspace(value) {
    if (value === workspace) return;
    if (!guard.leave()) return;
    selectWorkspace(value);
    refreshSequence.current += 1;
    setState(null);
    setModal(null);
    setWorkspace(value);
    setError("");
  }
  function navigate(id) {
    if (!guard.leave()) return;
    setModal(null);
    setPage(id);
    location.hash = id;
    setSearch("");
    setFilter("all");
    setMobileOpen(false);
    window.scrollTo({ top: 0 });
  }
  function openPanel(panel) {
    if (!guard.leave()) return;
    setMobileOpen(false);
    setModal({ ...panel, key: crypto.randomUUID() });
  }
  async function saved(message) {
    guard.mark(false);
    setModal(null);
    setToast(message);
    await refresh();
  }
  async function refreshNow() {
    setRefreshing(true);
    try {
      if (owner && workspace === "store" && state?.connection?.connected)
        await api("/woocommerce/refresh", {}, "store");
      await refresh();
    } catch (err) {
      setError(`Store refresh needs attention. ${err.message}`);
    } finally {
      setRefreshing(false);
    }
  }
  const navContents = (
    <>
      {navigation
        .filter((n) => canOpenPage(capabilities, n.id))
        .map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            className={`nav-item ${page === id ? "active" : ""}`}
            aria-current={page === id ? "page" : undefined}
            onClick={() => navigate(id)}
          >
            <Icon size={19} />
            <span>{label}</span>
            {page === id && <span className="nav-active-dot" />}
          </button>
        ))}
    </>
  );
  return (
    <div className={`app-shell opentin-os os-books ${page === "accounting" ? "accounting-shell" : ""}`} onInputCapture={guard.capture} onChangeCapture={guard.capture}>
      <a href="#main-content" className="skip-link">
        Skip to content
      </a>
      <aside className="sidebar">
        <OSBrand current={page === "accounting" ? "accounting" : "books"} />
        <div className="workspace-label">
          <BookOpen size={17} />
          <span>{page === "accounting" ? "Accounting" : "Minute Book"}</span>
        </div>
        <p className="nav-label">YOUR BUSINESS</p>
        <nav aria-label="Main navigation">{navContents}</nav>
        <div className="sidebar-bottom">
          <div className="workspace-status">
            <span className="status-light" />
            <strong>{session.business.businessName}</strong>
            <p>
              {workspace === "store"
                ? state?.connection?.connected
                  ? state?.connection?.localTest ? "Local test shop · simulated data." : "Connected to your store."
                  : "Local Business ledger."
                : "Room to try things out."}
              <br />
              {workspace === "store"
                ? state?.connection?.connected
                  ? state?.connection?.localTest ? "No real payments or live stock writes." : "Payments handled by WooPayments."
                  : "Expenses and cash records are available."
                : "No live transactions."}
            </p>
            {capabilities.administration && <button onClick={() => navigate("connections")}>
              View connections <ArrowRight size={14} />
            </button>}
          </div>
          <button
            className="help-link"
            onClick={() => openPanel({ type: "help" })}
          >
            <CircleHelp size={18} />A little help
          </button>
          <div className="owner">
            <span>O</span>
            <div>
              <strong>{session.user.displayName}</strong>
              <small>
                {workspace === "store" ? "Business workspace" : "Demo workspace"}
              </small>
            </div>
            <span className="owner-dot" />
          </div>
        </div>
      </aside>
      <div className="main-shell">
        <header className="topbar">
          <div className="breadcrumb">
            <BookOpen size={17} />
            <span>OpenTin OS</span>
            <ChevronRight size={13} />
            <strong>{page === "accounting" ? "Accounting" : "Minute Book"}</strong>
          </div>
          <div className="topbar-right">
            <label className="workspace-switch">
              <span className="sr-only">Workspace</span>
              <select
                aria-label="Workspace"
                value={workspace}
                onChange={(event) => changeWorkspace(event.target.value)}
              >
                <option value="demo">Sample workspace</option>
                <option value="store">Business workspace</option>
              </select>
            </label>
            {page !== "accounting" && <button
              className="icon-button"
              aria-label="Refresh ledger"
              onClick={refreshNow}
            >
              <RefreshCw className={refreshing ? "spinning" : ""} size={17} />
            </button>}
            <span
              className="topbar-avatar"
              aria-label={session.user.displayName}
            >
              {session.user.displayName.slice(0, 1)}
            </span>
          </div>
          <button
            className="mobile-menu icon-button"
            aria-label="Open navigation"
            aria-expanded={mobileOpen}
            onClick={() => setMobileOpen(true)}
          >
            <Menu size={22} />
          </button>
        </header>
        <ApplicationSwitcher workspace={suite} onLeave={guard.leave} currentModule={page === "accounting" ? "accounting" : "books"} />
        <main id="main-content" tabIndex={-1}>
          <WorkspaceStatus workspace={suite} localTest={state?.connection?.localTest === true} />
          <div className={`page-heading ${page === "overview" ? "overview-heading" : ""}`}>
            <div>
              <p className="eyebrow">
                {page === "overview"
                  ? `YOUR MINUTE BOOK / ${new Intl.DateTimeFormat("en-CA", { month: "long", day: "numeric", year: "numeric", timeZone: session.business.timezone }).format(new Date())}`
                  : `${page === "accounting" ? "OPENTIN OS" : "MINUTE BOOK"} / ${navigation.find((n) => n.id === page)?.label.toUpperCase()}`}
              </p>
              <h1>{titles[page]}</h1>
              <p className="page-description">{subtitles[page]}</p>
            </div>
            <div className="heading-actions">
              {!["checkout", "accounting"].includes(page) && capabilities.financeWrite && (
                <button
                  className="button secondary"
                  onClick={() => openPanel({ type: "expense" })}
                  disabled={!state}
                >
                  <Plus size={17} />
                  Add expense
                </button>
              )}
              {!["checkout", "accounting"].includes(page) && capabilities.sales && (
                <button
                  className="button primary"
                  onClick={() => navigate("checkout")}
                >
                  <CreditCard size={17} />
                  Record a sale
                </button>
              )}
            </div>
          </div>
          <div id="books-workflow-panel" className="workflow-slot" />
          {page === "overview" && suite && <WorkspaceOverview workspace={suite} onLeave={guard.leave} />}
          {suiteError && <div className="error-banner" role="alert">Workspace access could not be checked. {suiteError} Reload to try again.</div>}
          {linkedRecord && <LinkedRecord record={linkedRecord} refreshKey={state} workspace={suite} canRead={capabilities.financeRead} canWrite={capabilities.financeWrite} onLeave={guard.leave} onTransaction={(transaction) => openPanel({ type: "transaction", transaction })} onExpense={(receiving) => openPanel({ type: "expense", receiving })} />}
          {error && (
            <div className="error-banner" role="alert">
              <span>{error}</span>
              <button className="text-button" onClick={refresh}>
                Try again
              </button>
            </div>
          )}
          {suite && !canOpenPage(capabilities, page) ? <RestrictedPage /> : suite && page === "accounting" ? <Accounting key={workspace} session={session} workspace={workspace} onDirtyChange={guard.mark} onLeave={guard.leave} /> : suite && !hasRecords ? (page === "settings" ? <Administration session={session} reloadSession={reloadSession} onSignOut={onSignOut} notify={setToast} /> : <section className="panel permission-state"><Package size={26} /><h2>Your workspace is ready.</h2><p>Use Inventory above for stock and fulfilment. Financial records are limited to roles with ledger access.</p></section>) : !state ? (
            <div className="loading-state" aria-busy="true">
              <div />
              <div />
              <p>
                {error
                  ? "Start the local API server to open your ledger."
                  : "Opening your book…"}
              </p>
            </div>
          ) : (
            <>
              {["overview", "transactions", "expenses"].includes(page) && (
                <div className="workspace-toolbar">
                  <div className="workspace-tabs">
                    <span className="active">
                      <span />
                      {page === "overview"
                        ? "Business overview"
                        : page === "expenses"
                          ? "Expense book"
                          : "All activity"}
                    </span>
                    <span className="workspace-caption">
                      All amounts in CAD
                    </span>
                  </div>
                  <div>
                    <label className="period-select">
                      <span className="sr-only">Reporting period</span>
                      <select
                        value={period}
                        onChange={(e) => setPeriod(e.target.value)}
                      >
                        <option value="month">This month</option>
                        <option value="week">Last 7 days</option>
                        <option value="today">Today</option>
                        <option value="all">All time</option>
                      </select>
                    </label>
                    {owner && (
                      <a
                        className="export-button"
                        href={`/api/export?${query({ ...periodRange(period), workspace })}`}
                        download="opentin-minute-book.csv"
                        title="Export entries in this period"
                      >
                        <ArrowDownToLine size={16} />
                        <span>Export period</span>
                      </a>
                    )}
                  </div>
                </div>
              )}
              {page === "overview" && capabilities.financeRead && (
                <Overview
                  state={state}
                  period={period}
                  onSelect={(transaction) =>
                    openPanel({ type: "transaction", transaction })
                  }
                  onNavigate={navigate}
                  onExpense={() => openPanel({ type: "expense" })}
                  canWrite={capabilities.financeWrite}
                  canManageConnections={capabilities.administration}
                />
              )}
              {(page === "transactions" || page === "expenses") && (
                <History
                  key={workspace + page}
                  expenses={page === "expenses"}
                  period={period}
                  revision={state}
                  owner={capabilities.export}
                  onSelect={(transaction) =>
                    openPanel({ type: "transaction", transaction })
                  }
                />
              )}
              {page === "cash" && (
                <CashBook
                  key={workspace}
                  owner={owner}
                  revision={state}
                  onSaved={(message) => {
                    guard.mark(false);
                    setToast(message);
                    refresh();
                  }}
                />
              )}
              {page === "reports" && (
                <Reports key={workspace} revision={state} owner={capabilities.export} />
              )}
              {page === "settings" && (
                <Administration
                  session={session}
                  reloadSession={reloadSession}
                  onSignOut={onSignOut}
                  notify={setToast}
                />
              )}
              {page === "checkout" && workspace === "store" && capabilities.sales && <PendingSales revision={state} onResume={(transaction) => openPanel({ type: "payment", transaction })} />}
              {page === "checkout" && (
                <Checkout
                  key={workspace}
                  state={state}
                  products={state.products}
                  onSaved={saved}
                  onPayment={async (transaction) => {
                    guard.mark(false);
                    openPanel({ type: "payment", transaction });
                    await refresh();
                  }}
                  onDirtyChange={guard.mark}
                />
              )}
              {page === "connections" && capabilities.administration && (
                <>
                  {suite.mode === "isolated" && !suite.integrations?.salesReportingEnabled ? <section className="panel permission-state"><Link2 size={26} /><h2>Connections come after acceptance.</h2><p>This development workspace cannot save store keys, collect live payments or write live stock. Your current WordPress system remains in use.</p></section> : <WooConnection
                    onRefresh={() => { guard.mark(false); return refresh(); }}
                    onWorkspace={changeWorkspace}
                    notify={setToast}
                  />}
                  <InventoryStatus
                    state={state}
                    onRefresh={refresh}
                    notify={setToast}
                    online={online}
                  />
                </>
              )}
            </>
          )}
          <footer className="main-footer">
            <span>
              <BookOpen size={13} />A little more clarity. Every day.
            </span>
            <span>
              OpenTin {page === "accounting" ? "Accounting" : "Minute Book"} <span className="footer-dot">·</span>{" "}
              {workspace === "store" ? "Business ledger" : "Demo workspace"}
            </span>
          </footer>
        </main>
      </div>
      <nav className="mobile-bottom-nav" aria-label="Mobile navigation">
        {navigation.filter((item) => canOpenPage(capabilities, item.id)).slice(0, 4).map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            className={page === id ? "active" : ""}
            aria-current={page === id ? "page" : undefined}
            onClick={() => navigate(id)}
          >
            <Icon size={20} />
            <span>{id === "checkout" ? "New sale" : label}</span>
          </button>
        ))}
      </nav>
      {mobileOpen && (
        <Dialog
          title={page === "accounting" ? "Accounting navigation" : "Minute Book navigation"}
          eyebrow="OPENTIN OS"
          onClose={() => setMobileOpen(false)}
        >
          <nav className="dialog-nav" aria-label="All pages">
            {navContents}
          </nav>
          <button
            className="button secondary"
            onClick={() => {
              setMobileOpen(false);
              openPanel({ type: "help" });
            }}
          >
            Help & setup
          </button>
        </Dialog>
      )}
      {modal?.type === "expense" && state && (
        <ExpenseDialog
          key={modal.key}
          categories={state.categories}
          receiving={modal.receiving}
          onClose={() => { if (guard.leave()) setModal(null); }}
          onSaved={saved}
        />
      )}
      {modal?.type === "transaction" && (
        <TransactionDialog
          key={modal.key}
          transaction={
            state?.transactions.find((t) => t.id === modal.transaction.id) ||
            modal.transaction
          }
          onClose={() => setModal(null)}
          owner={capabilities.financeWrite}
          suite={suite}
          onLeave={guard.leave}
          onSaved={saved}
          onResume={(transaction) => openPanel({ type: "payment", transaction })}
        />
      )}
      {modal?.type === "payment" &&
        modal.transaction.source === "woocommerce" && (
          <WooPayment
            key={modal.key}
            transaction={
              state?.transactions.find((t) => t.id === modal.transaction.id) ||
              modal.transaction
            }
            connection={state?.connection}
            suite={suite}
            onLeave={guard.leave}
            onClose={() => setModal(null)}
            onRefresh={refresh}
            onSaved={saved}
          />
        )}
      {modal?.type === "payment" &&
        modal.transaction.source !== "woocommerce" && (
          <PaymentDialog
            key={modal.key}
            transaction={modal.transaction}
            onClose={() => setModal(null)}
            onSaved={saved}
          />
        )}
      {modal?.type === "help" && (
        <Dialog
          title="A place for the everyday details."
          key={modal.key}
          eyebrow="YOUR MINUTE BOOK"
          onClose={() => setModal(null)}
        >
          <div className="help-content">
            <p>
              Record a sale, log an expense, and see where your money goes.
              Every entry is saved in your private workspace.
            </p>
            <div>
              <ReceiptText />
              <section>
                <h3>Start with an expense</h3>
                <p>
                  Add a merchant, amount and category. Export all entries as a
                  CSV for your records.
                </p>
              </section>
            </div>
            <div>
              <ShoppingBag />
              <section>
                <h3>Try an off-website sale</h3>
                <p>
                  In the demo workspace, try sample products without moving
                  money. In the store workspace, review a WooCommerce quote,
                  collect payment and complete the sale after handing over the
                  goods.
                </p>
              </section>
            </div>
            <div>
              <Link2 />
              <section>
                <h3>Connect the real business</h3>
                <p>
                  Open Connections to add your WooCommerce key pair and test the
                  store bridge. WooPayments handles card collection on your
                  store's payment page through the order’s QR code or payment link. Only a verified
                  payment can be completed against inventory.
                </p>
              </section>
            </div>
            <p className="help-note">
              This is an operations ledger, not a statutory corporate minute
              book or accounting system. Demo totals do not calculate sales tax.
            </p>
            <a
              className="text-button"
              href="https://opentin.ca"
              target="_blank"
              rel="noreferrer"
            >
              Visit OpenTin <ExternalLink size={14} />
            </a>
          </div>
          <div className="dialog-footer">
            <button className="button primary" onClick={() => setModal(null)}>
              Got it
            </button>
          </div>
        </Dialog>
      )}
      <div className="toast-region" aria-live="polite" aria-atomic="true">
        {toast && (
          <div className="toast">
            <Check size={18} />
            <span>{toast}</span>
            <button
              className="icon-button"
              aria-label="Dismiss notification"
              onClick={() => setToast("")}
            >
              <X size={16} />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
