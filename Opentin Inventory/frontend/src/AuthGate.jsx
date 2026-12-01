import { cloneElement, isValidElement, useEffect, useState } from 'react';
import { CheckCircle2, LogIn, ShieldCheck, UserPlus } from 'lucide-react';
import { API_BASE_URL, AUTH_EXPIRED_EVENT, OS_MODE, apiFetch, authNavigation, signInUrl } from './api';
import { brand } from './brand';
import { OSLoading } from '@opentin-os-ui/OSChrome.jsx';
import './AuthGate.css';
import { validateInventoryCapabilities } from './inventoryCapabilities';

export const SESSION_CHECK_TIMEOUT_MS = 15_000;

export default function AuthGate({ children }) {
  const [status, setStatus] = useState('loading');
  const [user, setUser] = useState(null);
  const [capabilities, setCapabilities] = useState(null);
  const [mode, setMode] = useState('login');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (OS_MODE && status === 'signed-out' && !error) authNavigation.replace(signInUrl());
  }, [status, error]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setError('');
    setStatus('loading');
    const deadline = window.setTimeout(() => {
      if (!active) return;
      active = false;
      controller.abort();
      setError('Checking your session took too long. Check your connection and reconnect.');
      setStatus('error');
    }, SESSION_CHECK_TIMEOUT_MS);
    const handleExpiredSession = () => {
      active = false;
      window.clearTimeout(deadline);
      controller.abort();
      setUser(null);
      setCapabilities(null);
      setError('');
      setStatus('signed-out');
      setMode('login');
    };
    window.addEventListener(AUTH_EXPIRED_EVENT, handleExpiredSession);
    apiFetch(`${API_BASE_URL}/api/auth/me`, { signal: controller.signal })
      .then(async (response) => {
        if (response.status === 401) return { authenticated: false, auth_required: true };
        if (!response.ok) throw new Error('Unable to verify your session.');
        return response.json();
      })
      .then((body) => {
        if (!active) return;
        window.clearTimeout(deadline);
        const authenticated = OS_MODE ? body.authenticated && body.user : body.authenticated || body.auth_required === false;
        const granted = OS_MODE && authenticated ? validateInventoryCapabilities(body) : null;
        if (OS_MODE && authenticated && !granted) throw new Error('Inventory permissions could not be verified. Reconnect to check your access.');
        setUser(body.user || null);
        setCapabilities(granted);
        setStatus(authenticated ? 'ready' : 'signed-out');
      })
      .catch((requestError) => {
        if (!active) return;
        window.clearTimeout(deadline);
        setError(requestError.message);
        setStatus('error');
      });
    return () => {
      active = false;
      window.clearTimeout(deadline);
      controller.abort();
      window.removeEventListener(AUTH_EXPIRED_EVENT, handleExpiredSession);
    };
  }, [attempt]);

  async function submit(event) {
    event.preventDefault();
    setSubmitting(true);
    setError('');
    const form = new FormData(event.currentTarget);
    const payload = mode === 'register'
      ? {
          email: form.get('email'),
          display_name: form.get('display_name'),
          password: form.get('password'),
          registration_access_code: form.get('registration_access_code') || null,
        }
      : { email: form.get('email'), password: form.get('password') };
    try {
      const response = await apiFetch(`${API_BASE_URL}/api/auth/${mode}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(typeof body.detail === 'string' ? body.detail : 'Unable to continue.');
      setUser(body.user);
      setStatus('ready');
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setSubmitting(false);
    }
  }

  async function logout() {
    setError('');
    try {
      const response = await apiFetch(`${API_BASE_URL}/api/auth/logout`, { method: 'POST' });
      if (!response.ok) throw new Error('Unable to sign out. Please try again.');
      setUser(null);
      setStatus('signed-out');
      setMode('login');
    } catch {
      setError('Unable to sign out. Please try again.');
    }
  }

  if (status === 'loading' || status === 'error') {
    if (OS_MODE) return <OSLoading current="inventory" error={status === 'error' ? error : ''} onRetry={() => setAttempt((current) => current + 1)} />;
    return <main className="auth-loading" aria-live="polite">{status === 'error'
      ? <><p role="alert">{error}</p><button onClick={() => setAttempt((current) => current + 1)}>Reconnect</button></>
      : 'Checking secure session…'}</main>;
  }
  if (OS_MODE && status === 'signed-out') return <OSLoading current="inventory" message="Opening OpenTin OS sign-in…" />;
  if (status === 'signed-out') {
    return (
      <main className="auth-page">
        <section className="auth-brand" aria-labelledby="auth-heading">
          <div className="auth-brand-mark"><img alt="" aria-hidden="true" src={brand.logo} /></div>
          <p className="auth-eyebrow">{brand.productName} / Secure access</p>
          <h1 id="auth-heading">Warehouse intelligence, kept inside.</h1>
          <p className="auth-brand-copy">Sign in to inventory, orders, receiving, WooCommerce operations, and legal-grade reporting.</p>
          <div className="auth-proof-grid"><span><ShieldCheck size={18} /> HttpOnly sessions</span><span><CheckCircle2 size={18} /> No role complexity</span></div>
        </section>
        <section className="auth-panel" aria-labelledby="auth-form-title">
          <div className="auth-step"><span>01</span><small>STAFF ACCESS</small></div>
          <h2 id="auth-form-title">{mode === 'login' ? 'Welcome back' : 'Create your account'}</h2>
          <p>{mode === 'login' ? 'Use your Opentin staff account to continue.' : 'Use the staff registration code provided by an administrator.'}</p>
          <div className="auth-mode" role="tablist" aria-label="Account action">
            <button type="button" role="tab" aria-selected={mode === 'login'} onClick={() => { setMode('login'); setError(''); }}>Sign in</button>
            <button type="button" role="tab" aria-selected={mode === 'register'} onClick={() => { setMode('register'); setError(''); }}>Register</button>
          </div>
          <form onSubmit={submit}>
            {mode === 'register' && <label>Display name<input name="display_name" autoComplete="name" required maxLength="160" /></label>}
            <label>Email address<input name="email" type="email" autoComplete="email" required /></label>
            <label>Password<input name="password" type="password" autoComplete={mode === 'login' ? 'current-password' : 'new-password'} minLength={mode === 'register' ? 12 : 1} required /></label>
            {mode === 'register' && <label>Registration code <small>{import.meta.env.PROD ? 'Required in production' : 'Optional outside production'}</small><input name="registration_access_code" type="password" autoComplete="off" required={import.meta.env.PROD} /></label>}
            {error && <div className="auth-error" role="alert">{error}</div>}
            <button className="auth-submit" type="submit" disabled={submitting}>{mode === 'login' ? <LogIn size={18} /> : <UserPlus size={18} />}{submitting ? 'Please wait…' : mode === 'login' ? `Sign in to ${brand.productName}` : 'Create account'}</button>
          </form>
        </section>
      </main>
    );
  }
  return <>{error && <p className="auth-error" role="alert">{error}</p>}{isValidElement(children) ? cloneElement(children, { currentUser: user, onLogout: logout, ...(OS_MODE ? { inventoryCapabilitiesVersion: 1, inventoryCapabilities: capabilities } : {}) }) : children}</>;
}
