import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { ArrowRight, ArrowUpRight, BookOpenCheck, Check, ChevronLeft, ChevronRight, CircleAlert, ClipboardList, ExternalLink, FileBarChart2, FileText, Link2, LockKeyhole, Plus, RefreshCw, ShieldCheck, Trash2, X } from "lucide-react";
import { money, query, today } from "./ledger.js";
import { accountingRequest, decimalAmount, documentKinds, exactCents, recordNames, referenceEntities, reportNames, reportRows, safeAccountingExternalUrl, safeQuickBooksConnectUrl } from "./accounting.js";
import "./Accounting.css";

const Gst = lazy(() => import("./Gst.jsx"));
const tabs = [
  ["overview", "Overview", BookOpenCheck], ["drafts", "Review drafts", ClipboardList],
  ["records", "QuickBooks records", FileText], ["reports", "Financial reports", FileBarChart2], ["gst", "2025 GST/HST", FileText], ["connection", "Connection & mappings", Link2],
];
const mappingFields = [
  ["expenseAccountId", "Expense account", "Account"], ["paymentAccountId", "Payment account", "Account"],
  ["salesItemId", "Sales item", "Item"], ["customerId", "Default customer", "Customer"], ["vendorId", "Default supplier", "Vendor"],
  ["taxCodeId", "Tax code", "TaxCode"], ["inventoryAccountId", "Inventory asset account", "Account"], ["costOfGoodsAccountId", "Cost of goods sold account", "Account"],
];
const erpRecordNames = { Purchase: "Purchase invoices (paid at entry)", Bill: "Purchase invoices (standard)", Invoice: "Customer invoices (standard)", SalesReceipt: "POS sales invoices", RefundReceipt: "POS credit notes", CreditMemo: "Customer credit notes (standard)", JournalEntry: "Journal entries" };
const erpPreviewNotice = "Paid expense, cash sale and refund previews are financial Journal Entries. They do not settle ERPNext invoices or restock inventory. Supplier bills prepare Purchase Invoices; customer invoices prepare Sales Invoices.";
function ProviderLink({ provider, children, ...props }) {
  return provider.externalUrl ? <a className="text-button" href={provider.externalUrl} target="_blank" rel="noopener noreferrer" {...props}>{children}</a> : null;
}
const emptyCatalog = () => Object.fromEntries(referenceEntities.map((name) => [name, { items: [], hasMore: false, nextStart: 1 }]));
const defaultDates = () => ({ from: `${today().slice(0, 7)}-01`, to: today() });

function ErrorMessage({ error, onRetry }) {
  return error ? <div className="accounting-error" role="alert"><CircleAlert size={18} /><span>{error}</span>{onRetry && <button className="text-button" onClick={onRetry}>Try again</button>}</div> : null;
}
function EmptyState({ icon: Icon = FileText, title, children, action }) {
  return <div className="accounting-empty"><Icon size={28} aria-hidden="true" /><h3>{title}</h3><p>{children}</p>{action}</div>;
}
function StatusBadge({ status }) {
  return <span className={`accounting-badge is-${status}`}>{({ draft: "Draft", ready: "Approved preview", posted: "Posted", attention: "Needs attention" })[status] || status}</span>;
}
function Pager({ page, hasMore, onPage, busy, label = "records" }) {
  return <div className="accounting-pager" aria-label={`${label} pagination`}><span>Page {page}</span><div><button className="button secondary" disabled={busy || page === 1} onClick={() => onPage(page - 1)}><ChevronLeft size={16} />Previous</button><button className="button secondary" disabled={busy || !hasMore} onClick={() => onPage(page + 1)}>Next<ChevronRight size={16} /></button></div></div>;
}
function DateFields({ value, onChange, asOf = false }) {
  if (asOf) return <label className="field">Report as of<input type="date" required value={value.to} onChange={(event) => onChange({ ...value, to: event.target.value })} /></label>;
  return <><label className="field">From<input type="date" required value={value.from} onChange={(event) => onChange({ ...value, from: event.target.value })} /></label><label className="field">To<input type="date" required value={value.to} min={value.from} onChange={(event) => onChange({ ...value, to: event.target.value })} /></label></>;
}
function ReferenceField({ label, entity, value, onChange, catalog, onMore, disabled }) {
  const available = catalog[entity] || { items: [] };
  const items = available.items.filter((item) => item.Active !== false && (entity !== "Item" || ["Service", "NonInventory"].includes(item.Type)));
  return <label className="field">{label}<select value={value || ""} onChange={(event) => onChange(event.target.value)} disabled={disabled}><option value="">Choose {label.toLowerCase()}…</option>{value && !items.some((item) => String(item.Id) === String(value)) && <option value={value}>Saved selection · {value} (verify connection)</option>}{items.map((item) => <option key={item.Id} value={item.Id}>{entity === "TaxCode" && /^(purchase|sales):/.test(item.Id) ? `${item.Id.startsWith("purchase:") ? "Purchase" : "Sales"} · ${item.Name || item.Id.split(":").slice(1).join(":")}` : item.FullyQualifiedName || item.DisplayName || item.Name || item.Id}</option>)}</select>{available.hasMore && <button type="button" className="text-button" onClick={() => onMore(entity)} disabled={disabled}>Load more {entity.toLowerCase()} choices</button>}</label>;
}
function useCatalog(connection) {
  const [catalog, setCatalog] = useState(emptyCatalog);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const generation = useRef(0);
  async function load(entity, start = 1) {
    const version = generation.current;
    try {
      const result = await accountingRequest(`references?${query({ entity, start })}`);
      if (version === generation.current) setCatalog((prior) => ({ ...prior, [entity]: { ...result, items: start === 1 ? result.items : [...prior[entity].items, ...result.items] } }));
    } catch (err) { if (version === generation.current) setError(err.message); }
  }
  useEffect(() => {
    generation.current += 1;
    setCatalog(emptyCatalog()); setError(""); setLoading(false);
    if (!connection?.connected || connection.needsReconnect) return;
    setLoading(true);
    const version = generation.current;
    Promise.all(referenceEntities.map((entity) => load(entity))).finally(() => { if (version === generation.current) setLoading(false); });
    return () => { generation.current += 1; };
  }, [connection?.connected, connection?.needsReconnect, connection?.realmId]);
  return { catalog, error, loading, more: (entity) => load(entity, catalog[entity].nextStart), reload: () => { setError(""); return Promise.all(referenceEntities.map((entity) => load(entity))); } };
}

