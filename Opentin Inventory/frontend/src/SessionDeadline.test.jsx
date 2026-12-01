import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => vi.stubEnv('VITE_OPENTIN_OS_MODE', 'true'));
import AuthGate, { SESSION_CHECK_TIMEOUT_MS } from './AuthGate';
import { authNavigation } from './api';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });
function ready() { return { ok: true, status: 200, json: async () => ({ authenticated: true, inventoryCapabilitiesVersion: 1, inventoryCapabilities: { inventoryRead: true, inventoryCatalogWrite: false, inventoryStockWrite: false, inventoryExport: false, inventoryAdmin: false, inventoryFinanceRead: false }, user: { id: 1 } }) }; }

describe('session check deadline', () => {
  it('recovers from a stalled check and ignores its late success after reconnecting', async () => {
    vi.useFakeTimers();
    const requests = [];
    vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve) => requests.push(resolve))));
    const replace = vi.spyOn(authNavigation, 'replace').mockImplementation(() => {});
    render(<AuthGate><p>Verified workspace</p></AuthGate>);
    expect(screen.getByRole('status')).toHaveTextContent('Opening Inventory');
    await act(async () => vi.advanceTimersByTimeAsync(SESSION_CHECK_TIMEOUT_MS));
    expect(screen.getByRole('alert')).toHaveTextContent('Checking your session took too long');
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
    expect(screen.queryByLabelText(/password/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    expect(fetch).toHaveBeenCalledTimes(2);
    await act(async () => requests[0](ready()));
    expect(screen.queryByText('Verified workspace')).not.toBeInTheDocument();
    await act(async () => requests[1](ready()));
    expect(screen.getByText('Verified workspace')).toBeInTheDocument();
    expect(replace).not.toHaveBeenCalled();
  });

  it('also bounds a session response whose JSON body never finishes', async () => {
    vi.useFakeTimers();
    let finishBody;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, json: () => new Promise((resolve) => { finishBody = resolve; }) }));
    render(<AuthGate><p>Verified workspace</p></AuthGate>);
    await act(async () => {});
    await act(async () => vi.advanceTimersByTimeAsync(SESSION_CHECK_TIMEOUT_MS));
    expect(screen.getByRole('button', { name: 'Reconnect' })).toBeInTheDocument();
    await act(async () => finishBody({ authenticated: true, inventoryCapabilitiesVersion: 1, inventoryCapabilities: { inventoryRead: true, inventoryCatalogWrite: false, inventoryStockWrite: false, inventoryExport: false, inventoryAdmin: false, inventoryFinanceRead: false }, user: { id: 1 } }));
    expect(screen.queryByText('Verified workspace')).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });
});
