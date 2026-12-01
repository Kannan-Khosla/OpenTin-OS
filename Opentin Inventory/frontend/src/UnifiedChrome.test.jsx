import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  vi.stubEnv('VITE_OPENTIN_OS_MODE', 'true');
  vi.stubEnv('BASE_URL', '/inventory/');
});

import App from './App.jsx';
const ownerClaims = { inventoryCapabilitiesVersion: 1, inventoryCapabilities: { inventoryRead: true, inventoryCatalogWrite: true, inventoryStockWrite: true, inventoryExport: true, inventoryAdmin: true, inventoryFinanceRead: true } };

function mockWorkspace({ capabilities = { accounting: true }, modules = [{ id: 'accounting', available: true, url: '/#accounting' }] } = {}) {
  vi.stubGlobal('fetch', vi.fn(async (url) => url === '/api/workspace'
    ? { ok: true, status: 200, json: async () => ({ capabilities, modules }) }
    : { ok: false, status: 503, json: async () => ({ detail: 'Synthetic unavailable response' }) }));
}

beforeEach(() => {
  window.history.replaceState({}, '', '/inventory/#/orders/open');
  mockWorkspace();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
afterAll(() => vi.unstubAllEnvs());

describe('OpenTin OS Inventory chrome', () => {
  it('uses one branded sidebar and the shared applications row without a second workspace menu', async () => {
    render(<App {...ownerClaims} currentUser={{ display_name: 'Synthetic owner' }} />);
    const sidebar = screen.getByRole('complementary', { name: 'Application navigation' });
    expect(screen.getAllByRole('complementary')).toHaveLength(1);
    expect(sidebar.closest('.app-shell')).toHaveClass('opentin-os', 'os-inventory');
    expect(within(sidebar).queryByRole('navigation', { name: 'Module navigation' })).not.toBeInTheDocument();
    expect(within(sidebar).getByRole('navigation', { name: 'Main navigation' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Minute Book' })).toHaveAttribute('href', '/');
    expect(await screen.findByRole('link', { name: 'Accounting' })).toHaveAttribute('href', '/#accounting');
    expect(screen.queryByRole('combobox', { name: 'Jump to workspace' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('OpenTin OS workspaces', { selector: 'summary' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Current location')).toHaveTextContent('OpenTin OSInventory');
  });

  it('retains every Inventory navigation group and the active order destination', async () => {
    render(<App {...ownerClaims} />);
    const nav = screen.getByRole('navigation', { name: 'Main navigation' });
    for (const name of ['Command', 'Commerce', 'Warehouse', 'Intelligence', 'System']) {
      expect(within(nav).getByRole('heading', { name })).toBeInTheDocument();
    }
    expect(within(nav).getByRole('link', { name: 'Open Orders' })).toHaveAttribute('aria-current', 'page');
    for (const name of ['Items', 'Locations', 'Receiving', 'Scanner', 'Cycle Count', 'Routes', 'Insights', 'Reports', 'Settings']) {
      expect(within(nav).getByRole('link', { name })).toHaveAttribute('href');
    }
    fireEvent.click(within(nav).getByRole('button', { name: 'Inventory' }));
    expect(within(nav).getByRole('link', { name: 'All Inventory' })).toHaveAttribute('href', '#/inventory/all');
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/workspace', { cache: 'no-store' }));
    expect(fetch.mock.calls.every(([, options]) => !options?.method || options.method === 'GET')).toBe(true);
  });

  it('preserves the navigation drawer Escape and return control semantics', () => {
    render(<App {...ownerClaims} />);
    const open = screen.getByRole('button', { name: 'Open navigation' });
    fireEvent.click(open);
    expect(open).toHaveAttribute('aria-expanded', 'true');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(open).toHaveAttribute('aria-expanded', 'false');
  });

  it('preserves the account, warehouse and order notification controls', () => {
    const logout = vi.fn();
    render(<App {...ownerClaims} currentUser={{ display_name: 'Synthetic owner' }} onLogout={logout} />);
    expect(screen.getByLabelText('Current warehouse: Main Warehouse')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Order notifications, no unread orders' }));
    expect(screen.getByRole('region', { name: 'Order notification history' })).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Account: Synthetic owner'));
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(logout).toHaveBeenCalledOnce();
  });

  it('stops trapping Tab when an open mobile drawer becomes a desktop sidebar', () => {
    render(<App {...ownerClaims} />);
    const opener = screen.getByRole('button', { name: 'Open navigation' });
    fireEvent.click(opener);
    const sidebar = screen.getByRole('complementary', { name: 'Application navigation' });
    const close = within(sidebar).getByRole('button', { name: 'Close navigation' });
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([{ width: 40, height: 40 }]);
    opener.focus();
    expect(fireEvent.keyDown(document, { key: 'Tab' })).toBe(false);
    vi.spyOn(close, 'getClientRects').mockReturnValue([]);
    opener.focus();
    expect(fireEvent.keyDown(document, { key: 'Tab' })).toBe(true);
  });

  it('distinguishes a pending or failed access check from a denied accounting capability', async () => {
    let resolveWorkspace;
    const pending = new Promise((resolve) => { resolveWorkspace = resolve; });
    vi.stubGlobal('fetch', vi.fn((url) => url === '/api/workspace' ? pending : Promise.resolve({ ok: false, status: 503, json: async () => ({}) })));
    render(<App {...ownerClaims} />);
    expect(screen.getByText('Checking accounting access…')).toBeInTheDocument();
    expect(screen.queryByText('Accounting is unavailable for this account.')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Accounting' })).not.toBeInTheDocument();
    resolveWorkspace({ ok: false, status: 503 });
    expect(await screen.findByText('Unable to check accounting access.')).toBeInTheDocument();
    expect(screen.queryByText('Accounting is unavailable for this account.')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Accounting' })).not.toBeInTheDocument();
  });

  it.each([
    { capabilities: { accounting: false }, modules: [{ id: 'accounting', available: true, url: '/#accounting' }] },
    { capabilities: { accounting: true }, modules: [{ id: 'accounting', available: false, url: '/#accounting' }] },
    { capabilities: { accounting: true }, modules: [{ id: 'accounting', available: true, url: 'https://foreign.invalid/#accounting' }] },
    { capabilities: { accounting: true }, modules: [{ id: 'accounting', available: true, url: '/?other=1#accounting' }] },
  ])('does not turn an unapproved accounting destination into a link: %j', async (workspace) => {
    mockWorkspace(workspace);
    render(<App {...ownerClaims} />);
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/workspace', { cache: 'no-store' }));
    expect(await screen.findByText(workspace.capabilities.accounting === false ? 'Accounting is unavailable for this account.' : 'Accounting is temporarily unavailable.')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Accounting' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Minute Book' })).toHaveAttribute('href', '/');
  });
});