function AccountingOverview({ state, onTab, provider }) {
  const connected = state.connection.connected && !state.connection.needsReconnect;
  const counts = [["draft", "Drafts to review"], ["ready", "Approved previews"], ["attention", "Need attention"], ["posted", "Previously posted"]];
  return <div className="accounting-overview">
    <section className="accounting-intro"><div className="accounting-intro-copy"><p className="eyebrow">ACCOUNTING REVIEW</p><h2>Review your business records</h2><p>Prepare expenses, bills and sales. Review each draft before it enters {provider.label}.</p><button className="button" onClick={() => onTab("drafts")}>Review your drafts<ArrowRight size={17} /></button></div><div className="accounting-intro-status"><ShieldCheck size={26} aria-hidden="true" /><strong>{state.financialWritesEnabled ? "Post only after owner approval" : "Financial posting is locked"}</strong><p>{state.financialWritesEnabled ? "Approve the draft, then confirm posting to the connected company. Nothing posts automatically." : `Drafts and approvals stay in OpenTin. Posting to ${provider.label} is disabled.`}</p><span className="accounting-badge">{state.financialWritesEnabled ? "Owner confirmation · CAD" : "Review only · CAD"}</span></div></section>
    <section className="accounting-counts" aria-label="Local accounting review counts">{counts.map(([key, label]) => <div key={key}><span>{label}</span><strong>{state.counts[key] ?? 0}</strong><small>OpenTin review records</small></div>)}</section>
    <div className="accounting-two-columns"><section className="panel"><div className="panel-heading"><div><p className="eyebrow">{provider.fullLabel.toUpperCase()}</p><h2>{connected ? state.connection.companyName || "Your connected company" : "Your company connection"}</h2></div><span className={`accounting-badge ${connected ? "is-ready" : ""}`}>{connected ? "Connected" : state.connection.needsReconnect ? "Reconnect needed" : "Not connected"}</span></div><p className="accounting-copy">{connected ? `${provider.label} records and reports come from this company. They are shared provider data, even when you are reviewing sample OpenTin drafts.` : `No live financial figures are available yet. An owner can ${provider.erpnext ? "verify" : "authorize"} the client’s ${provider.label} company once the server connection is configured.`}</p><dl className="accounting-facts"><div><dt>Environment</dt><dd>{state.connection.environment === "production" ? "Production" : "Sandbox"}</dd></div><div><dt>Official financial books</dt><dd>{provider.fullLabel}</dd></div><div><dt>Physical stock</dt><dd>OpenTin Inventory</dd></div></dl><button className="text-button" onClick={() => onTab("connection")}>View connection & mappings<ArrowRight size={16} /></button></section>
    <section className="panel"><div className="panel-heading"><div><p className="eyebrow">BEFORE YOU RELY ON PROFIT</p><h2>Make the accounting complete.</h2></div></div><ol className="accounting-checklist"><li><span>1</span><div><strong>Review tax and classification</strong><p>A recorded payment does not establish its tax treatment or expense category.</p></div></li><li><span>2</span><div><strong>Establish historical inventory costs</strong><p>Current item prices cannot prove the cost of a past sale.</p></div></li><li><span>3</span><div><strong>Reconcile the official books</strong><p>Bank matching, tax filing and official period closing remain in {provider.label}.</p></div></li></ol></section></div>
  </div>;
}

