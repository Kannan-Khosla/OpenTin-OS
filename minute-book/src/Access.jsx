import { useEffect, useRef, useState } from "react";
import { ArrowRight, BookOpen, Eye, EyeOff, LockKeyhole, Package, ReceiptText, ShieldCheck } from "lucide-react";
import { api, setTimezone } from "./ledger.js";
import App from "./App.jsx";
import { safeWorkspaceReturnTo, safeSignOutUrl } from "./workspace.js";
import { OSBrand, OSLoading } from "./os/OSChrome.jsx";

export const accessNavigation = { replace: (url) => window.location.replace(url) };

function PasswordInput({ id, label = "password", ...props }) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="password-input">
      <input {...props} id={id} type={visible ? "text" : "password"} />
      <button
        type="button"
        aria-label={`${visible ? "Hide" : "Show"} ${label}`}
        aria-controls={id}
        aria-pressed={visible}
        onClick={() => setVisible((current) => !current)}
      >
        {visible ? <EyeOff size={19} aria-hidden="true" /> : <Eye size={19} aria-hidden="true" />}
      </button>
    </div>
  );
}

export default function Access() {
  const [session, setSession] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [recoveryOpen, setRecoveryOpen] = useState(false);
  const [checking, setChecking] = useState(true);
  const [sessionError, setSessionError] = useState("");
  const mounted = useRef(false);
  const request = useRef(0);
  const destination = safeWorkspaceReturnTo(new URLSearchParams(window.location.search).get("returnTo"));
  const returnTo = destination && !destination.includes("#") && window.location.hash.startsWith("#/")
    ? safeWorkspaceReturnTo(`${destination}${window.location.hash}`)
    : destination;
  const current = returnTo?.startsWith('/crm/') ? 'crm' : returnTo?.startsWith('/analytics/') ? 'analytics' : returnTo ? "inventory" : window.location.hash.startsWith("#accounting") ? "accounting" : "books";
  const sharedSignIn = session?.sso?.enabled && session.sso.startUrl === "/api/auth/oidc/start"
    ? `${session.sso.startUrl}?returnTo=${encodeURIComponent(returnTo || `/${window.location.hash}`)}`
    : null;
  async function reload() {
    if (!mounted.current) return;
    const generation = ++request.current;
    setChecking(true);
    setSessionError("");
    try {
      const next = await api("/auth/session");
      if (!mounted.current || generation !== request.current) return;
      if (next.user && returnTo) {
        accessNavigation.replace(returnTo);
        return;
      }
      setTimezone(next.business.timezone);
      setSession(next);
      setError("");
    } catch (err) {
      if (mounted.current && generation === request.current) setSessionError(err.message);
    } finally {
      if (mounted.current && generation === request.current) setChecking(false);
    }
  }
  useEffect(() => {
    mounted.current = true;
    reload();
    const expired = () => {
      setSession((current) => (current ? { ...current, user: null } : null));
      setError("");
      reload();
    };
    window.addEventListener("minute-book-session-expired", expired);
    return () => {
      mounted.current = false;
      request.current += 1;
      window.removeEventListener("minute-book-session-expired", expired);
    };
  }, []);
  async function submit(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError("");
    try {
      const body = {
        username: form.get("username"),
        password: form.get("password"),
      };
      if (!session.configured) {
        body.displayName = form.get("displayName");
        if (session.setupTokenRequired) body.setupToken = form.get("setupToken");
      }
      await api(session.configured ? "/auth/login" : "/auth/setup", body);
      await reload();
    } catch (err) {
      if (mounted.current) setError(err.message);
    } finally {
      if (mounted.current) setBusy(false);
    }
  }
  if ((checking && !session?.user) || sessionError || !session)
    return <OSLoading current={current} error={sessionError} onRetry={reload} />;
  if (session?.user)
    return (
      <App
        session={session}
        reloadSession={reload}
        onSignOut={async () => {
          const result = await api("/auth/logout", {});
          if (!mounted.current) return;
          const signOutUrl = safeSignOutUrl(result.signOutUrl, window.location.origin);
          if (signOutUrl) {
            window.location.assign(signOutUrl);
            return;
          }
          await reload();
          if (result.signOutUrl && mounted.current) setError("You signed out of OpenTin OS. Shared sign-out could not be opened; close the Inventory session separately.");
        }}
      />
    );
  return (
    <main className="opentin-os access-shell">
      <section className="access-story">
        <OSBrand current={current} />
        <div className="access-story-copy">
          <p className="eyebrow">YOUR BUSINESS WORKSPACE</p>
          <h1>Your business.<br /><span>One clear view.</span></h1>
          <p>Inventory, books, accounting, analytics and CRM. One workspace for your store and your team.</p>
          <ul className="access-features">
            <li><BookOpen size={19} aria-hidden="true" /><div><strong>Your day, in one place</strong><span>Sales, expenses and cash records.</span></div></li>
            <li><Package size={19} aria-hidden="true" /><div><strong>Connected operations</strong><span>Inventory, orders and receiving.</span></div></li>
            <li><ReceiptText size={19} aria-hidden="true" /><div><strong>A clearer picture</strong><span>Accounting drafts, records and reports.</span></div></li>
          </ul>
        </div>
        <p className="access-trust"><ShieldCheck size={18} aria-hidden="true" />Your business. Your private workspace.</p>
      </section>
      <section className="access-card" aria-labelledby="access-title" aria-busy={busy}>
        <span className="access-icon"><LockKeyhole size={22} aria-hidden="true" /></span>
        <p className="eyebrow">OPENTIN OS / STAFF ACCESS</p>
        <h2 id="access-title">
          {session.configured
              ? "Welcome back."
              : "Set up OpenTin OS."}
        </h2>
        <p>
          {session.configured
            ? "One sign-in for your entire OpenTin workspace."
            : "Set up your private workspace with an owner account."}
        </p>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        {sharedSignIn && <><a className="button primary shared-sign-in" href={sharedSignIn}><ShieldCheck size={18} aria-hidden="true" />Sign in with OpenTin<ArrowRight size={17} aria-hidden="true" /></a><p className="sso-hint">One staff sign-in for OpenTin OS.</p><div className="access-divider"><span>or sign in with a local account</span></div></>}
          <form onSubmit={submit} aria-label={session.configured ? "Local account sign-in" : "Owner account setup"}>
            <fieldset disabled={busy}>
              {!session.configured && (
                <label className="field">
                  Your name
                  <input
                    name="displayName"
                    required
                    maxLength={80}
                    autoComplete="name"
                  />
                </label>
              )}
              <label className="field">
                Username
                <input
                  name="username"
                  required
                  minLength={3}
                  maxLength={64}
                  autoComplete="username"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  placeholder="Your username"
                />
              </label>
              <div className="field">
                <div className="password-label">
                  <label htmlFor="access-password">Password</label>
                  {session.configured && <button type="button" className="text-button" aria-expanded={recoveryOpen} aria-controls="access-recovery" onClick={() => setRecoveryOpen((current) => !current)}>Forgot password?</button>}
                </div>
                <PasswordInput
                  id="access-password"
                  name="password"
                  required
                  minLength={session.configured ? 1 : 15}
                  maxLength={128}
                  placeholder={session.configured ? "Enter your password" : "Create a memorable passphrase"}
                  autoComplete={
                    session.configured ? "current-password" : "new-password"
                  }
                />
                {!session.configured && (
                  <small>
                    Use at least 15 characters. A memorable phrase works well.
                  </small>
                )}
              </div>
              {!session.configured && session.setupTokenRequired && (
                <div className="field">
                  <label htmlFor="access-setup-token">Setup token</label>
                  <PasswordInput
                    id="access-setup-token"
                    label="setup token"
                    name="setupToken"
                    required
                    autoComplete="off"
                  />
                  <small>
                    Provided by the person who installed this private workspace.
                  </small>
                </div>
              )}
              <button className={`button ${sharedSignIn ? "secondary" : "primary"} access-submit`} disabled={busy}>
                {busy
                  ? "Opening…"
                  : session.configured
                    ? "Sign in"
                    : "Create owner account"}
                <ArrowRight size={17} aria-hidden="true" />
              </button>
            </fieldset>
          </form>
        {session?.configured && recoveryOpen && <section className="access-recovery" id="access-recovery" aria-labelledby="recovery-title">
          <h3 id="recovery-title">Let’s help you get back in.</h3>
          {sharedSignIn && <p>For your staff account, choose <a href={sharedSignIn}>Sign in with OpenTin</a> and use your sign-in provider’s password recovery.</p>}
          <p>For a local account, ask your workspace owner to reset your password. If you’re the owner, contact the person who manages this workspace to recover access.</p>
          <p className="recovery-note">Password reset emails aren’t sent from this page.</p>
        </section>}
        <p className="access-card-footer"><LockKeyhole size={14} aria-hidden="true" />Private access for your OpenTin team.</p>
      </section>
    </main>
  );
}
