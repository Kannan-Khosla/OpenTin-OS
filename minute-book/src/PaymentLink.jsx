import { useEffect, useRef, useState } from "react";
import { Check, Copy, ExternalLink, Share2 } from "lucide-react";
import QRCode from "qrcode";
import { money } from "./ledger.js";

function checkoutDestination(value, localTest) {
  try {
    const url = new URL(value);
    const localDevelopment = (import.meta.env.DEV || localTest && url.origin === window.location.origin) && url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.username || url.password || (url.protocol !== "https:" && !localDevelopment)) return null;
    return url;
  } catch {
    return null;
  }
}

export default function PaymentLink({ url, orderNumber, amountCents, testMode = false, localTest = false }) {
  const destination = checkoutDestination(url, localTest);
  const checkoutUrl = destination?.toString();
  const [qr, setQr] = useState("");
  const [qrError, setQrError] = useState("");
  const [feedback, setFeedback] = useState("");
  const [copied, setCopied] = useState(false);
  const [sharing, setSharing] = useState(false);
  const input = useRef(null);
  useEffect(() => {
    let active = true;
    setQr("");
    setQrError("");
    setFeedback("");
    setCopied(false);
    if (!checkoutUrl) return;
    QRCode.toDataURL(checkoutUrl, { width: 240, margin: 4, errorCorrectionLevel: "M", color: { dark: "#000000", light: "#FFFFFF" } })
      .then((image) => { if (active) setQr(image); })
      .catch(() => { if (active) setQrError("The QR code could not be generated. Use the same checkout link below."); });
    return () => { active = false; };
  }, [checkoutUrl]);

  function selectLink() {
    input.current?.focus();
    input.current?.select();
  }
  async function copyLink() {
    setCopied(false);
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(checkoutUrl);
      setCopied(true);
      setFeedback("Checkout link copied.");
    } catch {
      selectLink();
      setFeedback("Copy was unavailable. The link is selected; use your device’s Copy command.");
    }
  }
  async function shareLink() {
    if (sharing) return;
    setSharing(true);
    setFeedback("");
    try {
      await navigator.share({ title: `OpenTin order #${orderNumber}`, text: `Pay ${money(amountCents)} CAD for OpenTin order #${orderNumber}.`, url: checkoutUrl });
    } catch (error) {
      if (error.name !== "AbortError") setFeedback("Sharing is unavailable. Copy or select the checkout link instead.");
    } finally {
      setSharing(false);
    }
  }
  if (!destination) return <p className="form-error" role="alert">The checkout link is unavailable. Refresh this existing sale to recover its payment link.</p>;
  return (
    <section className="payment-link-panel" aria-label="Customer checkout link">
      <div className="payment-link-heading"><p className="eyebrow">{localTest ? "LOCAL SIMULATED CHECKOUT" : testMode ? "TEST CHECKOUT" : "CUSTOMER CHECKOUT"}</p><h3>{localTest ? "Open the test checkout" : "Scan to pay on your phone"}</h3><p>Order #{orderNumber} · <strong>{money(amountCents)} CAD</strong></p><p className="payment-link-host">Checkout at <strong>{destination.host}</strong></p></div>
      <div className="payment-link-qr">{qr ? <img src={qr} width="240" height="240" alt={`QR code for OpenTin order ${orderNumber} checkout`} /> : qrError ? <p role="status">{qrError}</p> : <p role="status">Preparing checkout QR code…</p>}</div>
      <p className="payment-link-instruction">{localTest ? "Open the local checkout and choose Simulate successful payment. No card details are requested. A phone cannot reach this computer’s loopback address." : "The customer opens this order’s checkout, enters their payment details, and confirms payment. This book waits for confirmation from the store."}</p>
      <label className="field">Checkout link<input ref={input} type="url" readOnly value={checkoutUrl} onFocus={(event) => event.target.select()} autoComplete="off" spellCheck={false} /></label>
      <div className="payment-link-tools"><button type="button" className="button secondary" onClick={copyLink}>{copied ? <Check size={16} /> : <Copy size={16} />}{copied ? "Copied" : "Copy link"}</button><button type="button" className="button secondary" onClick={selectLink}>Select link</button>{typeof navigator.share === "function" && <button type="button" className="button secondary" onClick={shareLink} disabled={sharing}><Share2 size={16} />{sharing ? "Sharing…" : "Share link"}</button>}</div>
      <p className="payment-link-feedback" role="status" aria-live="polite">{feedback}</p>
      <a className="button primary woo-payment-link" href={checkoutUrl} target="_blank" rel="noreferrer">Open checkout on this device <ExternalLink size={17} /></a>
    </section>
  );
}