function DraftEditor({ document, workspace, catalog, onMore, onSaved, onCancel, onDirtyChange, onSavingChange, provider }) {
  const [value, setValue] = useState(() => ({
    kind: document?.kind || "expense", date: document?.date || today(), description: document?.description || "", partyId: document?.partyId || "", paymentAccountId: document?.paymentAccountId || "", taxCodeId: document?.taxCodeId || "",
    net: document ? decimalAmount(document.netCents) : "", tax: document ? decimalAmount(document.taxCents) : "0.00", classificationReviewed: Boolean(document?.classificationReviewed), taxReviewed: Boolean(document?.taxReviewed),
    lines: document?.lines?.length ? document.lines.map((line) => ({ ...line, amount: decimalAmount(line.amountCents) })) : [],
  }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submitting = useRef(false);
  const mounted = useRef(false);
  const descriptionInput = useRef(null);
  useEffect(() => { mounted.current = true; descriptionInput.current?.focus(); return () => { mounted.current = false; }; }, []);
  const journal = value.kind === "journal";
  const expense = ["expense", "bill"].includes(value.kind);
  function change(key, next) { setValue((prior) => ({ ...prior, [key]: next })); onDirtyChange(true); }
  function changeKind(kind) { setValue((prior) => ({ ...prior, kind, partyId: "", lines: kind === "journal" ? [{ side: "debit", accountId: "", amount: "", description: "" }, { side: "credit", accountId: "", amount: "", description: "" }] : [] })); onDirtyChange(true); }
  function lineChange(index, key, next) { change("lines", value.lines.map((line, i) => i === index ? { ...line, [key]: next } : line)); }
  async function submit(event) {
    event.preventDefault();
    if (submitting.current) return;
    setError("");
    try {
      const lines = value.lines.map((line) => ({ ...(journal || expense ? { accountId: line.accountId || "" } : { itemId: line.itemId || "" }), ...(journal ? { side: line.side } : {}), description: line.description || value.description, amountCents: exactCents(line.amount) }));
      const body = { ...(document ? { id: document.id, revision: document.revision } : {}), workspace, kind: value.kind, date: value.date, description: value.description.trim(), classificationReviewed: value.classificationReviewed, taxReviewed: value.taxReviewed, lines };
      if (!journal) Object.assign(body, { partyId: value.partyId, paymentAccountId: value.paymentAccountId, taxCodeId: value.taxCodeId, netCents: exactCents(value.net), taxCents: exactCents(value.tax) });
      if (journal && lines.reduce((sum, line) => sum + (line.side === "debit" ? line.amountCents : -line.amountCents), 0) !== 0) throw new Error("Journal debits and credits must balance before saving.");
      submitting.current = true;
      onSavingChange(true);
      setBusy(true);
      const result = await accountingRequest("documents", body);
      if (mounted.current) { onDirtyChange(false); onSaved(result.document); }
    } catch (err) { if (mounted.current) setError(err.message); } finally { submitting.current = false; if (mounted.current) { setBusy(false); onSavingChange(false); } }
  }
  let total; try { total = money(exactCents(value.net) + exactCents(value.tax)); } catch { total = "Enter amounts"; }
  return <section className="panel accounting-editor" aria-labelledby="accounting-editor-title"><div className="panel-heading"><div><p className="eyebrow">LOCAL REVIEW RECORD</p><h2 id="accounting-editor-title">{document ? "Edit draft" : "Prepare a new draft"}</h2><p>Saving here does not create transactions in {provider.label}.</p>{provider.erpnext && <p>{erpPreviewNotice}</p>}</div><button className="icon-button" aria-label="Close draft editor" disabled={busy} onClick={onCancel}><X size={19} /></button></div>
    <form onSubmit={submit}><fieldset disabled={busy} style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}><div className="accounting-form-grid"><label className="field">Document type<select value={value.kind} onChange={(event) => changeKind(event.target.value)} disabled={!!document}>{Object.entries(documentKinds).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label><label className="field">Accounting date<input type="date" value={value.date} required onChange={(event) => change("date", event.target.value)} /></label><label className="field accounting-full-width">Description<textarea ref={descriptionInput} rows={2} maxLength={1000} required value={value.description} onChange={(event) => change("description", event.target.value)} placeholder="What happened, and what is this record for?" /></label>
    {!journal && <><ReferenceField label={expense ? "Supplier" : "Customer"} entity={expense ? "Vendor" : "Customer"} value={value.partyId} onChange={(next) => change("partyId", next)} catalog={catalog} onMore={onMore} /><ReferenceField label="Tax code" entity="TaxCode" value={value.taxCodeId} onChange={(next) => change("taxCodeId", next)} catalog={catalog} onMore={onMore} />{["expense", "sale", "refund"].includes(value.kind) && <ReferenceField label="Payment account" entity="Account" value={value.paymentAccountId} onChange={(next) => change("paymentAccountId", next)} catalog={catalog} onMore={onMore} />}<label className="field">Net amount · CAD<input inputMode="decimal" required value={value.net} placeholder="0.00" onChange={(event) => change("net", event.target.value)} /></label><label className="field">Tax amount · CAD<input inputMode="decimal" required value={value.tax} onChange={(event) => change("tax", event.target.value)} /></label><div className="accounting-total"><span>Total including tax</span><strong>{total}</strong></div></>}
    </div>
    <div className="accounting-line-heading"><h3>{journal ? "Journal lines" : "Classification lines"}</h3><button type="button" className="text-button" onClick={() => change("lines", [...value.lines, { accountId: "", itemId: "", side: "debit", amount: "", description: "" }])}><Plus size={15} />Add line</button></div>
    {!journal && !value.lines.length && <p className="accounting-copy">The saved account or sales-item mapping will be used. Add lines to split the net amount across categories. Sales items must be Service or Non-inventory so {provider.label} cannot change stock.</p>}
    {value.lines.map((line, index) => <fieldset key={index} className="accounting-line"><legend>Line {index + 1}</legend><div className="accounting-form-grid"><ReferenceField label={journal || expense ? "Account" : "Sales item"} entity={journal || expense ? "Account" : "Item"} value={journal || expense ? line.accountId : line.itemId} onChange={(next) => lineChange(index, journal || expense ? "accountId" : "itemId", next)} catalog={catalog} onMore={onMore} />{journal && <label className="field">Side<select value={line.side} onChange={(event) => lineChange(index, "side", event.target.value)}><option value="debit">Debit</option><option value="credit">Credit</option></select></label>}<label className="field">{journal ? "Amount" : "Net amount"} · CAD<input inputMode="decimal" required value={line.amount} onChange={(event) => lineChange(index, "amount", event.target.value)} /></label><label className="field">Line description<input maxLength={1000} value={line.description} onChange={(event) => lineChange(index, "description", event.target.value)} /></label></div><button className="text-button" type="button" onClick={() => change("lines", value.lines.filter((_, i) => i !== index))}><Trash2 size={15} />Remove line {index + 1}</button></fieldset>)}
    <div className="accounting-review-checks"><label><input type="checkbox" checked={value.classificationReviewed} onChange={(event) => change("classificationReviewed", event.target.checked)} /><span>I reviewed the accounting classification, including stock purchases versus operating expenses.</span></label>{!journal && <label><input type="checkbox" checked={value.taxReviewed} onChange={(event) => change("taxReviewed", event.target.checked)} /><span>I reviewed the tax amount and tax code, including any zero-tax treatment.</span></label>}</div>
    {document?.sourceId && <p className="accounting-copy">This draft keeps a snapshot of its original ledger record. The source is checked again during preview and approval.</p>}
    <ErrorMessage error={error} /><div className="accounting-actions"><button className="button primary" disabled={busy}>{busy ? "Saving draft…" : "Save local draft"}</button><button type="button" className="button secondary" onClick={onCancel} disabled={busy}>Cancel</button></div></fieldset></form>
  </section>;
}

function DraftPreview({ document, owner, catalog, onEdit, onChanged, onClose, provider, postingEnabled, companyName }) {
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(0);
  const [confirming, setConfirming] = useState(false);
  const confirmRef = useRef(null);
  const postRef = useRef(null);
  const wasConfirming = useRef(false);
  const requestVersion = useRef(0);
  const approving = useRef(false);
  const titleRef = useRef(null);
  useEffect(() => { titleRef.current?.focus(); }, [document.id]);
  useEffect(() => { setConfirming(false); }, [document.id,document.revision]);
  useEffect(() => {
    if (confirming) confirmRef.current?.focus();
    else if (wasConfirming.current) postRef.current?.focus();
    wasConfirming.current = confirming;
  }, [confirming]);
  useEffect(() => { const version = ++requestVersion.current; approving.current = false; setBusy(false); setPreview(null); setError(""); accountingRequest(`documents/${encodeURIComponent(document.id)}/preview`).then((value) => { if (version === requestVersion.current) setPreview(value); }).catch((err) => { if (version === requestVersion.current) setError(err.message); }); return () => { requestVersion.current += 1; }; }, [document.id, document.revision, retry]);
  async function approve() {
    if (approving.current || !preview?.ready) return;
    approving.current = true;
    const version = requestVersion.current;
    setBusy(true); setError("");
    try { const result = await accountingRequest(`documents/${encodeURIComponent(document.id)}/approve`, { revision: preview.document.revision }); if (version === requestVersion.current) { setPreview({ ...result.preview, document: result.document }); onChanged(result.document); } } catch (err) { if (version === requestVersion.current) setError(err.message); } finally { if (version === requestVersion.current) { approving.current = false; setBusy(false); } }
  }
  const current = preview?.document || document;
  const issues = [...new Set([...(preview?.issues || []),...(current.issues || [])])];
  const warnings = preview?.warnings || current.warnings || [];
  async function post(action) {
    if (approving.current || !owner || action === "post" && (!confirming || !postingEnabled || current.status !== "ready")) return;
    approving.current = true;
    const version = requestVersion.current;
    setBusy(true); setError("");
    try {
      const result = await accountingRequest(`documents/${encodeURIComponent(current.id)}/${action}`,{revision:current.revision});
      if (version === requestVersion.current) { setConfirming(false); setPreview(prior=>({...prior,document:result.document})); onChanged(result.document); }
    } catch (err) {
      if (version === requestVersion.current) {
        setConfirming(false); setError(err.message);
        try { const latest=await accountingRequest(`documents/${encodeURIComponent(current.id)}/preview`); if(version===requestVersion.current) setPreview(latest); } catch {}
      }
    } finally { if(version===requestVersion.current) {approving.current=false;setBusy(false);} }
  }
  function refName(entity, value) {
    if (!value) return "Not supplied";
    const item = catalog[entity]?.items.find((entry) => String(entry.Id) === String(value));
    return item?.FullyQualifiedName || item?.DisplayName || item?.Name || `Reference ${value}`;
  }
  return <section className="panel accounting-preview" aria-labelledby="accounting-preview-title"><div className="panel-heading"><div><p className="eyebrow">POSTING PREVIEW</p><h2 ref={titleRef} tabIndex={-1} id="accounting-preview-title">{current.description || documentKinds[current.kind]}</h2><p>{documentKinds[current.kind]} · {current.date} · Revision {current.revision}</p></div><button className="icon-button" aria-label="Close posting preview" disabled={busy} onClick={onClose}><X size={19} /></button></div><StatusBadge status={current.status} />{provider.erpnext && <p className="accounting-copy">{erpPreviewNotice}</p>}<ErrorMessage error={error} onRetry={() => setRetry((prior) => prior + 1)} />{!preview && !error ? <p className="accounting-copy" role="status">Checking source, classification and references…</p> : preview && <><dl className="accounting-facts"><div><dt>{provider.label} record type</dt><dd>{preview.entity || "Needs classification"}</dd></div>{current.kind !== "journal" && <div><dt>Customer / supplier</dt><dd>{provider.erpnext ? preview.payload?.customer || preview.payload?.supplier || current.partyId || "Not supplied" : preview.payload?.CustomerRef ? refName("Customer", preview.payload.CustomerRef.value) : refName("Vendor", preview.payload?.VendorRef?.value || preview.payload?.EntityRef?.value)}</dd></div>}{(preview.payload?.AccountRef || preview.payload?.DepositToAccountRef) && <div><dt>Payment account</dt><dd>{refName("Account", preview.payload.AccountRef?.value || preview.payload.DepositToAccountRef?.value)}</dd></div>}<div><dt>Net amount</dt><dd>{money(current.netCents || 0)}</dd></div><div><dt>Tax</dt><dd>{money(current.taxCents || 0)}</dd></div><div><dt>{current.kind === "journal" ? "Balanced journal amount" : "Total"}</dt><dd>{money(current.amountCents || 0)}</dd></div></dl>{issues.length ? <div className="accounting-issues"><h3>Resolve before approval</h3><ul>{issues.map((issue, index) => <li key={index}>{typeof issue === "string" ? issue : issue.message || issue.code || "Review this record."}</li>)}</ul></div> : <p className="accounting-preview-ready"><Check size={18} />Validation passed. Review the details before approving the preview.</p>}{warnings.length > 0 && <div className="accounting-issues"><h3>Accounting review notes</h3><ul>{warnings.map((warning, index) => <li key={index}>{typeof warning === "string" ? warning : warning.message || warning.code}</li>)}</ul></div>}{preview.payload?.Line?.length > 0 && <div className="accounting-table-wrap" tabIndex={0} role="region" aria-label="Prepared accounting lines"><table className="accounting-table"><thead><tr><th>Description</th><th>Account / item</th><th>Tax code</th><th>Amount · CAD</th></tr></thead><tbody>{preview.payload.Line.map((line, index) => <tr key={index}><th scope="row">{line.Description || "Accounting line"}</th><td>{line.SalesItemLineDetail ? refName("Item", line.SalesItemLineDetail.ItemRef?.value) : refName("Account", line.AccountBasedExpenseLineDetail?.AccountRef?.value || line.JournalEntryLineDetail?.AccountRef?.value)}{line.JournalEntryLineDetail?.PostingType ? ` · ${line.JournalEntryLineDetail.PostingType}` : ""}</td><td>{current.kind === "journal" ? "Not applicable" : refName("TaxCode", line.AccountBasedExpenseLineDetail?.TaxCodeRef?.value || line.SalesItemLineDetail?.TaxCodeRef?.value)}</td><td>{line.Amount ?? "—"}</td></tr>)}</tbody></table></div>}{provider.erpnext && (preview.payload?.accounts || preview.payload?.items)?.length > 0 && <div className="accounting-table-wrap" tabIndex={0} role="region" aria-label="Prepared accounting lines"><table className="accounting-table"><thead><tr>{(preview.payload.accounts ? ["Account", "Party", "Debit · CAD", "Credit · CAD"] : ["Item", "Expense / income account", "Quantity", "Rate · CAD"]).map((label) => <th key={label}>{label}</th>)}</tr></thead><tbody>{(preview.payload.accounts || preview.payload.items).map((line, index) => <tr key={index}><th scope="row">{line.account || line.item_code || "—"}</th><td>{line.party || line.expense_account || line.income_account || "—"}</td><td>{line.debit_in_account_currency ?? line.qty ?? "—"}</td><td>{line.credit_in_account_currency ?? line.rate ?? "—"}</td></tr>)}</tbody></table></div>}{current.sourceId && <p className="accounting-copy">Original ledger record: {current.sourceId}. Approval never marks that record as posted to {provider.label}.</p>}<div className="accounting-actions">{!["posted", "attention"].includes(current.status) && <button className="button secondary" disabled={busy} onClick={() => onEdit(current)}>Edit local draft</button>}{owner && current.status !== "ready" && <button className="button primary" disabled={!preview.ready || busy || ["posted", "attention"].includes(current.status)} onClick={approve}>{busy ? "Approving…" : "Approve preview"}</button>}{owner && current.postingUncertain ? <button className="button secondary" disabled={busy} onClick={() => post("reconcile")}>{busy ? "Checking posting…" : "Check ERPNext posting"}</button> : current.status !== "posted" && <button ref={postRef} className="button primary" disabled={!owner || !postingEnabled || current.status !== "ready" || !preview.ready || busy || confirming} onClick={() => setConfirming(true)}>{postingEnabled ? `Post to ${provider.label}` : `Post to ${provider.label} · locked`}</button>}</div>{confirming && <div className="accounting-confirm" role="group" aria-label="Confirm ERPNext posting" onKeyDown={event => {if(event.key === "Escape" && !busy) setConfirming(false);}}><p>Post {money(current.amountCents || 0)} to {companyName || "the connected ERPNext company"}? This creates an official accounting entry. It does not transfer bank funds or change physical stock.</p><div className="accounting-actions"><button ref={confirmRef} className="button primary" disabled={busy} onClick={() => post("post")}>{busy ? "Posting…" : "Confirm post to ERPNext"}</button><button className="button secondary" disabled={busy} onClick={() => setConfirming(false)}>Keep reviewing</button></div></div>}{current.status === "posted" && <p className="accounting-notice" role="status">Posted to {provider.label} · {current.externalId}</p>}<p className="accounting-copy">Approval freezes a reviewed preview in OpenTin. {postingEnabled ? "An owner must separately confirm posting to create the official entry." : "Financial posting is disabled for this workspace."} {owner ? "" : "An owner must approve the preview."}</p></>}</section>;
}

function SourceRecords({ workspace, onPrepared, onLeave, editorIntent, disabled = false }) {
  const [dates, setDates] = useState(defaultDates);
  const [filter, setFilter] = useState(defaultDates);
  const [page, setPage] = useState(1);
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => { let active = true; setResult(null); setError(""); accountingRequest(`sources?${query({ workspace, ...filter, page })}`).then((value) => { if (active) setResult(value); }).catch((err) => { if (active) setError(err.message); }); return () => { active = false; }; }, [workspace, filter, page, retry]);
  const mounted = useRef(false);
  const preparing = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  async function prepare(sourceId) { if (preparing.current || !onLeave()) return; const intent = editorIntent.current; preparing.current = true; setBusy(sourceId); setError(""); try { const value = await accountingRequest("sources/prepare", { workspace, sourceId }); if (mounted.current && intent === editorIntent.current) onPrepared(value.document); } catch (err) { if (mounted.current) setError(err.message); } finally { preparing.current = false; if (mounted.current) setBusy(""); } }
  return <section className="panel"><div className="panel-heading"><div><p className="eyebrow">FROM MINUTE BOOK</p><h2>Prepare an existing ledger record</h2><p>{workspace === "demo" ? "Sample ledger sources stay in the sample review workspace." : "Completed store ledger records. No automatic posting or tax estimates."}</p></div></div><form className="accounting-filters" data-filter-form onSubmit={(event) => { event.preventDefault(); setPage(1); setFilter({ ...dates }); }}><DateFields value={dates} onChange={setDates} /><button className="button secondary">Find records</button></form><ErrorMessage error={error} onRetry={() => setRetry((value) => value + 1)} />{!result && !error ? <p role="status" className="accounting-copy">Finding completed ledger records…</p> : result?.items?.length ? <><div className="accounting-source-list">{result.items.map((source) => <article key={source.sourceId}><div><strong>{source.description}</strong><p>{source.date} · {source.type} · {source.method || "Method not recorded"}</p>{(source.warnings || source.issues || []).length > 0 && <ul>{(source.warnings || source.issues).map((warning, index) => <li key={index}>{typeof warning === "string" ? warning : warning.message}</li>)}</ul>}</div><div><strong>{money(source.amountCents)}</strong><button className="button secondary" disabled={!!busy || disabled} onClick={() => prepare(source.sourceId)}>{busy === source.sourceId ? "Preparing…" : "Prepare draft"}<ArrowRight size={15} /></button></div></article>)}</div><Pager page={page} hasMore={result.hasMore ?? page * (result.pageSize || 25) < result.total} onPage={setPage} busy={!!busy || disabled} label="Source records" /></> : !error && <EmptyState title="No completed records in this period">Choose another period or prepare a new local draft.</EmptyState>}</section>;
}

function ReviewDrafts({ state, workspace, owner, refs, onRefresh, onDirtyChange, onLeave, provider }) {
  const [status, setStatus] = useState("");
  const [page, setPage] = useState(1);
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState(null);
  const [editing, setEditing] = useState(false);
  const [editorVersion, setEditorVersion] = useState(0);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  useEffect(() => { let active = true; setResult(null); setError(""); accountingRequest(`documents?${query({ workspace, page, status })}`).then((value) => { if (active) setResult(value); }).catch((err) => { if (active) setError(err.message); }); return () => { active = false; }; }, [workspace, page, status, revision]);
  const documentButtons = useRef({});
  const newDraftButton = useRef(null);
  const editorIntent = useRef(0);
  function changed(document) { editorIntent.current += 1; setSelected(document); setRevision((value) => value + 1); onRefresh(); }
  function saved(document) { changed(document); setEditing(false); setNotice(`Draft saved in OpenTin. No ${provider.label} transaction was created.`); }
  function prepare(document) { setSelected(document); setEditing(true); setNotice("Source snapshot saved. Review classification and tax before approval."); changed(document); }
  return <div className="accounting-stack"><section className="panel"><div className="panel-heading"><div><p className="eyebrow">{workspace === "demo" ? "SAMPLE REVIEW WORKSPACE" : "STORE REVIEW WORKSPACE"}</p><h2>Review before the official books.</h2><p>{state.financialWritesEnabled ? "Prepare, approve and confirm each official entry." : "Prepare, validate and approve local drafts. Financial posting stays disabled."}</p></div><button className="button primary" ref={newDraftButton} disabled={saving} onClick={() => { if (onLeave()) { editorIntent.current += 1; setSelected(null); setEditorVersion((value) => value + 1); setEditing(true); setNotice(""); } }}><Plus size={17} />New draft</button></div><div className="accounting-filter-row"><label className="field">Draft status<select value={status} onChange={(event) => { setStatus(event.target.value); setPage(1); }}><option value="">All statuses</option><option value="draft">Draft</option><option value="ready">Approved preview</option><option value="attention">Needs attention</option><option value="posted">Previously posted</option></select></label><span className="accounting-copy">These are review records, not an accounting balance.</span></div><ErrorMessage error={error} onRetry={() => setRevision((value) => value + 1)} />{notice && <p className="accounting-notice" role="status"><Check size={16} />{notice}</p>}{!result && !error ? <p className="accounting-copy" role="status">Loading local drafts…</p> : result?.items?.length ? <><div className="accounting-document-list">{result.items.map((document) => <button key={document.id} ref={(node) => { documentButtons.current[document.id] = node; }} className="accounting-document" disabled={saving} onClick={() => { if (onLeave()) { editorIntent.current += 1; setSelected(document); setEditing(false); } }}><span><strong>{document.description || documentKinds[document.kind]}</strong><small>{documentKinds[document.kind]} · {document.date}{document.sourceId ? " · From ledger" : ""}</small></span><StatusBadge status={document.status} /><b>{money(document.amountCents || 0)}</b><ChevronRight size={17} aria-hidden="true" /></button>)}</div><Pager page={page} hasMore={page * result.pageSize < result.total} onPage={setPage} label="Drafts" /></> : !error && <EmptyState icon={ClipboardList} title="A clean review queue">Create a draft or prepare a completed ledger record below. Nothing will post automatically.</EmptyState>}</section>
    <ErrorMessage error={refs.error} onRetry={refs.reload} />{refs.loading && <p className="accounting-copy" role="status">Loading {provider.label} classification choices…</p>}
    {editing ? <DraftEditor provider={provider} key={selected?.id || `new-${editorVersion}`} document={selected} workspace={workspace} catalog={refs.catalog} onMore={refs.more} onSaved={saved} onCancel={() => { if (onLeave()) { editorIntent.current += 1; setEditing(false); if (!selected) newDraftButton.current?.focus(); } }} onDirtyChange={(dirty) => { if (dirty) editorIntent.current += 1; onDirtyChange(dirty); }} onSavingChange={setSaving} /> : selected && <DraftPreview provider={provider} document={selected} owner={owner} postingEnabled={state.financialWritesEnabled} companyName={state.connection.companyName} catalog={refs.catalog} onChanged={changed} onEdit={(document) => { editorIntent.current += 1; setSelected(document); setEditing(true); }} onClose={() => { editorIntent.current += 1; documentButtons.current[selected.id]?.focus(); setSelected(null); }} />}
    <SourceRecords editorIntent={editorIntent} workspace={workspace} onPrepared={prepare} disabled={saving} onLeave={onLeave} />
  </div>;
}

function ProviderRecords({ connection, provider }) {
  const [entity, setEntity] = useState("Purchase");
  const [dates, setDates] = useState(defaultDates);
  const [filter, setFilter] = useState(null);
  const [page, setPage] = useState(1);
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const connected = connection.connected && !connection.needsReconnect;
  useEffect(() => { let active = true; setResult(null); setError(""); if (!connected || !filter) return; accountingRequest(`records?${query({ ...filter, start: 1 + (page - 1) * 100 })}`).then((value) => { if (active) setResult(value); }).catch((err) => { if (active) setError(err.message); }); return () => { active = false; }; }, [connected, connection.realmId, filter, page, retry]);
  return <section className="panel"><div className="panel-heading"><div><p className="eyebrow">OFFICIAL PROVIDER RECORDS · READ ONLY</p><h2>Your {provider.label} company records</h2><p>Shared company data, independent of the selected OpenTin sample or store workspace.</p></div><ProviderLink provider={provider}>Open {provider.label}<ExternalLink size={15} /></ProviderLink></div>{provider.erpnext && <p className="accounting-copy">These record categories cover submitted purchase and sales invoices with the indicated native flags. They do not cover every cash expense or sale. {erpPreviewNotice}</p>}<form className="accounting-filters" data-filter-form onSubmit={(event) => { event.preventDefault(); setPage(1); setFilter({ entity, ...dates }); }}><label className="field">Record type<select value={entity} onChange={(event) => setEntity(event.target.value)}>{Object.entries(provider.erpnext ? erpRecordNames : recordNames).map(([key, name]) => <option key={key} value={key}>{name}</option>)}</select></label><DateFields value={dates} onChange={setDates} /><button className="button primary" disabled={!connected}>Load records</button></form><ErrorMessage error={error} onRetry={() => setRetry((value) => value + 1)} />{!connected ? <EmptyState icon={Link2} title={`${provider.erpnext ? "Verify" : "Connect"} the client’s ${provider.label} company`}>An owner must {provider.erpnext ? "verify" : "authorize"} the connection before official records can be read.</EmptyState> : !filter ? <EmptyState title="Choose the records to review">Select a record type and date range. The results are read only.</EmptyState> : !result && !error ? <p className="accounting-copy" role="status">Reading {provider.label} records…</p> : result?.items?.length ? <><div className="accounting-table-wrap" tabIndex={0} role="region" aria-label={`${provider.label} records table`}><table className="accounting-table"><thead><tr><th>Record</th><th>Date</th><th>Customer / supplier</th><th>Amount</th><th>Balance</th></tr></thead><tbody>{result.items.map((item) => <tr key={item.Id}><th scope="row">{item.DocNumber || `#${item.Id}`}<small>{(provider.erpnext ? erpRecordNames : recordNames)[filter.entity]}</small></th><td>{item.TxnDate || "—"}</td><td>{item.EntityRef?.name || item.VendorRef?.name || item.CustomerRef?.name || "—"}</td><td>{item.TotalAmt == null ? "—" : `${item.CurrencyRef?.value || "CAD"} ${item.TotalAmt}`}</td><td>{item.Balance == null ? "—" : item.Balance}</td></tr>)}</tbody></table></div><Pager page={page} hasMore={result.hasMore} onPage={setPage} label={`${provider.label} records`} /></> : !error && <EmptyState title={`No ${provider.label} records found`}>Try a different period or record type. No transactions were changed.</EmptyState>}</section>;
}

function FinancialReports({ connection, provider }) {
  const [name, setName] = useState("ProfitAndLoss");
  const [basis, setBasis] = useState("Accrual");
  const aging = ["APAgingSummary", "ARAgingSummary"].includes(name);
  const [dates, setDates] = useState(defaultDates);
  const [report, setReport] = useState(null);
  const [loadedFilter, setLoadedFilter] = useState(null);
  const requestVersion = useRef(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const connected = connection.connected && !connection.needsReconnect;
  useEffect(() => { requestVersion.current += 1; setReport(null); setBusy(false); return () => { requestVersion.current += 1; }; }, [connection.realmId, connected]);
  async function load(event) { event.preventDefault(); const version = ++requestVersion.current; const filter = { ...dates, basis, name, aging }; setBusy(true); setReport(null); setError(""); try { const result = await accountingRequest(`reports/${name}?${query({ ...(aging ? { from: dates.to, to: dates.to } : dates), ...(!aging ? { basis } : {}) })}`); if (version === requestVersion.current) { setReport(result); setLoadedFilter(filter); } } catch (err) { if (version === requestVersion.current) setError(err.message); } finally { if (version === requestVersion.current) setBusy(false); } }
  const view = reportRows(report);
  const { rows, columns } = view;
  return <section className="panel"><div className="panel-heading"><div><p className="eyebrow">FROM {provider.fullLabel.toUpperCase()}</p><h2>Financial reports, in your workspace.</h2><p>Reports reflect the connected company’s books. Drafts in OpenTin are excluded.</p></div></div><form className="accounting-filters" data-filter-form onSubmit={load}><label className="field">Report<select value={name} onChange={(event) => setName(event.target.value)}>{Object.entries(reportNames).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label><DateFields value={dates} onChange={setDates} asOf={aging} /><label className="field">Accounting basis<select value={aging ? "" : basis} disabled={aging || provider.reportBases.length === 1} onChange={(event) => setBasis(event.target.value)}>{aging ? <option value="">Not applicable to aging</option> : <><option value="Accrual">Accrual</option>{provider.reportBases.includes("Cash") && <option value="Cash">Cash</option>}</>}</select></label><button className="button primary" disabled={!connected || busy}>{busy ? "Loading report…" : "Run report"}</button></form><p className="accounting-copy">Choose up to 186 days per request. {provider.erpnext && "ERPNext reports use accrual accounting. "}Aging reports use the report date; Cash/Accrual basis does not apply. Historical inventory costs and unresolved entries can affect profit; confirm completeness with the accountant.</p><ErrorMessage error={error} />{!connected ? <EmptyState icon={FileBarChart2} title="Real figures start with a company connection">No sample balances or estimated profit are shown here.</EmptyState> : busy ? <p className="accounting-copy" role="status">Preparing the company report…</p> : report ? ["pending", "unavailable"].includes(view.status) ? <div className="accounting-issues" role="alert"><h3>{view.status === "pending" ? "Report is pending" : "Report unavailable"}</h3><p>{report.message || "The provider has not returned a complete financial report. Run it again later or open the provider’s workspace."}</p><ProviderLink provider={provider}>Open report in {provider.label}<ExternalLink size={15} /></ProviderLink></div> : view.error ? <><ErrorMessage error={view.error} /><ProviderLink provider={provider}>Open report in {provider.label}<ExternalLink size={15} /></ProviderLink></> : <>{view.truncated && <div className="accounting-issues" role="alert"><h3>Partial report · do not treat this view as complete</h3><p>{report.message || (report.partial === true || report.status === "partial" ? "The provider returned an incomplete report." : "This view reached its row or nesting limit.")} Totals and sections may be missing. Narrow the reporting period or open the full report in {provider.label}.</p><ProviderLink provider={provider}>Open full report in {provider.label}<ExternalLink size={15} /></ProviderLink></div>}<div className="accounting-report-heading"><div><h3>{reportNames[report.Header?.ReportName] || reportNames[loadedFilter?.name] || report.Header?.ReportName || `${provider.label} report`}</h3><p>{loadedFilter?.aging ? `As of ${report.Header?.EndPeriod || loadedFilter.to} · Basis not applicable` : `${report.Header?.StartPeriod || loadedFilter?.from} — ${report.Header?.EndPeriod || loadedFilter?.to} · ${report.Header?.ReportBasis || loadedFilter?.basis}`} · {report.Header?.Currency || `Currency as returned by ${provider.label}`}</p></div>{report.Header?.Time && <small>Provider generated: {report.Header.Time}</small>}</div>{rows.length ? <div className="accounting-table-wrap" tabIndex={0} role="region" aria-label="Financial report table"><table className="accounting-table accounting-report"><thead><tr>{(columns.length ? columns : [{ ColTitle: "Account" }, { ColTitle: "Amount" }]).map((column, index) => <th key={index}>{column.ColTitle || (index === 0 ? "Account" : "Amount")}</th>)}</tr></thead><tbody>{rows.map((row, index) => <tr key={index} className={`report-${row.kind} report-depth-${Math.min(row.depth, 3)}`}>{Array.from({ length: Math.max(columns.length, row.cells.length) }, (_, i) => i === 0 ? <th key={i} scope="row">{row.cells[i] || ""}</th> : <td key={i}>{row.cells[i] || ""}</td>)}</tr>)}</tbody></table></div> : <EmptyState title="No report rows for this period">{provider.label} returned no financial rows. Try another period.</EmptyState>}</> : <EmptyState icon={FileBarChart2} title="Choose a report and period">Run a read-only report from the connected {provider.label} company.</EmptyState>}</section>;
}

function ConnectionSettings({ state, owner, refs, onRefresh, onDirtyChange, onLeave, provider, refreshing }) {
  const [mapping, setMapping] = useState(state.mappings || {});
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [disconnecting, setDisconnecting] = useState(false);
  const mounted = useRef(false);
  const submitting = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { setMapping(state.mappings || {}); }, [state.mappings]);
  const connection = state.connection;
  const fields = provider.erpnext ? [...mappingFields.slice(0, 3), ["purchaseItemId", "Purchase item", "Item"], ...mappingFields.slice(3)] : mappingFields;
  const connected = connection.connected && !connection.needsReconnect;
  const locked = !!busy || refreshing;
  async function connect() {
    if (submitting.current || refreshing || !owner || !onLeave()) return;
    submitting.current = true; setBusy("connect"); setError(""); setNotice("");
    try {
      const result = await accountingRequest("connection/start", {});
      if (!mounted.current) return;
      if (provider.erpnext) {
        if (result.connected !== true) throw new Error("ERPNext verification did not complete. Ask the administrator to check the server configuration.");
        setNotice("ERPNext connection verified. Financial posting remains disabled."); await onRefresh();
      } else {
        const url = safeQuickBooksConnectUrl(result.url);
        if (!url) throw new Error("The authorization address was not valid. Contact the workspace owner.");
        window.location.assign(url);
      }
    } catch (err) { if (mounted.current) setError(err.message); } finally { submitting.current = false; if (mounted.current) setBusy(""); }
  }
  async function disconnect() {
    if (submitting.current || refreshing || !owner) return;
    submitting.current = true; setBusy("disconnect"); setError(""); setNotice("");
    try { await accountingRequest("connection/disconnect", {}); if (!mounted.current) return; setDisconnecting(false); setNotice(`${provider.label} authorization removed. Local drafts and mappings remain for review.`); await onRefresh(); } catch (err) { if (mounted.current) setError(err.message); } finally { submitting.current = false; if (mounted.current) setBusy(""); }
  }
  async function save(event) {
    event.preventDefault();
    if (submitting.current || refreshing || !owner) return;
    submitting.current = true; setBusy("mapping"); setError(""); setNotice("");
    try { const body = { revision: mapping.revision || 0 }; for (const [key] of fields) body[key] = mapping[key] || ""; const result = await accountingRequest("mappings", body); if (!mounted.current) return; setMapping(result); onDirtyChange(false); setNotice("Mappings saved. Existing approvals must be reviewed against the current mapping revision."); await onRefresh(); } catch (err) { if (mounted.current) setError(err.message); } finally { submitting.current = false; if (mounted.current) setBusy(""); }
  }
  return <div className="accounting-stack"><section className="panel"><div className="panel-heading"><div><p className="eyebrow">CLIENT-OWNED ACCOUNTING COMPANY</p><h2>{provider.fullLabel}</h2><p>One company connection. Your OpenTin staff keep their existing sign-in.</p></div><span className={`accounting-badge ${connected ? "is-ready" : ""}`}>{connected ? "Connected" : connection.needsReconnect ? "Reconnect needed" : "Not connected"}</span></div><dl className="accounting-facts"><div><dt>Company</dt><dd>{connection.companyName || "Not authorized"}</dd></div><div><dt>Environment</dt><dd>{connection.environment === "production" ? "Production" : "Sandbox"}</dd></div><div><dt>Connection configuration</dt><dd>{connection.configured ? "Configured securely on server" : "Client connection details needed"}</dd></div><div><dt>Financial posting</dt><dd>Disabled for this release</dd></div></dl>{connection.reason && <p className="accounting-copy">{connection.reason}</p>}{!connection.configured && <div className="accounting-setup"><ShieldCheck size={22} /><div><h3>Ready for the client’s connection details.</h3><p>{provider.erpnext ? "The administrator must configure the ERPNext site, company and API token securely on the server. Then the owner verifies the connection here. Sandbox means the explicitly configured isolated ERPNext site." : "The administrator must configure the Intuit app credentials and exact callback address on the server. Then the owner authorizes their company using “Connect QuickBooks”."} Never paste a password or secret into a draft.</p></div></div>}<ErrorMessage error={error} />{refreshing && <p className="accounting-copy" role="status">Refreshing company connection and mappings…</p>}{notice && <p className="accounting-notice" role="status"><Check size={16} />{notice}</p>}<div className="accounting-actions">{owner ? <><button className="button primary" disabled={locked || !connection.configured || !connection.connectionsEnabled} onClick={connect}><Link2 size={17} />{busy === "connect" ? provider.erpnext ? "Verifying connection…" : "Opening authorization…" : provider.erpnext ? connection.needsReconnect || connected ? "Verify again" : "Verify ERPNext connection" : connection.needsReconnect || connected ? "Reauthorize QuickBooks" : "Connect QuickBooks"}</button>{connection.connected && <button className="button secondary" disabled={locked} onClick={() => { if (onLeave()) setDisconnecting(true); }}>Disconnect</button>}</> : <p className="accounting-copy">Only an owner can {provider.erpnext ? "verify" : "authorize"} or disconnect the company.</p>}<ProviderLink provider={provider}>Open {provider.label}<ExternalLink size={15} /></ProviderLink></div>{connection.configured && !connection.connectionsEnabled && <p className="accounting-copy">Company authorization is disabled on this server. Ask the administrator to enable the connection after setup.</p>}{disconnecting && <div className="accounting-confirm" role="group" aria-label={`Confirm ${provider.label} disconnection`}><p>Remove the company authorization? This stops reading provider data and requires an owner to reconnect. It does not delete {provider.label} records.</p><div className="accounting-actions"><button className="button secondary" disabled={locked} onClick={disconnect}>{busy === "disconnect" ? "Disconnecting…" : "Confirm disconnect"}</button><button className="text-button" disabled={locked} onClick={() => setDisconnecting(false)}>Keep connected</button></div></div>}</section>
    <section className="panel"><div className="panel-heading"><div><p className="eyebrow">ACCOUNTING TREATMENT</p><h2>Default accounts & references</h2><p>Mappings provide defaults for previews. Each draft still requires review.</p></div><span className="accounting-badge">Revision {mapping.revision || 0}</span></div><ErrorMessage error={refs.error} onRetry={refs.reload} /><form onSubmit={save}><div className="accounting-form-grid">{fields.map(([key, label, entity]) => <ReferenceField key={key} label={label} entity={entity} value={mapping[key]} onChange={(next) => { setMapping((prior) => ({ ...prior, [key]: next })); onDirtyChange(true); }} catalog={refs.catalog} onMore={refs.more} disabled={!owner || !connected || locked} />)}</div><p className="accounting-copy">{provider.erpnext ? "Purchase and sales" : "Sales"} items are limited to Service or Non-inventory. OpenTin Inventory stays responsible for physical stock. Historical cost and tax treatment require accountant approval.</p>{owner && <button className="button primary" disabled={!connected || locked}>{busy === "mapping" ? "Saving mappings…" : "Save mappings"}</button>}</form></section>
    <section className="panel accounting-scope"><LockKeyhole size={22} /><div><h2>Specialist work stays with the accountant.</h2><p>Bank matching and reconciliation, tax filing, payroll, payment execution and official period closing in the connected company’s books remain in {provider.label}. Use the 2025 GST/HST tab for historical preparation and reconciliation working papers. Bank transfers are never executed here. {state.financialWritesEnabled ? "An owner can post approved financial drafts from Review drafts." : "Financial posting is disabled."}</p></div><ProviderLink provider={provider}>Go to {provider.label}<ArrowUpRight size={16} /></ProviderLink></section>
  </div>;
}

export default function Accounting({ session, workspace, onDirtyChange = () => {}, onLeave = () => true }) {
  const allowed = ["owner", "bookkeeper"].includes(session?.user?.role);
  const owner = session?.user?.role === "owner";
  const [state, setState] = useState(null);
  const [tab, setTab] = useState("overview");
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const refs = useCatalog(state?.connection);
  const tabRefs = useRef({});
  useEffect(() => { let active = true; if (!allowed) return; setBusy(true); setError(""); accountingRequest(`state?${query({ workspace })}`).then((result) => { if (active) setState(result); }).catch((err) => { if (active) setError(err.message); }).finally(() => { if (active) setBusy(false); }); return () => { active = false; }; }, [allowed, workspace, revision]);
  function changeTab(next) { if (next === tab || onLeave()) setTab(next); }
  function tabKey(event, index) { const keys = { ArrowRight: (index + 1) % tabs.length, ArrowLeft: (index + tabs.length - 1) % tabs.length, Home: 0, End: tabs.length - 1 }; if (!(event.key in keys)) return; event.preventDefault(); const next = tabs[keys[event.key]][0]; if (onLeave()) { setTab(next); tabRefs.current[next]?.focus(); } }
  const refresh = () => { setBusy(true); setRevision((value) => value + 1); };
  const erpnext = state?.provider === "erpnext";
  const label = state?.providerLabel || (!state ? "accounting provider" : erpnext ? "ERPNext" : "QuickBooks");
  const provider = { erpnext, label, fullLabel: !state || erpnext ? label : "QuickBooks Online", externalUrl: safeAccountingExternalUrl(state?.externalUrl ?? (erpnext ? "" : "https://qbo.intuit.com/"), state?.connection?.environment), reportBases: state?.capabilities?.reportBases || state?.connection?.capabilities?.reportBases || (erpnext ? ["Accrual"] : ["Accrual", "Cash"]) };
  const callbackResult = new URLSearchParams(location.hash.split("?")[1] || "").get("connection");
  if (!allowed) return <section className="panel permission-state"><LockKeyhole size={26} /><h2>Accounting access is restricted.</h2><p>An owner or bookkeeper account is required to review accounting records.</p></section>;
  return <div className="accounting-workspace"><div className="accounting-lock-banner"><LockKeyhole size={19} /><div><strong>{state?.financialWritesEnabled ? "Owner approval and posting confirmation required." : "Review only. Financial posting is disabled."}</strong><span>{state?.financialWritesEnabled ? "Only reviewed store drafts can create official financial entries. Bank transfers and stock changes are not executed." : `Prepare drafts and read authorized ${provider.label} data. Financial posting is disabled for this workspace.`}</span></div><span className="accounting-badge">{state?.financialWritesEnabled ? "Manual posting" : "Posting locked"}</span></div>{callbackResult === "connected" && state?.connection?.connected && <p className="accounting-notice" role="status"><Check size={17} />Company authorization completed. {state?.financialWritesEnabled ? "Owner-confirmed posting is available." : "Financial posting remains disabled."}</p>}{callbackResult === "failed" && <ErrorMessage error={`${provider.label} authorization did not complete. An owner can retry from Connection & mappings.`} />}<div className="accounting-navigation"><div role="tablist" aria-label="Accounting sections">{tabs.map(([id, label, Icon], index) => <button key={id} ref={(node) => { tabRefs.current[id] = node; }} role="tab" id={`accounting-tab-${id}`} aria-controls={`accounting-panel-${id}`} aria-selected={tab === id} tabIndex={tab === id ? 0 : -1} onClick={() => changeTab(id)} onKeyDown={(event) => tabKey(event, index)}><Icon size={17} aria-hidden="true" />{id === "records" ? `${provider.label} records` : label}</button>)}</div><button className="icon-button" aria-label="Refresh accounting" disabled={busy} onClick={() => { if (tab === "gst" || onLeave()) refresh(); }}><RefreshCw size={17} className={busy ? "spinning" : ""} /></button></div><ErrorMessage error={error} onRetry={refresh} />{tab === "gst" ? <section role="tabpanel" id="accounting-panel-gst" aria-labelledby="accounting-tab-gst" className="accounting-tab-panel"><Suspense fallback={<p role="status">Opening historical GST workspace…</p>}><Gst session={session} onDirtyChange={onDirtyChange} onLeave={onLeave} /></Suspense></section> : !state ? !error && <div className="loading-state" aria-busy="true"><div /><div /><p>Opening your accounting workspace…</p></div> : <section role="tabpanel" id={`accounting-panel-${tab}`} aria-labelledby={`accounting-tab-${tab}`} tabIndex={0} className="accounting-tab-panel">{tab === "overview" && <AccountingOverview provider={provider} state={state} onTab={changeTab} />}{tab === "drafts" && <ReviewDrafts provider={provider} key={workspace} state={state} workspace={workspace} owner={owner} refs={refs} onRefresh={refresh} onDirtyChange={onDirtyChange} onLeave={onLeave} />}{tab === "records" && <ProviderRecords provider={provider} connection={state.connection} />}{tab === "reports" && <FinancialReports provider={provider} connection={state.connection} />}{tab === "connection" && <ConnectionSettings refreshing={busy} provider={provider} state={state} owner={owner} refs={refs} onRefresh={refresh} onDirtyChange={onDirtyChange} onLeave={onLeave} />}</section>}</div>;
}
