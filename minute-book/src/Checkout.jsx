import { useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  Banknote,
  Check,
  CreditCard,
  Minus,
  Package,
  Plus,
  Search,
  ShoppingBag,
  Smartphone,
  Trash2,
} from "lucide-react";
import { api, cents, money } from "./ledger.js";
import { checkoutItems } from "./checkoutItems.js";

export default function Checkout({ products, state, onSaved, onPayment, onDirtyChange }) {
  const store = state?.mode === "store";
  const [search, setSearch] = useState("");
  const [cart, setCart] = useState({});
  const [method, setMethod] = useState("cash");
  const [received, setReceived] = useState("");
  const [reference, setReference] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [bucket, setBucket] = useState("");
  const [locations, setLocations] = useState({});
  const [quote, setQuote] = useState(null);
  const [retryBody, setRetryBody] = useState(null);
  const locked = busy || !!retryBody;
  const key = useRef(crypto.randomUUID());
  const cartRef = useRef(null);
  const [cartVisible, setCartVisible] = useState(false);
  useEffect(() => {
    onDirtyChange?.(Object.values(cart).some((quantity) => quantity > 0) || Boolean(received || reference || retryBody));
  }, [cart, received, reference, retryBody, onDirtyChange]);
  useEffect(() => {
    const observer = new IntersectionObserver(
      ([entry]) => setCartVisible(entry.isIntersecting),
      { rootMargin: "0px 0px -80px 0px" },
    );
    observer.observe(cartRef.current);
    return () => observer.disconnect();
  }, []);
  const lines = products
    .filter((p) => cart[p.id])
    .map((p) => ({ ...p, quantity: cart[p.id] }));
  const subtotal = lines.reduce(
    (sum, item) => sum + item.quantity * item.priceCents,
    0,
  );
  const total = store && quote ? quote.totalCents : subtotal;
  const cash = cents(received);
  const itemCount = lines.reduce((sum, line) => sum + line.quantity, 0);
  let selectionError = "";
  try { checkoutItems(lines, { store, bucket, locations }); } catch (err) { selectionError = err.message; }
  function change(id, delta) {
    if (locked) return;
    key.current = crypto.randomUUID();
    setQuote(null);
    setCart((old) => {
      const product = products.find((p) => String(p.id) === String(id));
      return {
        ...old,
        [id]: Math.min(product.stock, Math.max(0, (old[id] || 0) + delta)),
      };
    });
    setError("");
  }
  function inputChanged(setter, value) {
    if (locked) return;
    key.current = crypto.randomUUID();
    setter(value);
  }
  function saleItems() {
    return checkoutItems(lines, { store, bucket, locations });
  }
  async function reviewQuote() {
    setBusy(true);
    setError("");
    setQuote(null);
    try {
      const result = await api("/quote", { items: saleItems() });
      setQuote(result);
      key.current = crypto.randomUUID();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }
  async function submit(event) {
    event.preventDefault();
    if (!lines.length && !retryBody) {
      setError("Add at least one item to your sale.");
      return;
    }
    if (selectionError && !retryBody) { setError(selectionError); return; }
    if (store && !quote && !retryBody) {
      setError(
        "Review the current store price and tax before creating the sale.",
      );
      return;
    }
    if (method === "cash" && (!Number.isSafeInteger(cash) || cash < total)) {
      setError("Cash received must cover the total.");
      return;
    }
    setError("");
    setBusy(true);
    const body = retryBody || {
      items: saleItems(),
      method,
      ...(store ? { quoteFingerprint: quote.quoteFingerprint } : {}),
      ...(method === "cash" ? { cashReceivedCents: cash } : {}),
      ...(method === "etransfer" ? { reference } : {}),
      idempotencyKey: key.current,
    };
    try {
      const result = await api("/sales", body);
      setCart({});
      setLocations({});
      setReceived("");
      setReference("");
      setQuote(null);
      setRetryBody(null);
      key.current = crypto.randomUUID();
      if (store || method === "card") onPayment(result.transaction);
      else
        onSaved(
          `${method === "cash" ? "Cash sale" : "E-transfer"} recorded. ${method === "cash" && cash > total ? `Give ${money(cash - total)} change.` : "Inventory event queued."}`,
        );
    } catch (err) {
      if (
        store &&
        (!err.status || err.status >= 500 || err.requiresReconciliation)
      ) {
        setRetryBody(body);
        setError(
          `${err.message} Keep this sale unchanged and retry the same request. Its result must be checked before starting another sale.`,
        );
      } else {
        setError(err.message);
        if (store) {
          setQuote(null);
          setRetryBody(null);
        }
      }
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="checkout-grid">
      <section className="panel catalogue">
        <div className="panel-heading">
          <div>
            <h2>Find your products</h2>
            <p>
              {store
                ? state.connection?.localTest ? "Invented test products. Prices and 5% test tax are simulated; stock comes from local Inventory." : "Your WooCommerce products. Price, tax and stock are checked before each sale."
                : "A sample catalogue for your first walkthrough."}
            </p>
          </div>
          <span className="subtle-pill">{products.length} products</span>
        </div>
        {store && (!state.connection?.connected || !state.connection?.inventory?.ready || state.catalogue?.stale) && <p className="form-hint">{state.connection?.localTest ? "Refresh the local catalogue using Refresh ledger before starting another test sale." : "Product sales, tax quotes and card or QR checkout require a verified WooCommerce connection, ready inventory and a current catalogue. Local expenses and cash records remain available."}</p>}
        <div className="search-field">
          <Search size={18} />
          <input
            aria-label="Search products"
            placeholder="Search by product or SKU…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <div className="product-grid">
          {products
            .filter((p) =>
              `${p.name} ${p.sku}`.toLowerCase().includes(search.toLowerCase()),
            )
            .map((product, i) => (
              <button
                key={product.id}
                className="product-card"
                title={store ? product.disabledReason : undefined}
                disabled={
                  !product.stock ||
                  locked ||
                  (store &&
                    (product.available === false ||
                      product.supported === false ||
                      (product.selectionMode !== "location" && !product.bucketInitialized))) ||
                  (cart[product.id] || 0) >= product.stock
                }
                onClick={() => change(product.id, 1)}
                aria-label={`Add ${product.name} to sale`}
              >
                <div className={`product-art art-${i % 4}`}>
                  <Package strokeWidth={1.25} size={44} />
                  <span className="product-add">
                    <Plus size={18} />
                  </span>
                  {cart[product.id] > 0 && (
                    <span className="product-count">
                      {cart[product.id]} in sale
                    </span>
                  )}
                </div>
                <span className="product-sku">{product.sku}</span>
                <strong>{product.name}</strong>
                <div>
                  <b>{money(product.priceCents)}</b>
                  <span>
                    {store &&
                    (product.available === false ||
                      product.supported === false ||
                      (product.selectionMode !== "location" && !product.bucketInitialized))
                      ? "Setup needed"
                      : `${product.stock} available`}
                  </span>
                </div>
              </button>
            ))}
        </div>
        {!products.some((p) =>
          `${p.name} ${p.sku}`.toLowerCase().includes(search.toLowerCase()),
        ) && (
          <div className="empty">
            <Search />
            <h3>
              {store && !products.length
                ? "Connect your store first"
                : "No products found"}
            </h3>
            <p>
              {store && !products.length
                ? "Open Connections to save your keys, test the bridge and refresh products."
                : "Try another product name or SKU."}
            </p>
          </div>
        )}
      </section>
      <section className="panel sale-panel" ref={cartRef} tabIndex={-1}>
        <div className="panel-heading">
          <div>
            <h2>New sale</h2>
            <p>Off the website. In the books.</p>
          </div>
          <span className="cart-badge">
            <ShoppingBag size={19} />
            {itemCount}
          </span>
        </div>
        <form onSubmit={submit}>
          <div className="cart-lines">
            {!lines.length ? (
              <div className="empty">
                <ShoppingBag size={32} />
                <h3>Start with a product</h3>
                <p>Add an item from the catalogue to take a payment.</p>
              </div>
            ) : (
              lines.map((line) => (
                <div className="cart-line" key={line.id}>
                  <div className="cart-line-head">
                    <strong>{line.name}</strong>
                    <button
                      type="button"
                      className="icon-button"
                      disabled={locked}
                      aria-label={`Remove ${line.name}`}
                      onClick={() => change(line.id, -line.quantity)}
                    >
                      <Trash2 size={16} />
                    </button>
                  </div>
                  {store && line.selectionMode === "location" && <label className="field cart-location">Stock location for {line.name}<select required value={locations[line.id] || ""} disabled={locked} onChange={(event) => { inputChanged(setLocations, { ...locations, [line.id]: event.target.value }); setQuote(null); }}><option value="">Choose where these goods are held</option>{line.locations?.map((location) => <option key={location.id} value={location.id} disabled={Number(location.available) < line.quantity}>{location.name}{location.warehouse ? ` · ${location.warehouse}` : ""} · {location.available} available</option>)}</select><small>This location is used for reservation and the eventual stock movement.</small></label>}
                  <div className="cart-line-bottom">
                    <div className="stepper">
                      <button
                        type="button"
                        disabled={locked}
                        aria-label={`Decrease ${line.name}`}
                        onClick={() => change(line.id, -1)}
                      >
                        <Minus size={14} />
                      </button>
                      <span>{line.quantity}</span>
                      <button
                        type="button"
                        disabled={locked || line.quantity >= line.stock}
                        aria-label={`Increase ${line.name}`}
                        onClick={() => change(line.id, 1)}
                      >
                        <Plus size={14} />
                      </button>
                    </div>
                    <b>{money(line.quantity * line.priceCents)}</b>
                  </div>
                </div>
              ))
            )}
          </div>
          <div className="sale-total">
            <span>
              {store && !quote ? "Estimate" : "Total"} <small>CAD</small>
            </span>
            <strong>{money(total)}</strong>
          </div>
          <p className="tax-note">
            {store
              ? quote
                ? `Subtotal ${money(quote.subtotalCents)} + tax ${money(quote.taxCents)} · ${state.connection?.localTest ? "Synthetic local test quote." : "In-person sale at the store address."}`
                : "Review a quote to confirm the current total, including store tax."
              : "Demo pricing · sales tax is not configured."}
          </p>
          {store && (
            <div className="store-quote">
              {lines.some((line) => line.selectionMode !== "location") && <label className="field">
                Inventory bucket
                <select
                  value={bucket}
                  disabled={locked}
                  onChange={(event) => {
                    inputChanged(setBucket, event.target.value);
                    setQuote(null);
                  }}
                  required
                >
                  <option value="">Choose the stock being sold</option>
                  <option value="real">Real stock</option>
                  <option value="fake">Fake stock</option>
                </select>
              </label>}
              <button
                type="button"
                className="button secondary"
                disabled={
                  locked ||
                  !lines.length ||
                  Boolean(selectionError) ||
                  !state.connection?.connected ||
                  state.catalogue?.stale
                }
                onClick={reviewQuote}
              >
                {busy
                  ? "Checking…"
                  : quote
                    ? "Refresh price & tax"
                    : "Review price & tax"}
              </button>
              {selectionError && lines.length > 0 && <p className="form-hint">{selectionError}</p>}
              {quote && (
                <p className="form-hint">
                  Quote checked. WooCommerce will recheck it when the order is
                  created.
                </p>
              )}
              {state.catalogue?.stale && (
                <p className="form-error">
                  Stock is out of date. Refresh the connection before starting a
                  new sale.
                </p>
              )}
            </div>
          )}
          <fieldset className="payment-methods" disabled={locked}>
            <legend>Payment method</legend>
            {[
              ["cash", Banknote, "Cash"],
              ["etransfer", Smartphone, "E-transfer"],
              ["card", CreditCard, store ? "WooPayments" : "Card demo"],
            ].map(([value, Icon, label]) => (
              <label key={value} className={method === value ? "selected" : ""}>
                <input
                  type="radio"
                  name="payment-method"
                  value={value}
                  checked={method === value}
                  onChange={() => inputChanged(setMethod, value)}
                />
                <Icon size={20} />
                <span>{label}</span>
                {method === value && (
                  <Check className="method-check" size={12} />
                )}
              </label>
            ))}
          </fieldset>
          {method === "cash" && (
            <>
              <label className="field">
                Cash received ($)
                <input
                  inputMode="decimal"
                  placeholder="0.00"
                  value={received}
                  disabled={locked}
                  onChange={(e) => inputChanged(setReceived, e.target.value)}
                  required
                />
              </label>
              <div className="change-due">
                <span>Change to give</span>
                <strong>
                  {money(
                    Number.isSafeInteger(cash) ? Math.max(0, cash - total) : 0,
                  )}
                </strong>
              </div>
              <button
                className="exact-cash"
                type="button"
                disabled={locked || !total || (store && !quote)}
                onClick={() =>
                  inputChanged(setReceived, (total / 100).toFixed(2))
                }
              >
                Use exact amount
              </button>
            </>
          )}
          {method === "etransfer" && (
            <>
              <label className="field">
                Received transfer reference
                <input
                  value={reference}
                  disabled={locked}
                  onChange={(e) => inputChanged(setReference, e.target.value)}
                  required
                  maxLength={120}
                  placeholder="Enter the bank confirmation reference"
                />
              </label>
              <p className="form-hint">
                Record only after confirming funds in your bank. This app does
                not initiate or verify transfers.
              </p>
            </>
          )}
          {method === "card" && (
            <p className="card-demo-note">
              <CreditCard size={18} />
              {store
                ? "Create the order, then show its checkout QR code or share its payment link. The customer pays on their phone; the book waits for store confirmation."
                : "Try the pending → paid flow. No card is read and no money moves."}
            </p>
          )}
          {error && (
            <p role="alert" className="form-error">
              {error}
            </p>
          )}
          <button
            className="button primary pay-button"
            disabled={
              (!lines.length && !retryBody) ||
              busy ||
              (store && !quote && !retryBody)
            }
          >
            {busy
              ? "Saving…"
              : retryBody
                ? "Retry same sale"
                : method === "cash"
                  ? "Record cash sale"
                  : method === "etransfer"
                    ? "Record e-transfer"
                    : store
                      ? state.connection?.localTest ? "Create test payment order" : "Create WooPayments order"
                      : "Start demo payment"}
            <ArrowRight size={18} />
          </button>
          <p className="checkout-footnote">
            {store
              ? state.connection?.localTest ? "Creates a local test order only. Complete it after simulated payment and handoff." : "Creates an order in your connected store. Complete it after payment and handoff."
              : "Local demo · Live inventory is not connected"}
          </p>
        </form>
      </section>
      {lines.length > 0 && !cartVisible && (
        <button
          className="mobile-cart-summary"
          onClick={() => {
            cartRef.current?.scrollIntoView({ block: "start" });
            cartRef.current?.focus({ preventScroll: true });
          }}
        >
          <ShoppingBag size={18} />
          <span>
            {itemCount} {itemCount === 1 ? "item" : "items"} · {money(total)}
          </span>
          <strong>Review sale</strong>
          <ArrowRight size={17} />
        </button>
      )}
    </div>
  );
}
