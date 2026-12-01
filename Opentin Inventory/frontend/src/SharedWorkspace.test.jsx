import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  vi.stubEnv('VITE_OPENTIN_OS_MODE', 'true');
  vi.stubEnv('VITE_API_BASE_URL', 'https://unused.example.invalid');
  vi.stubEnv('BASE_URL', '/inventory/');
});

import AuthGate from './AuthGate.jsx';
import App from './App.jsx';
import { API_BASE_URL, AUTH_EXPIRED_EVENT, apiFetch, authNavigation, signInUrl } from './api.js';
import { brand } from './brand.js';

const granted = { inventoryCapabilitiesVersion: 1, inventoryCapabilities: Object.fromEntries(['inventoryRead', 'inventoryCatalogWrite', 'inventoryStockWrite', 'inventoryExport', 'inventoryAdmin', 'inventoryFinanceRead'].map((key) => [key, true])) };

function Workspace({ onLogout }) {
  return <button type="button" onClick={onLogout}>Sign out of OpenTin OS</button>;
}

beforeEach(() => {
  window.history.replaceState({}, '', '/inventory/#/items?search=coffee');
  vi.spyOn(authNavigation, 'replace').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
afterAll(() => vi.unstubAllEnvs());

describe('combined OpenTin OS workspace', () => {
  it('keeps API, downloadable reports and brand assets under the Inventory base', () => {
    expect(API_BASE_URL).toBe('/inventory');
    expect(`${API_BASE_URL}/api/reports/runs/1/csv`).toBe('/inventory/api/reports/runs/1/csv');
    expect(brand.logo).toBe('/inventory/opentin-mark.svg');
  });

  it('sends the gateway guard on JSON and multipart mutations without supplying a multipart content type', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200 }));
    await apiFetch('/inventory/api/items/1', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    await apiFetch('/inventory/api/items/import/preview', { method: 'POST', body: new FormData() });
    await apiFetch('/inventory/api/items');
    expect(fetch.mock.calls[0][1].headers.get('X-Minute-Book')).toBe('1');
    expect(fetch.mock.calls[0][1].headers.get('Content-Type')).toBe('application/json');
    expect(fetch.mock.calls[1][1].headers.get('X-Minute-Book')).toBe('1');
    expect(fetch.mock.calls[1][1].headers.has('Content-Type')).toBe(false);
    expect(fetch.mock.calls[2][1].headers.has('X-Minute-Book')).toBe(false);
  });

  it('uses the shared sign-in and preserves the current Inventory route without offering registration', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 401 }));
    render(<AuthGate><Workspace /></AuthGate>);
    await waitFor(() => expect(authNavigation.replace).toHaveBeenCalledWith('/?returnTo=%2Finventory%2F%23%2Fitems%3Fsearch%3Dcoffee'));
    expect(screen.queryByRole('tab', { name: 'Register' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument();
    expect(signInUrl({ pathname: '//untrusted.invalid', search: '', hash: '' })).toBe('/?returnTo=%2Finventory%2F');
  });

  it('signs out the shared session through the guarded gateway endpoint', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ authenticated: true, ...granted, user: { id: 1, display_name: 'Test owner' } }) })
      .mockResolvedValueOnce({ ok: true, status: 204 }));
    render(<AuthGate><Workspace /></AuthGate>);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign out of OpenTin OS' }));
    await waitFor(() => expect(authNavigation.replace).toHaveBeenCalled());
    expect(fetch.mock.calls[1][0]).toBe('/inventory/api/auth/logout');
    expect(fetch.mock.calls[1][1].headers.get('X-Minute-Book')).toBe('1');
    expect(fetch.mock.calls[1][1].credentials).toBe('include');
  });

  it('shows a recoverable connection error without creating a second sign-in form', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ authenticated: true, ...granted, user: { id: 1, display_name: 'Test owner' } }) }));
    render(<AuthGate><Workspace /></AuthGate>);
    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to verify your session.');
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument();
    expect(authNavigation.replace).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    expect(await screen.findByRole('button', { name: 'Sign out of OpenTin OS' })).toBeInTheDocument();
    expect(authNavigation.replace).not.toHaveBeenCalled();
  });

  it('keeps a neutral OpenTin OS workspace while the session is pending', async () => {
    let finish;
    vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve) => { finish = resolve; })));
    render(<AuthGate><Workspace /></AuthGate>);
    expect(screen.getByRole('status')).toBeInTheDocument();
    expect(document.querySelector('[aria-busy="true"]')).toBeInTheDocument();
    expect(screen.queryByText('Checking secure session…')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument();
    expect(authNavigation.replace).not.toHaveBeenCalled();
    await act(async () => finish({ ok: true, status: 200, json: async () => ({ authenticated: true, ...granted, user: { id: 1, display_name: 'Test owner' } }) }));
    expect(screen.getByRole('button', { name: 'Sign out of OpenTin OS' })).toBeInTheDocument();
  });

  it('ignores a stale session success after the server reports session expiry', async () => {
    let finish;
    vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve) => { finish = resolve; })));
    render(<AuthGate><Workspace /></AuthGate>);
    act(() => window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT)));
    await act(async () => finish({ ok: true, status: 200, json: async () => ({ authenticated: true, ...granted, user: { id: 1, display_name: 'Test owner' } }) }));
    expect(screen.queryByRole('button', { name: 'Sign out of OpenTin OS' })).not.toBeInTheDocument();
    expect(authNavigation.replace).toHaveBeenCalledWith(signInUrl());
  });

  it('ignores a late unauthenticated response after the gate unmounts', async () => {
    let finish;
    vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve) => { finish = resolve; })));
    const view = render(<AuthGate><Workspace /></AuthGate>);
    view.unmount();
    await act(async () => finish({ ok: true, status: 200, json: async () => ({ authenticated: false, auth_required: true }) }));
    expect(authNavigation.replace).not.toHaveBeenCalled();
  });

  it('does not bypass shared sign-in when an unauthenticated backend disables its local login', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ authenticated: false, auth_required: false }) }));
    render(<AuthGate><Workspace /></AuthGate>);
    await waitFor(() => expect(authNavigation.replace).toHaveBeenCalledWith(signInUrl()));
    expect(screen.queryByRole('button', { name: 'Sign out of OpenTin OS' })).not.toBeInTheDocument();
  });

  it('keeps the current workspace available and explains a failed logout', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ authenticated: true, ...granted, user: { id: 1, display_name: 'Test owner' } }) })
      .mockResolvedValueOnce({ ok: false, status: 503 }));
    render(<AuthGate><Workspace /></AuthGate>);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign out of OpenTin OS' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to sign out. Please try again.');
    expect(screen.getByRole('button', { name: 'Sign out of OpenTin OS' })).toBeInTheDocument();
    expect(authNavigation.replace).not.toHaveBeenCalled();
  });

  it('offers a visible workspace switch back to Minute Book and Ledger', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 503, json: async () => ({ detail: 'Test unavailable' }) }));
    render(<App {...granted} currentUser={{ display_name: 'Test owner', email: 'os-user-fictional-id@opentin.ca' }} />);
    expect(screen.getByRole('link', { name: 'Minute Book' })).toHaveAttribute('href', '/');
    expect(screen.getByRole('navigation', { name: 'OpenTin OS workspaces' })).toHaveTextContent('Inventory');
    fireEvent.click(screen.getByLabelText('Account: Test owner'));
    expect(screen.getByText('OpenTin staff account')).toBeInTheDocument();
    expect(screen.queryByText('os-user-fictional-id@opentin.ca')).not.toBeInTheDocument();
  });
  it('offers Accounting only from a verified same-origin permitted workspace destination', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url) => url === '/api/workspace'
      ? { ok: true, status: 200, json: async () => ({ capabilities: { accounting: true }, modules: [{ id: 'accounting', available: true, url: `${window.location.origin}/#accounting` }] }) }
      : { ok: false, status: 503, json: async () => ({ detail: 'Test unavailable' }) }));
    render(<App {...granted} currentUser={{ display_name: 'Test owner' }} />);
    expect(await screen.findByRole('link', { name: 'Accounting' })).toHaveAttribute('href', '/#accounting');
  });

  it('does not expose an accounting link for staff or a foreign destination', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url) => url === '/api/workspace'
      ? { ok: true, status: 200, json: async () => ({ capabilities: { accounting: true }, modules: [{ id: 'accounting', available: true, url: 'https://foreign.example.test/#accounting' }] }) }
      : { ok: false, status: 503, json: async () => ({ detail: 'Test unavailable' }) }));
    render(<App {...granted} currentUser={{ display_name: 'Test staff' }} />);
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/workspace', { cache: 'no-store' }));
    expect(screen.queryByRole('link', { name: 'Accounting' })).not.toBeInTheDocument();
  });

});
