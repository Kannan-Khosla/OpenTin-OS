import { BookOpen, BookOpenCheck, Boxes, ChartNoAxesCombined, ContactRound, ChevronRight, RefreshCw } from "lucide-react";
import "./OSChrome.css";

const labels = { books: "Minute Book", inventory: "Inventory", accounting: "Accounting", analytics: "Analytics", crm: "CRM" };
const icons = { books: BookOpen, inventory: Boxes, accounting: BookOpenCheck, analytics: ChartNoAxesCombined, crm: ContactRound };

export function OSBrand({ current = "books" }) {
  return <div className="os-brand"><img src="/opentin-logo.png" alt="" width="36" height="36" /><div><strong>OpenTin OS</strong><span>{labels[current]}</span></div></div>;
}

export function OSModules({ current, modules, onLeave }) {
  return <nav className="os-modules" aria-label="OpenTin OS workspaces">{modules.map(({ id, label = labels[id], href, disabledReason }) => {
    const Icon = icons[id] || Boxes;
    const content = <><Icon size={16} aria-hidden="true" /><span>{label}</span></>;
    if (id === current) return <span key={id} className="os-module is-current" aria-current="page">{content}</span>;
    if (href) return <a key={id} className="os-module" href={href} onClick={(event) => { if (onLeave && onLeave() === false) event.preventDefault(); }}>{content}<ChevronRight size={13} aria-hidden="true" /></a>;
    return <span key={id} className="os-module is-unavailable">{content}{disabledReason && <small>{disabledReason}</small>}</span>;
  })}</nav>;
}

export function OSLoading({ current = "books", error = "", onRetry, retryHref, message }) {
  return <main className="opentin-os os-loading" aria-busy={!error}>
    <aside className="os-loading-sidebar"><OSBrand current={current} /><div className="os-loading-lines" aria-hidden="true"><i /><i /><i /><i /></div></aside>
    <section className="os-loading-workspace"><header><span>OpenTin OS</span><ChevronRight size={14} /><strong>{labels[current]}</strong></header>
      <div className="os-loading-content"><div className="os-loading-symbol"><Boxes size={25} aria-hidden="true" /></div>
        {error ? <><div role="alert"><h1>Unable to open your workspace</h1><p>{error}</p></div>{onRetry && <button className="os-reconnect" onClick={onRetry}><RefreshCw size={16} aria-hidden="true" />Reconnect</button>}{retryHref && <a className="os-reconnect" href={retryHref}>Continue to sign in</a>}</> : <div role="status" aria-live="polite"><h1>{message || `Opening ${labels[current]}…`}</h1><p>Checking your secure OpenTin OS session.</p><div className="os-loading-progress" aria-hidden="true" /></div>}
      </div>
    </section>
  </main>;
}
