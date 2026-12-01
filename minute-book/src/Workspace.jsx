import { useEffect, useRef, useState } from "react";
import { ArrowRight, BookOpen, BookOpenCheck, ChartNoAxesCombined, ContactRound, LockKeyhole, Package, Unplug } from "lucide-react";
import { api, money } from "./ledger.js";
import { moduleLink } from "./workspace.js";
import { OSModules } from "./os/OSChrome.jsx";
import { hasPendingWorkflow } from "./os/usePendingWorkflow.js";

export function useLeaveGuard() {
  const dirty = useRef(false);
  const forms = useRef(new Set());
  const hasDraft = () => dirty.current || [...forms.current].some(form => form.isConnected);
  useEffect(() => {
    const beforeUnload = (event) => {
      if (!hasDraft() && !hasPendingWorkflow()) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, []);
  return {
    capture(event) {
      if (event.target.closest("[data-filter-form]")) return;
      const form = event.target.closest("form, [data-unsaved-changes]");
      if (form) forms.current.add(form);
    },
    mark(value = true) { dirty.current = value; if (!value) forms.current.clear(); },
    leave() {
      if (hasPendingWorkflow()) return false;
      if (hasDraft() && !window.confirm("Leave this page? Unsaved changes will be lost. Stay here to finish or save them first.")) return false;
      dirty.current = false;
      forms.current.clear();
      return true;
    },
  };
}

export function ApplicationSwitcher({ workspace, onLeave, currentModule = "books" }) {
  const modules = ["books", "inventory", "accounting", "analytics", "crm"]
    .filter((id) => id !== "accounting" || id === currentModule || workspace?.capabilities?.accounting)
    .filter((id) => id !== 'crm' || workspace?.capabilities?.crmRead)
    .filter((id) => id !== 'analytics' || workspace?.capabilities?.analyticsRead)
    .map((id) => {
      let href = moduleLink(workspace, id);
      if (href && id !== "inventory") {
        const destination = new URL(href, window.location.origin);
        if (destination.origin === window.location.origin && destination.pathname === window.location.pathname && !destination.search)
          href = destination.hash || "#overview";
      }
      return { id, href, disabledReason: workspace?.capabilities?.[id] === false ? "Access restricted" : "Not configured" };
    });
  return <OSModules current={currentModule} modules={modules} onLeave={onLeave} />;
}

export function WorkspaceStatus({ workspace, localTest = false }) {
  if (!workspace) return null;
  if (localTest) return <div className="suite-status" role="status"><Package size={18} /><div><strong>Local test shop</strong><span>Invented products and simulated payments. Stock updates stay in this separate local test database.</span></div><span className="subtle-pill">No real charges</span></div>;
  const isolated = workspace.mode === "isolated";
  const connected = workspace.integrations?.enabled && workspace.mode === "connected";
  const sharedDisconnected = workspace.sharedSession && !connected;
  return (
    <div className={`suite-status ${connected ? "is-connected" : ""}`} role="status">
      {connected ? <Package size={18} /> : <Unplug size={18} />}
      <div><strong>{sharedDisconnected ? "WooCommerce disconnected" : isolated ? "Local workspace" : connected ? "Connected workspace" : "Store disconnected"}</strong><span>{sharedDisconnected ? "WooCommerce syncing and payment collection are disabled. Local Inventory and Minute Book are available." : isolated ? "Local expenses and cash records are available. WooCommerce syncing and payment collection are disabled." : workspace.integrations?.reason || (connected ? "Connected to WooCommerce. Check payment and stock status before handoff." : "Store products, payments and inventory updates are unavailable.")}</span></div>
      <span className="subtle-pill">{connected ? "Store connected" : sharedDisconnected || isolated ? "Local workspaces available" : "No live transactions"}</span>
    </div>
  );
}

export function WorkspaceOverview({ workspace, onLeave }) {
  const inventory = moduleLink(workspace, "inventory");
  const accounting = moduleLink(workspace, "accounting");
  const analytics = moduleLink(workspace, 'analytics');
  const crm = moduleLink(workspace, 'crm');
  return (
    <section className="suite-overview" aria-label="Your applications">
      <div><BookOpen size={21} /><div><strong>Minute Book & Ledger</strong><p>Expenses, sales and cash records.</p></div><span className="subtle-pill">You are here</span></div>
      <div><Package size={21} /><div><strong>Inventory & Operations</strong><p>Stock, receiving and order fulfilment.</p></div>{inventory ? <a className="text-button" href={inventory} onClick={(event) => { if (!onLeave()) event.preventDefault(); }}>Open inventory <ArrowRight size={16} /></a> : <span className="application-unavailable">{workspace?.capabilities?.inventory === false ? "Access restricted" : "Not configured"}</span>}</div>
      {accounting && <div><BookOpenCheck size={21} /><div><strong>Accounting</strong><p>Reviewed drafts and connected accounting reports.</p></div><a className="text-button" href={accounting} onClick={(event) => { if (!onLeave()) event.preventDefault(); }}>Open accounting <ArrowRight size={16} /></a></div>}
      {crm && <div><ContactRound size={21} /><div><strong>CRM</strong><p>Contacts, sales pipelines and communication drafts.</p></div><a className="text-button" href={crm} onClick={(event) => { if (!onLeave()) event.preventDefault(); }}>Open CRM <ArrowRight size={16} /></a></div>}
      {analytics && <div><ChartNoAxesCombined size={21} /><div><strong>Analytics</strong><p>Website performance, search and email insights.</p></div><a className="text-button" href={analytics} onClick={(event) => { if (!onLeave()) event.preventDefault(); }}>Open analytics <ArrowRight size={16} /></a></div>}
    </section>
  );
}

export function RestrictedPage() {
  return <section className="panel permission-state"><LockKeyhole size={26} /><h2>This page is outside your role.</h2><p>Your account can open the applications and actions shown in the navigation. Ask an owner if you need different access.</p></section>;
}

export function LinkedRecord({ record, workspace, canRead, canWrite, onTransaction, onExpense, onLeave, refreshKey }) {
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    setResult(null);
    setError("");
    if (!record || record.invalid || !canRead) return;
    api(`/workspace/records/${record.kind}/${record.id}`)
      .then((data) => { if (active) setResult(data); })
      .catch((err) => { if (active) setError(err.message); });
    return () => { active = false; };
  }, [record?.kind, record?.id, record?.invalid, canRead, retry, refreshKey]);
  if (!record) return null;
  if (!canRead) return <RestrictedPage />;
  if (record.invalid) return <p className="form-error" role="alert">This record link is invalid. Open the record again from Inventory.</p>;
  const reference = result?.reference;
  const sourceLink = moduleLink(workspace, "inventory", record);
  return (
    <section className="panel linked-record" aria-label="Linked inventory record">
      <div className="panel-heading"><div><p className="eyebrow">FROM INVENTORY</p><h2>{record.kind === "order" ? `WooCommerce order #${record.id}` : `Receiving ${reference?.number || `#${record.id}`}`}</h2></div>{sourceLink && <a className="text-button" href={sourceLink} onClick={(event) => { if (!onLeave()) event.preventDefault(); }}>View inventory record <ArrowRight size={16} /></a>}</div>
      {error ? <p className="form-error" role="alert">{error} <button className="text-button" onClick={() => setRetry((value) => value + 1)}>Try again</button></p> : !result ? <p role="status">Finding the linked record…</p> : result.transaction ? <><p>This inventory record already has a ledger entry.</p><button className="button secondary" onClick={() => onTransaction(result.transaction)}>Open recorded entry <ArrowRight size={16} /></button></> : record.kind === "receiving" && reference ? <><p>{reference.supplier || "Supplier not recorded"}{Number.isSafeInteger(reference.amountCents) ? ` · ${money(reference.amountCents)} receiving value` : ""}</p><p>Receiving stock does not record a payment. Confirm the amount, date and payment method before saving an expense.</p>{canWrite && <button className="button primary" onClick={() => onExpense(reference)}>Prepare expense <ArrowRight size={16} /></button>}</> : <p>No ledger entry is linked yet. A payment or receiving record does not create a financial entry until it is verified.</p>}
    </section>
  );
}
