import { useEffect, useState } from "react";
import {
  Check,
  Download,
  ExternalLink,
  KeyRound,
  RefreshCw,
  ShieldCheck,
  Smartphone,
} from "lucide-react";
import { api } from "./ledger.js";

export default function WooConnection({ onRefresh, onWorkspace, notify }) {
  const [connection, setConnection] = useState(null);
  const [storeUrl, setStoreUrl] = useState("https://opentin.ca");
  const [consumerKey, setConsumerKey] = useState("");
  const [consumerSecret, setConsumerSecret] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    api("/woocommerce/settings")
      .then((value) => {
        if (current) {
          setConnection(value);
          if (value.storeUrl) setStoreUrl(value.storeUrl);
        }
      })
      .catch((err) => {
        if (current) setError(err.message);
      });
    return () => {
      current = false;
    };
  }, []);
  async function run(action) {
    if (connection?.integrationsEnabled === false) return;
    setBusy(action);
    setError("");
    try {
      if (action === "save") {
        const result = await api("/woocommerce/settings", {
          storeUrl,
          consumerKey,
          consumerSecret,
        });
        setConnection(result);
        setConsumerKey("");
        setConsumerSecret("");
        await onRefresh();
        notify(
          "WooCommerce credentials saved on this computer. Test the connection next.",
        );
      } else {
        await api(`/woocommerce/${action}`, {});
        setConnection(await api("/woocommerce/settings"));
        await onRefresh();
        notify(
          action === "test"
            ? "WooCommerce connection checked."
            : "Store products and order statuses refreshed.",
        );
      }
    } catch (err) {
      setError(err.message);
      const current = await api("/woocommerce/settings").catch(() => null);
      if (current) setConnection(current);
    } finally {
      setBusy("");
    }
  }
  const isolated = connection?.integrationsEnabled === false;
  const connected = !isolated && connection?.connected;
  return (
    <div className="woo-setup-grid">
      <section className="panel woo-settings">
        <div className="panel-heading">
          <div>
            <p className="eyebrow">YOUR STORE CONNECTION</p>
            <h2>WooCommerce + WooPayments</h2>
            <p>Bring your products, stock and payments into one book.</p>
          </div>
          <span className={`status-badge ${connected ? "success" : "warning"}`}>
            <span />
            {isolated ? "Disabled for development" : connected
              ? "Connected"
              : connection?.configured
                ? "Ready to test"
                : "Keys needed"}
          </span>
        </div>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            run("save");
          }}
        >
          <label className="field">
            Store address
            <input
              type="url"
              value={storeUrl}
              onChange={(event) => setStoreUrl(event.target.value)}
              required
              placeholder="https://opentin.ca"
              disabled={!!busy || isolated}
            />
          </label>
          <div className="form-row">
            <label className="field">
              Consumer key
              <input
                type="password"
                autoComplete="off"
                spellCheck="false"
                value={consumerKey}
                onChange={(event) => setConsumerKey(event.target.value.trim())}
                placeholder={
                  connection?.consumerKeyConfigured
                    ? "Saved · enter a replacement"
                    : "ck_…"
                }
                required={!connection?.configured}
                disabled={!!busy || isolated}
              />
            </label>
            <label className="field">
              Consumer secret
              <input
                type="password"
                autoComplete="off"
                spellCheck="false"
                value={consumerSecret}
                onChange={(event) =>
                  setConsumerSecret(event.target.value.trim())
                }
                placeholder={
                  connection?.consumerSecretConfigured
                    ? "Saved · enter a replacement"
                    : "cs_…"
                }
                required={!connection?.configured}
                disabled={!!busy || isolated}
              />
            </label>
          </div>
          <p className="form-hint">
            <ShieldCheck size={15} /> {isolated ? "Live connections are disabled. Keep using the deployed WordPress system; add credentials during the approved connection stage." : "Saved on the server. Existing secrets are never sent back to this page."}
          </p>
          <div className="connection-actions">
            <button className="button primary" disabled={!!busy || !connection || isolated}>
              <KeyRound size={17} />
              {busy === "save" ? "Saving…" : "Save connection"}
            </button>
            <button
              type="button"
              className="button secondary"
              disabled={!!busy || isolated || !connection?.configured}
              onClick={() => run("test")}
            >
              <Check size={17} />
              {busy === "test" ? "Checking…" : "Test connection"}
            </button>
          </div>
        </form>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        {connection?.lastError && !error && (
          <p className="form-error" role="status">
            {connection.lastError}
          </p>
        )}
        <div className="connection-readiness">
          <div>
            <span>WooPayments</span>
            <strong>
              {connected
                ? connection.wooPayments?.enabled
                  ? connection.wooPayments?.testMode
                    ? "Test mode"
                    : "Live mode"
                  : "Not enabled"
                : "Checked after connection"}
            </strong>
          </div>
          <div>
            <span>Products & stock</span>
            <strong>
              {connected
                ? connection.inventory?.ready
                  ? connection.inventory?.selectionMode === "location" ? "Inventory OS locations connected" : "Legacy inventory connected"
                  : "Inventory setup needs attention"
                : "Awaiting connection"}
            </strong>
          </div>
          <div>
            <span>Last connection check</span>
            <strong>
              {connection?.lastCheckedAt
                ? new Date(connection.lastCheckedAt).toLocaleString()
                : "Not yet checked"}
            </strong>
          </div>
        </div>
        {connected && <div className="connection-readiness" aria-label="Financial reconciliation"><div><span>Website financial feed</span><strong>{connection.financial?.lastError ? "Needs reconciliation" : connection.financial?.configured ? "Importing verified events" : "Reporting start date not configured"}</strong></div><div><span>Last successful import</span><strong>{connection.financial?.lastSuccessAt ? new Date(connection.financial.lastSuccessAt).toLocaleString() : "Not imported"}</strong></div><div><span>Saved event cursor</span><strong>{connection.financial?.cursor || 0}</strong></div>{connection.financial?.lastError && <p className="form-error" role="alert">{connection.financial.lastError}</p>}</div>}
        <div className="connection-actions">
          <button
            className="button secondary"
            disabled={!!busy || !connected}
            onClick={() => run("refresh")}
          >
            <RefreshCw
              size={16}
              className={busy === "refresh" ? "spinning" : ""}
            />
            {busy === "refresh" ? "Refreshing…" : "Refresh products & orders"}
          </button>
          <button
            className="text-button"
            disabled={!!busy || !connected}
            onClick={() => onWorkspace("store")}
          >
            Open store workspace →
          </button>
        </div>
        <p className="panel-note">
          The store workspace starts with an empty book. Demo sales are never
          sent to WooCommerce.
        </p>
      </section>
      <aside className="panel woo-checklist">
        <p className="eyebrow">ONE-TIME SETUP</p>
        <h2>
          A familiar checkout.
          <br />
          Your existing gateway.
        </h2>
        <ol>
          <li>
            <strong>Install the store bridge</strong>
            <p>
              Have your site administrator install and test the companion plugin
              on staging first.
            </p>
            <a
              className="text-button"
              href="/api/woocommerce/bridge-download"
              download
            >
              <Download size={16} />
              Download WordPress plugin
            </a>
          </li>
          <li>
            <strong>Create a dedicated connection user</strong>
            <p>
              Choose the “Minute Book operator” role added by the plugin. Keep
              your personal administrator login private.
            </p>
          </li>
          <li>
            <strong>Generate WooCommerce keys</strong>
            <p>
              WooCommerce → Settings → Advanced → REST API. Select that user,
              name it “Minute Book”, and choose Read/Write.
            </p>
          </li>
          <li>
            <strong>Enter the key pair here</strong>
            <p>
              Use the Consumer key (ck_) and Consumer secret (cs_). No separate
              WooPayments or Stripe key is needed.
            </p>
          </li>
        </ol>
        <a
          className="text-button"
          href="https://woocommerce.com/document/woocommerce-rest-api/"
          target="_blank"
          rel="noreferrer"
        >
          WooCommerce key setup <ExternalLink size={14} />
        </a>
        <div className="woo-phone-note">
          <Smartphone size={24} />
          <div>
            <strong>Taking contactless payments?</strong>
            <p>
              Open the same unpaid order in the Woo mobile app. Woo currently
              supports phone-only Tap to Pay in Canada on compatible Android
              devices. iPhone support depends on account country.
            </p>
            <a
              href="https://woocommerce.com/document/getting-started-with-in-person-payments-woopayments/"
              target="_blank"
              rel="noreferrer"
            >
              Check supported devices
            </a>
          </div>
        </div>
      </aside>
    </div>
  );
}
