import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => vi.stubEnv('VITE_OPENTIN_OS_MODE', 'true'));
import AuthGate from './AuthGate.jsx';
import App from './App.jsx';
import { authNavigation } from './api.js';
import { cataloguePayload } from './inventoryCapabilities.js';

const read = { inventoryRead: true, inventoryCatalogWrite: false, inventoryStockWrite: false, inventoryExport: false, inventoryAdmin: false, inventoryFinanceRead: false };
const claims = (capabilities = read) => ({ inventoryCapabilitiesVersion: 1, inventoryCapabilities: capabilities });
const item = { id: 1, SKU: 'C-001', Barcode: 'C001', Description: 'Invented capability item', Category: 'Fixture', 'Sales Price': 0, 'Recommended Retail Price': 0, 'In Stock': 0, Allocated: 0, active: true };
const reply = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
function Probe({ inventoryCapabilities, inventoryCapabilitiesVersion }) {
  return <output aria-label="granted capabilities">{JSON.stringify({ inventoryCapabilities, inventoryCapabilitiesVersion })}</output>;
}
function setupFetch(overrides = {}) {
  vi.stubGlobal('fetch', vi.fn(async (input, init = {}) => {
    const url = new URL(String(input), window.location.origin);
    const path = url.pathname.replace(/^\/inventory/, '');
    if (overrides[path]) return overrides[path](init, url);
    if (path === '/api/workspace') return reply({ capabilities: { accounting: false }, modules: [] });
    if (path === '/api/items') return reply({ items: [item], total: 1, page: 1, page_size: 20, total_pages: 1 });
    if (path === '/api/items/1') return reply(item);
    if (path === '/api/items/1/detail') return reply({ item: { id: 1, sku: item.SKU, description: item.Description, sales_price: 0, in_stock: 0, allocated: 0, sellable: 0, active: true }, stock_by_location: [], quick_stats: {} });
    if (path === '/api/locations') return reply({ locations: [{ id: 1, warehouse: 'Main Warehouse', code: 'C-RACK', name: 'Invented rack', isActive: true }] });
    return reply({ items: [], rows: [], groups: [], events: [], orders: [], counts: [], receipts: [], routes: [], allocations: [], picks: [], fulfillments: [], views: [], issues: [], facets: { categories: [], brands: [] }, total: 0, environment: 'development' });
  }));
}
function mount(capabilities = read, hash = '') {
  window.history.replaceState({}, '', `/inventory/${hash}`);
  return render(<App currentUser={{ display_name: 'Invented staff' }} {...claims(capabilities)} />);
}
const requestedPaths = () => fetch.mock.calls.map(([url]) => new URL(String(url), window.location.origin).pathname);

beforeEach(() => { setupFetch(); vi.spyOn(authNavigation, 'replace').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });
afterAll(() => vi.unstubAllEnvs());

describe('reviewed capability caller closure', () => {
  const all = Object.fromEntries(Object.keys(read).map((key) => [key, true]));
  const numbers = ['Recommended Retail Price', 'Sales Price', 'Unit Cost', 'Weight', 'Default Econ Order', 'Default Lead Time Days', 'Par Level'];
  const existing = { ...item, 'Unit Cost': 5.25, 'Sales Price': 7.5, 'Par Level': 7.5, 'Default Econ Order': 8 };

  it('keeps read-only allocation browsing free of the top FIFO mutation', async () => {
    mount(read, '#/orders/allocate');
    await screen.findByRole('heading', { name: 'Allocate Orders', exact: true });
    expect(screen.queryByRole('button', { name: 'Run FIFO Allocation' })).not.toBeInTheDocument();
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toEqual([]);
  });
  it('preserves granted FIFO and removes it when the current stock grant ends', async () => {
    const user = userEvent.setup();
    const view = mount({ ...read, inventoryStockWrite: true }, '#/orders/allocate');
    const button = await screen.findByRole('button', { name: 'Run FIFO Allocation' });
    await waitFor(() => expect(button).not.toBeDisabled());
    await user.click(button);
    expect(fetch.mock.calls.some(([url, init]) => String(url).includes('/allocations/auto/commit') && init?.method === 'POST')).toBe(true);
    view.rerender(<App {...claims(read)} />);
    expect(screen.queryByRole('button', { name: 'Run FIFO Allocation' })).not.toBeInTheDocument();
    fetch.mockClear();
    fireEvent.click(button);
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toEqual([]);
  });
  it('lets the granted stock writer submit the actual FIFO action', async () => {
    mount({ ...read, inventoryStockWrite: true }, '#/orders/allocate');
    const button = await screen.findByRole('button', { name: 'Run FIFO Allocation' });
    await waitFor(() => expect(button).not.toBeDisabled());
    await userEvent.setup().click(button);
    expect(fetch.mock.calls.some(([url, init]) => String(url).includes('/allocations/auto/commit') && init?.method === 'POST')).toBe(true);
  });

  it.each([true, false])('saves an unrelated drawer edit with unknown cost and public0 (finance=%s)', async (finance) => {
    let saved;
    setupFetch({
      '/api/items/1': (init) => { if (init.method === 'PATCH') saved = JSON.parse(init.body); return reply(item); },
      '/api/items/1/detail': () => reply({ item: { id: 1, sku: item.SKU, barcode: item.Barcode, description: item.Description, unit_cost: null, sales_price: 0, in_stock: 0, allocated: 0, sellable: 0, active: true }, stock_by_location: [], quick_stats: {} }),
    });
    const user = userEvent.setup();
    mount({ ...read, inventoryCatalogWrite: true, inventoryFinanceRead: finance }, '#items');
    await user.click(await screen.findByRole('button', { name: /C-001\s*C001/ }));
    const dialog = screen.getByRole('dialog', { name: 'Item detail' });
    await user.click(within(dialog).getByRole('button', { name: 'edit', exact: true }));
    await user.type(within(dialog).getByLabelText('brand'), ' revised');
    await user.click(within(dialog).getByRole('button', { name: 'Save Metadata' }));
    await waitFor(() => expect(saved).toBeDefined());
    if (finance) expect(saved['Unit Cost']).toBeNull();
    else expect(saved).not.toHaveProperty('Unit Cost');
    expect(saved['Sales Price']).toBe(0);
  });

  it.each(['edit', 'clone', 'new'])('preserves all seven deliberate nullable clears in the full %s DTO', async (mode) => {
    let saved;
    setupFetch({
      '/api/items': (init) => { if (init.method === 'POST') { saved = JSON.parse(init.body); return reply({ ...existing, id: 2 }); } return reply({ items: [existing], total: 1 }); },
      '/api/items/1': (init) => { if (init.method === 'PATCH') saved = JSON.parse(init.body); return reply(existing); },
    });
    const user = userEvent.setup();
    mount({ ...read, inventoryCatalogWrite: true, inventoryFinanceRead: true }, mode === 'new' ? '#/items/new' : '#/items/1');
    await screen.findByLabelText('SKU');
    if (mode === 'new') await user.type(screen.getByLabelText('SKU'), 'C-NEW');
    for (const field of numbers) await user.clear(screen.getByLabelText(field));
    await user.click(screen.getByRole('button', { name: mode === 'clone' ? 'Clone' : 'Save Changes', exact: true }));
    await waitFor(() => expect(saved).toBeDefined());
    expect(Object.fromEntries(numbers.map((field) => [field, saved[field]]))).toEqual(Object.fromEntries(numbers.map((field) => [field, null])));
    expect(saved).not.toHaveProperty('In Stock');
    if (mode !== 'edit') expect(saved.SKU).toBe(mode === 'clone' ? 'C-001-COPY' : 'C-NEW');
  });

  it('keeps full-editor numeric0, nullable Par and typed precision distinct', async () => {
    let saved;
    const zero = { ...existing, ...Object.fromEntries(numbers.map((field) => [field, 0])), 'Par Level': null };
    setupFetch({ '/api/items/1': (init) => { if (init.method === 'PATCH') saved = JSON.parse(init.body); return reply(zero); } });
    const user = userEvent.setup();
    mount({ ...read, inventoryCatalogWrite: true, inventoryFinanceRead: true }, '#/items/1');
    expect(await screen.findByLabelText('Par Level')).toHaveValue('');
    for (const field of numbers.filter((key) => key !== 'Par Level')) expect(screen.getByLabelText(field)).toHaveValue('0');
    await user.type(screen.getByLabelText('Par Level'), '7.125');
    expect(screen.getByLabelText('Par Level')).toHaveValue('7.125');
    await user.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(saved).toBeDefined());
    expect(Number(saved['Par Level'])).toBe(7.125);
    for (const field of numbers.filter((key) => key !== 'Par Level')) expect(saved[field]).toBe(0);
  });

  it.each([[0, 0, false, 0, 0], [7.5, 8, true, null, null]])('preserves dedicated Par/Econ zero or explicit clear (%s,%s)', async (par, econ, clear, expectedPar, expectedEcon) => {
    let saved;
    const row = { ...existing, 'Par Level': par, 'Default Econ Order': econ };
    setupFetch({
      '/api/items': () => reply({ items: [row], total: 1, page: 1, page_size: 20, total_pages: 1 }),
      '/api/items/1': (init) => { if (init.method === 'PATCH') saved = JSON.parse(init.body); return reply(row); },
    });
    const user = userEvent.setup();
    mount({ ...read, inventoryCatalogWrite: true }, '#/inventory/par-level');
    await screen.findByText(item.SKU);
    await user.click(screen.getByRole('button', { name: 'Open inventory actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Edit Par Level' }));
    const dialog = screen.getByRole('dialog', { name: 'Edit par level' });
    expect(within(dialog).getByLabelText('Par Level')).toHaveValue(String(par));
    expect(within(dialog).getByLabelText('Default Econ Order')).toHaveValue(String(econ));
    if (clear) for (const field of ['Par Level', 'Default Econ Order']) await user.clear(within(dialog).getByLabelText(field));
    await user.click(within(dialog).getByRole('button', { name: 'Save Par Level' }));
    await waitFor(() => expect(saved).toBeDefined());
    expect(saved['Par Level']).toBe(expectedPar);
    expect(saved['Default Econ Order']).toBe(expectedEcon);
    expect(saved).not.toHaveProperty('Unit Cost');
  });
  it('normalizes only present nullable catalogue numbers and leaves omitted bulk fields/public0 intact', () => {
    expect(cataloguePayload({ Brand: 'Revised' }, all)).toEqual({ Brand: 'Revised' });
    expect(cataloguePayload({ 'Sales Price': 0, 'Par Level': '', Weight: 7.125, 'Unit Cost': '' }, read)).toEqual({ 'Sales Price': 0, 'Par Level': null, Weight: 7.125 });
    expect(cataloguePayload({ 'Default Lead Time Days': 0 }, all)).toEqual({ 'Default Lead Time Days': 0 });
  });

  it.each([false, true])('cancels a post-header private body across actual AuthGate logout (later cursor=%s)', async (later) => {
    let finishBody, signal, calls = 0;
    setupFetch({
      '/api/auth/me': () => reply({ authenticated: true, user: { display_name: 'Invented R1 owner' }, ...claims(all) }),
      '/api/integrations/woocommerce/webhooks/events': (init) => {
        calls += 1;
        if (later && calls === 1) return reply({ events: [], has_more: false, next_after_id: 0 });
        if (!finishBody) { signal = init.signal; return { ok: true, status: 200, json: () => new Promise((resolve) => { finishBody = resolve; }) }; }
        return reply({ events: [], has_more: false, next_after_id: 2 });
      },
    });
    window.history.replaceState({}, '', '/inventory/#inventory-overview');
    render(<AuthGate><App /></AuthGate>);
    await screen.findByRole('heading', { level: 1, name: 'Inventory Overview' });
    if (later) { await waitFor(() => expect(calls).toBe(1)); await act(async () => {}); fireEvent.focus(window); }
    await waitFor(() => expect(finishBody).toBeTypeOf('function'));
    const user = userEvent.setup();
    await user.click(screen.getByLabelText('Account: Invented R1 owner'));
    await user.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(authNavigation.replace).toHaveBeenCalled());
    expect(screen.queryByRole('heading', { level: 1, name: 'Inventory Overview' })).not.toBeInTheDocument();
    fetch.mockClear();
    await act(async () => finishBody({ events: [{ id: 1 }], has_more: true, next_after_id: 1 }));
    await act(async () => {});
    expect(requestedPaths().filter((path) => path.includes('/webhooks/events'))).toEqual([]);
    expect(signal?.aborted).toBe(true);
  });
  it('cancels an old private body when grants change while allowing a fresh granted generation', async () => {
    let finishBody, signal;
    setupFetch({ '/api/integrations/woocommerce/webhooks/events': (init) => {
      if (!finishBody) { signal = init.signal; return { ok: true, status: 200, json: () => new Promise((resolve) => { finishBody = resolve; }) }; }
      return reply({ events: [], has_more: false, next_after_id: 2 });
    } });
    const view = mount(all, '#inventory-overview');
    await waitFor(() => expect(finishBody).toBeTypeOf('function'));
    view.rerender(<App {...claims(read)} />);
    fetch.mockClear();
    await act(async () => finishBody({ events: [{ id: 1 }], has_more: true, next_after_id: 1 }));
    await act(async () => {});
    expect(requestedPaths().filter((path) => path.includes('/webhooks/events'))).toEqual([]);
    expect(signal?.aborted).toBe(true);
    view.rerender(<App {...claims(all)} />);
    await waitFor(() => expect(requestedPaths().some((path) => path.includes('/webhooks/events'))).toBe(true));
  });
  it('continues legitimate initial and subsequent webhook pages in one active generation', async () => {
    const queries = [];
    setupFetch({ '/api/integrations/woocommerce/webhooks/events': (init, url) => {
      queries.push(url.search);
      return reply({ events: [{ id: queries.length }], has_more: queries.length < 3, next_after_id: queries.length });
    } });
    mount(all, '#inventory-overview');
    await waitFor(() => expect(queries).toHaveLength(3));
    expect(queries[0]).toContain('initialize=true');
    expect(queries[1]).toContain('after_id=1');
    expect(queries[2]).toContain('after_id=2');
  });
  it('does not continue an old webhook generation after a pending refresh completes', async () => {
    let finishRefresh, holdRefresh = false, pages = 0;
    setupFetch({
      '/api/orders/open': () => holdRefresh ? { ok: true, status: 200, json: () => new Promise((resolve) => { finishRefresh = resolve; }) } : reply({ orders: [], total: 0 }),
      '/api/integrations/woocommerce/webhooks/events': () => { pages += 1; return reply({ events: pages === 1 ? [] : [{ id: 1 }], has_more: pages > 1, next_after_id: pages - 1 }); },
    });
    const view = mount(all, '#/orders/open');
    await waitFor(() => expect(pages).toBe(1));
    await act(async () => {});
    holdRefresh = true;
    fireEvent.focus(window);
    await waitFor(() => expect(finishRefresh).toBeTypeOf('function'));
    view.unmount();
    fetch.mockClear();
    await act(async () => finishRefresh({ orders: [], total: 0 }));
    await act(async () => {});
    expect(requestedPaths().filter((path) => path.includes('/webhooks/events'))).toEqual([]);
  });

  it.each(['all', 'by-location', 'low-stock', 'expiring', 'par-level', 'movements'])('offers only permitted shared Inventory sorts in %s', async (view) => {
    mount(read, `#/inventory/${view}`);
    const sort = await screen.findByLabelText('Sort By');
    expect(within(sort).queryByRole('option', { name: 'Unit cost', exact: true })).not.toBeInTheDocument();
    const user = userEvent.setup();
    await user.selectOptions(sort, 'description');
    await waitFor(() => expect(window.location.hash).toContain('sort_by=description'));
    expect(screen.queryByRole('heading', { name: 'Access unavailable' })).not.toBeInTheDocument();
    expect(fetch.mock.calls.some(([url]) => new URL(String(url), window.location.origin).searchParams.get('sort_by') === 'unit_cost')).toBe(false);
  });
  it('preserves the finance sort choice and fails closed on a nonfinance direct link', async () => {
    const view = mount({ ...read, inventoryFinanceRead: true }, '#/inventory/all');
    const sort = await screen.findByLabelText('Sort By');
    expect(within(sort).getByRole('option', { name: 'Unit cost', exact: true })).toBeInTheDocument();
    await userEvent.setup().selectOptions(sort, 'unit_cost');
    await waitFor(() => expect(window.location.hash).toContain('sort_by=unit_cost'));
    view.rerender(<App {...claims(read)} />);
    expect(await screen.findByRole('heading', { name: 'Access unavailable' })).toBeInTheDocument();
  });
});

describe('the shared Inventory claims boundary', () => {
  it('passes the exact top-level claims into the actual child without deriving user.role permissions', async () => {
    const caps = { ...read, inventoryAdmin: true };
    setupFetch({ '/api/auth/me': () => reply({ authenticated: true, user: { role: 'owner' }, ...claims(caps) }) });
    render(<AuthGate><Probe /></AuthGate>);
    expect(JSON.parse((await screen.findByLabelText('granted capabilities')).textContent)).toEqual(claims(caps));
  });
  it.each([
    {}, { inventoryCapabilitiesVersion: 2, inventoryCapabilities: read },
    { inventoryCapabilitiesVersion: '1', inventoryCapabilities: read },
    claims({ ...read, inventoryAdmin: 1 }), claims({ ...read, extra: false }),
    claims(Object.fromEntries(Object.entries(read).filter(([key]) => key !== 'inventoryAdmin'))),
    claims(null), claims([]),
  ])('fails closed on malformed authenticated OS claims %#', async (invalid) => {
    setupFetch({ '/api/auth/me': () => reply({ authenticated: true, user: { role: 'owner' }, ...invalid }) });
    render(<AuthGate><Probe /></AuthGate>);
    expect(await screen.findByRole('alert')).toHaveTextContent(/access|permissions|capabilities/i);
    expect(screen.queryByLabelText('granted capabilities')).not.toBeInTheDocument();
    expect(authNavigation.replace).not.toHaveBeenCalled();
  });
});

describe('granted navigation and request closure', () => {
  it('defaults operational users into Inventory Overview without financial requests or totals', async () => {
    mount();
    expect(await screen.findByRole('heading', { level: 1, name: 'Inventory Overview' })).toBeInTheDocument();
    await waitFor(() => expect(requestedPaths()).toContain('/inventory/api/dashboard'));
    expect(requestedPaths().some((path) => /business-dashboard|insights|\/reports|import-jobs/.test(path))).toBe(false);
    expect(screen.queryByText('Inventory Value')).not.toBeInTheDocument();
    expect(screen.queryByText('Damage/Loss')).not.toBeInTheDocument();
    const nav = screen.getByRole('navigation', { name: 'Main navigation' });
    expect(within(nav).queryByRole('link', { name: 'Dashboard', exact: true })).not.toBeInTheDocument();
    expect(within(nav).queryByRole('link', { name: 'Insights' })).not.toBeInTheDocument();
    expect(within(nav).queryByRole('link', { name: 'Reports' })).not.toBeInTheDocument();
  });
  it.each(['#dashboard', '#/insights/overview', '#/reports/inventory/inventory-export', '#/items/new', '#/items/import'])('denies %s before mounting or requesting the view', async (hash) => {
    mount(read, hash);
    expect(await screen.findByRole('heading', { name: 'Access unavailable' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Inventory Overview' })).toHaveAttribute('href', '#inventory-overview');
    await act(async () => {});
    expect(requestedPaths().some((path) => /business-dashboard|insights|\/reports|items\/import/.test(path))).toBe(false);
    expect(screen.queryByRole('button', { name: 'Save Changes' })).not.toBeInTheDocument();
  });
  it.each(['', '?search=C-001&brand=Fixture'])('keeps Commodities compatible with Items, query%s and Categories', async (query) => {
    mount(read, '#/items/commodities' + query);
    expect(await screen.findByRole('heading', { name: 'Item catalog' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Commodities' })).not.toBeInTheDocument();
    expect(window.location.hash).toBe('#items' + query);
    act(() => { window.location.hash = '#/items/categories'; window.dispatchEvent(new Event('hashchange')); });
    expect(await screen.findByRole('heading', { name: 'Categories' })).toBeInTheDocument();
  });
  it('keeps catalogue mutation, stock mutation and export controls independent', async () => {
    const view = mount({ ...read, inventoryExport: true }, '#/inventory/all');
    await screen.findByText(item.SKU);
    expect(screen.queryByRole('button', { name: 'Bulk Edit', exact: true })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Update Stock', exact: true })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open inventory actions' }));
    expect(screen.queryByRole('menuitem', { name: 'Edit Product Info' })).not.toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Edit Current Stock' })).not.toBeInTheDocument();
    view.unmount();
    mount({ ...read, inventoryStockWrite: true }, '#/inventory/all');
    await screen.findByText(item.SKU);
    fireEvent.click(screen.getByRole('button', { name: 'Open inventory actions' }));
    expect(screen.getByRole('menuitem', { name: 'Edit Current Stock' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Edit Product Info' })).not.toBeInTheDocument();
    expect(screen.queryByText('Unit Cost', { exact: true })).not.toBeInTheDocument();
    expect(screen.queryByText('Value', { exact: true })).not.toBeInTheDocument();
  });
  it('omits unknown private cost on a permitted product edit and preserves public price zero', async () => {
    let saved;
    setupFetch({ '/api/items/1': (init) => {
      if (init.method === 'PATCH') saved = JSON.parse(init.body);
      return reply(item);
    } });
    const user = userEvent.setup();
    mount({ ...read, inventoryCatalogWrite: true }, '#/inventory/all');
    await screen.findByText(item.SKU);
    await user.click(screen.getByRole('button', { name: 'Open inventory actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Edit Product Info' }));
    const dialog = screen.getByRole('dialog', { name: 'Edit product info' });
    expect(within(dialog).queryByLabelText('Unit Cost')).not.toBeInTheDocument();
    expect(within(dialog).getByLabelText('Sales Price')).toHaveValue('0');
    await user.clear(within(dialog).getByLabelText('Brand'));
    await user.type(within(dialog).getByLabelText('Brand'), 'Invented brand');
    await user.click(within(dialog).getByRole('button', { name: 'Save Product Info' }));
    await waitFor(() => expect(saved?.Brand).toBe('Invented brand'));
    expect(saved).not.toHaveProperty('Unit Cost');
    expect(Number(saved['Sales Price'])).toBe(0);
  });
  it.each([[0, false, 0], [7.5, false, 7.5], [7.5, true, null]])('keeps optional Par Level %s distinct from a deliberate blank (%s)', async (parLevel, clear, expected) => {
    let saved;
    const existing = { ...item, 'Par Level': parLevel };
    setupFetch({
      '/api/items': () => reply({ items: [existing], total: 1, page: 1, page_size: 20, total_pages: 1 }),
      '/api/items/1': (init) => { if (init.method === 'PATCH') saved = JSON.parse(init.body); return reply(existing); },
    });
    const user = userEvent.setup();
    mount({ ...read, inventoryCatalogWrite: true }, '#/inventory/all');
    await screen.findByText(item.SKU);
    await user.click(screen.getByRole('button', { name: 'Open inventory actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Edit Product Info' }));
    const dialog = screen.getByRole('dialog', { name: 'Edit product info' });
    const par = within(dialog).getByLabelText('Par Level');
    expect(par).toHaveValue(String(parLevel));
    if (clear) await user.clear(par);
    await user.click(within(dialog).getByRole('button', { name: 'Save Product Info' }));
    await waitFor(() => expect(saved).toBeDefined());
    expect(saved['Par Level']).toBe(expected);
    expect(saved).not.toHaveProperty('Unit Cost');
    expect(Number(saved['Sales Price'])).toBe(0);
  });
  it.each(['Unit Cost', 'Sales Price'])('uses the nullable catalogue DTO for a deliberately cleared %s', async (field) => {
    let saved;
    const existing = { ...item, 'Unit Cost': 4.25, 'Sales Price': 7.5, 'Par Level': 0 };
    setupFetch({
      '/api/items': () => reply({ items: [existing], total: 1, page: 1, page_size: 20, total_pages: 1 }),
      '/api/items/1': (init) => { if (init.method === 'PATCH') saved = JSON.parse(init.body); return reply(existing); },
    });
    const user = userEvent.setup();
    mount({ ...read, inventoryCatalogWrite: true, inventoryFinanceRead: true }, '#/inventory/all');
    await screen.findByText(item.SKU);
    await user.click(screen.getByRole('button', { name: 'Open inventory actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Edit Product Info' }));
    const dialog = screen.getByRole('dialog', { name: 'Edit product info' });
    await user.clear(within(dialog).getByLabelText(field));
    await user.click(within(dialog).getByRole('button', { name: 'Save Product Info' }));
    await waitFor(() => expect(saved).toBeDefined());
    expect(saved[field]).toBeNull();
    expect(saved['Par Level']).toBe(0);
  });
  it('offers warehouse receiving with a blank explicit new-cost input', async () => {
    mount({ ...read, inventoryStockWrite: true }, '#/receiving/direct');
    expect(await screen.findByLabelText('Line 1 unit cost')).toHaveValue('');
    expect(screen.getByRole('button', { name: /Preview Receiving/i })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Add item/i })).not.toBeInTheDocument();
  });
  it.each([5.25, 0])('submits explicitly entered warehouse cost %s without copying historical item cost', async (enteredCost) => {
    let submitted;
    setupFetch({
      '/api/items/search': () => reply({ items: [{ id: 1, sku: 'C-001', barcode: 'C001', description: item.Description, unit_cost: 9999.99 }] }),
      '/api/receipts/direct/preview': (init) => { submitted = JSON.parse(init.body); return reply({ invalid_lines: enteredCost === 0 ? 1 : 0, valid_lines: enteredCost === 0 ? 0 : 1, total_lines: 1, total_quantity: 2, preview_lines: [], errors: enteredCost === 0 ? ['Unit Cost is missing. Enter the current cost before receiving this item.'] : [], warnings: [] }); },
    });
    const user = userEvent.setup();
    mount({ ...read, inventoryStockWrite: true }, '#/receiving/direct');
    const lookup = await screen.findByLabelText('Line 1 SKU or barcode');
    await user.type(lookup, 'C-001');
    await user.click(await screen.findByRole('option', { name: /C-001/ }));
    expect(screen.getByLabelText('Line 1 unit cost')).toHaveValue('');
    await user.selectOptions(screen.getByLabelText('Line 1 inventory location'), 'C-RACK');
    await user.clear(screen.getByLabelText('Line 1 quantity received'));
    await user.type(screen.getByLabelText('Line 1 quantity received'), '2');
    await user.type(screen.getByLabelText('Line 1 unit cost'), String(enteredCost));
    await user.click(screen.getByRole('button', { name: 'Preview Receiving' }));
    await waitFor(() => expect(submitted?.lines[0].unit_cost).toBe(enteredCost));
    expect(submitted.lines[0].item_id).toBe(1);
    expect(submitted.lines[0].quantity_received).toBe(2);
    expect(JSON.stringify(submitted)).not.toContain('9999.99');
    if (enteredCost === 0) expect(screen.getByRole('button', { name: 'Commit Receiving' })).toBeDisabled();
  });
  it('keeps the read-only catalogue usable without editing, private history, cost columns or financial exports', async () => {
    const user = userEvent.setup();
    mount(read, '#items');
    await screen.findByText(item.SKU);
    expect(screen.queryByRole('link', { name: 'Add item' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Import items' })).not.toBeInTheDocument();
    await user.click(screen.getByText('More', { exact: false, selector: 'summary' }));
    expect(screen.queryByRole('link', { name: /Import history/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /C-001\s*C001/ }));
    const dialog = screen.getByRole('dialog', { name: 'Item detail' });
    expect(within(dialog).queryByRole('button', { name: 'edit', exact: true })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'history', exact: true })).not.toBeInTheDocument();
    expect(within(dialog).getByText('Sales Price')).toBeInTheDocument();
    expect(within(dialog).getByText('$0.00')).toBeInTheDocument();
    expect(within(dialog).queryByText('Unit Cost')).not.toBeInTheDocument();
    expect(requestedPaths().some((path) => /\/history|import-jobs|\/export/.test(path))).toBe(false);
  });
  it('permits operational stock-movement export without stock mutation or finance', async () => {
    mount({ ...read, inventoryExport: true }, '#/inventory/movements');
    expect(await screen.findByRole('button', { name: 'Export CSV' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Bulk Edit', exact: true })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Update Stock', exact: true })).not.toBeInTheDocument();
  });
  it('does not expose catalogue creation or import to a read-only Locations user', async () => {
    mount(read, '#locations');
    await screen.findByText('C-RACK');
    expect(screen.queryByRole('link', { name: 'Add Location' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Import', exact: true })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Export', exact: true })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View C-RACK' })).toBeInTheDocument();
  });
  it('keeps the catalogue editor payload free of unseen cost while preserving public zero prices', async () => {
    let saved;
    setupFetch({ '/api/items/1': (init) => { if (init.method === 'PATCH') saved = JSON.parse(init.body); return reply(item); } });
    const user = userEvent.setup();
    mount({ ...read, inventoryCatalogWrite: true }, '#/items/1');
    await screen.findByLabelText('SKU');
    expect(screen.queryByLabelText('Unit Cost')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(saved).toBeDefined());
    expect(saved).not.toHaveProperty('Unit Cost');
    expect(saved['Sales Price']).toBe(0);
    expect(saved['Recommended Retail Price']).toBe(0);
    expect(saved).not.toHaveProperty('In Stock');
  });
  it.each([
    ['#cycle-count', 'Preview Count'], ['#routes', 'Preview Route'],
    ['#scanner', 'Receiving'], ['#/receiving/history', 'Direct Receiving'],
  ])('keeps read-only operational view %s free of mutation controls', async (hash, deniedControl) => {
    mount(read, hash);
    await act(async () => {});
    expect(screen.queryByRole('button', { name: deniedControl, exact: true })).not.toBeInTheDocument();
    expect(within(document.getElementById('main-content')).queryByRole('link', { name: deniedControl, exact: true })).not.toBeInTheDocument();
    expect(fetch.mock.calls.filter(([, init]) => init?.method && init.method !== 'GET')).toEqual([]);
  });
  it('permits admin-only new configuration without fetching or inventing saved private connection status', async () => {
    mount({ ...read, inventoryAdmin: true }, '#settings');
    expect(await screen.findByLabelText(/Store URL|WooCommerce.*URL|Base URL/i)).toBeInTheDocument();
    expect(screen.queryByText('Not connected', { exact: true })).not.toBeInTheDocument();
    expect(screen.queryByText('Needs connection', { exact: true })).not.toBeInTheDocument();
    expect(requestedPaths().some((path) => /woocommerce\/status|webhooks\/events|sync-runs|writeback|fetch-jobs/.test(path))).toBe(false);
  });
  it('opens a local order from the financial dashboard without reconciling or offering stock mutations', async () => {
    setupFetch({
      '/api/business-dashboard': () => reply({ woocommerce_open_orders: { orders: [{ woo_order_id: 101, local_order_id: 1, woo_order_number: 'C101', woo_status: 'processing', total: 0 }], summary: { open_orders_count: 1 } } }),
      '/api/business-dashboard/woocommerce-open-orders': () => reply({ orders: [{ woo_order_id: 101, local_order_id: 1, woo_order_number: 'C101', woo_status: 'processing', total: 0 }] }),
      '/api/orders/1': () => reply({ id: 1, woo_order_id: 101, woo_order_number: 'C101', lines: [] }),
    });
    mount({ ...read, inventoryFinanceRead: true, inventoryExport: true }, '#dashboard');
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Open live WooCommerce order C101' }));
    await waitFor(() => expect(requestedPaths()).toContain('/inventory/api/orders/1'));
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toEqual([]);
    expect(screen.queryByRole('button', { name: 'Mark processed' })).not.toBeInTheDocument();
  });
  it('moves focus into the drawer once its initial hidden visibility has cleared', async () => {
    const frames = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => { frames.push(callback); return frames.length; });
    mount(read, '#/inventory/all');
    await screen.findByText(item.SKU);
    const opener = screen.getByRole('button', { name: 'Open navigation' });
    const close = within(screen.getByRole('complementary', { name: 'Application navigation' })).getByRole('button', { name: 'Close navigation' });
    const focus = close.focus.bind(close);
    let visible = false;
    vi.spyOn(close, 'focus').mockImplementation(() => { if (visible) focus(); });
    opener.focus();
    fireEvent.click(opener);
    act(() => frames.shift()?.(0));
    expect(opener).toHaveFocus();
    visible = true;
    act(() => frames.shift()?.(16));
    expect(close).toHaveFocus();
  });
  it.each(['close', 'unmount'])('cancels a pending drawer focus handoff on %s', async (action) => {
    const frames = new Map();
    let next = 0;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => { frames.set(++next, callback); return next; });
    const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => frames.delete(id));
    const view = mount(read, '#/inventory/all');
    await screen.findByText(item.SKU);
    const close = within(screen.getByRole('complementary', { name: 'Application navigation' })).getByRole('button', { name: 'Close navigation' });
    vi.spyOn(close, 'focus').mockImplementation(() => {});
    fireEvent.click(screen.getByRole('button', { name: 'Open navigation' }));
    const first = frames.get(1); frames.delete(1);
    act(() => first(0));
    expect(frames.has(2)).toBe(true);
    if (action === 'close') fireEvent.keyDown(document, { key: 'Escape' });
    else view.unmount();
    expect(cancel).toHaveBeenCalledWith(2);
    expect(frames.has(2)).toBe(false);
    close.focus.mockClear();
    fireEvent.transitionEnd(close.closest('.sidebar'));
    const ready = new Event('transitionend', { bubbles: true });
    Object.defineProperty(ready, 'propertyName', { value: 'visibility' });
    fireEvent(close, ready);
    expect(close.focus).not.toHaveBeenCalled();
  });
  it('uses the drawer visibility transition when native focus is still blocked on the second frame', async () => {
    const frames = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => { frames.push(callback); return frames.length; });
    mount(read, '#/inventory/all');
    await screen.findByText(item.SKU);
    const opener = screen.getByRole('button', { name: 'Open navigation' });
    const close = within(screen.getByRole('complementary', { name: 'Application navigation' })).getByRole('button', { name: 'Close navigation' });
    const focus = close.focus.bind(close);
    let visible = false;
    vi.spyOn(close, 'focus').mockImplementation(() => { if (visible) focus(); });
    opener.focus(); fireEvent.click(opener);
    act(() => frames.shift()?.(0));
    act(() => frames.shift()?.(16));
    expect(opener).toHaveFocus();
    visible = true;
    fireEvent.transitionEnd(close.closest('.sidebar'));
    expect(close).toHaveFocus();
  });
  it('waits for the close button visibility transition when its ancestors finish first', async () => {
    const frames = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => { frames.push(callback); return frames.length; });
    mount(read, '#/inventory/all');
    await screen.findByText(item.SKU);
    const opener = screen.getByRole('button', { name: 'Open navigation' });
    const sidebar = screen.getByRole('complementary', { name: 'Application navigation' });
    const close = within(sidebar).getByRole('button', { name: 'Close navigation' });
    const focus = close.focus.bind(close);
    let visible = false;
    vi.spyOn(close, 'focus').mockImplementation(() => { if (visible) focus(); });
    opener.focus(); fireEvent.click(opener);
    act(() => frames.shift()?.(0)); act(() => frames.shift()?.(16));
    fireEvent.transitionEnd(sidebar);
    expect(opener).toHaveFocus();
    visible = true;
    const hover = new Event('transitionend', { bubbles: true });
    Object.defineProperty(hover, 'propertyName', { value: 'color' });
    fireEvent(close, hover);
    expect(opener).toHaveFocus();
    const ready = new Event('transitionend', { bubbles: true });
    Object.defineProperty(ready, 'propertyName', { value: 'visibility' });
    fireEvent(close, ready);
    expect(close).toHaveFocus();
  });
  it('traverses only visible granted drawer controls in both Tab directions', async () => {
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 1);
    mount(read, '#/inventory/all');
    await screen.findByText(item.SKU);
    fireEvent.click(screen.getByRole('button', { name: 'Open navigation' }));
    const sidebar = screen.getByRole('complementary', { name: 'Application navigation' });
    const close = within(sidebar).getByRole('button', { name: 'Close navigation' });
    const links = within(sidebar).getAllByRole('link');
    for (const control of [close, ...links, ...within(sidebar).getAllByRole('button')]) vi.spyOn(control, 'getClientRects').mockReturnValue([{}]);
    links[0].style.visibility = 'hidden';
    close.focus();
    expect(fireEvent.keyDown(document, { key: 'Tab' })).toBe(false);
    expect(within(sidebar).getByRole('button', { name: 'Orders', exact: true })).toHaveFocus();
    expect(fireEvent.keyDown(document, { key: 'Tab', shiftKey: true })).toBe(false);
    expect(close).toHaveFocus();
    expect(fireEvent.keyDown(document, { key: 'Tab', shiftKey: true })).toBe(false);
    expect(links.at(-1)).toHaveFocus();
    expect(fireEvent.keyDown(document, { key: 'Tab' })).toBe(false);
    expect(close).toHaveFocus();
  });
  it('keeps focus on an allowed drawer link when the transition finishes', async () => {
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 1);
    mount(read, '#/inventory/all');
    await screen.findByText(item.SKU);
    fireEvent.click(screen.getByRole('button', { name: 'Open navigation' }));
    const sidebar = screen.getByRole('complementary', { name: 'Application navigation' });
    const link = within(sidebar).getByRole('link', { name: 'Items', exact: true });
    link.focus();
    fireEvent.transitionEnd(sidebar);
    const ready = new Event('transitionend', { bubbles: true });
    Object.defineProperty(ready, 'propertyName', { value: 'visibility' });
    fireEvent(within(sidebar).getByRole('button', { name: 'Close navigation' }), ready);
    expect(link).toHaveFocus();
  });
  it('stops private global polling when the current granted capabilities become operational only', async () => {
    vi.useFakeTimers();
    const view = mount({ ...read, inventoryFinanceRead: true, inventoryExport: true }, '#inventory-overview');
    await act(async () => {});
    view.rerender(<App currentUser={{ display_name: 'Invented staff' }} {...claims(read)} />);
    fetch.mockClear();
    await act(async () => vi.advanceTimersByTimeAsync(180_000));
    expect(requestedPaths().some((path) => /woocommerce\/status|webhooks\/events/.test(path))).toBe(false);
  });
  it.each([
    ['#routes', read, 'Route Name'],
    ['#/settings/writeback', { ...read, inventoryFinanceRead: true, inventoryExport: true }, 'Proposed Woo stock'],
    ['#/settings/sync', { ...read, inventoryFinanceRead: true, inventoryExport: true }, 'Suggested local item'],
  ])('removes the ungranted mutation form from %s', async (hash, capabilities, label) => {
    mount(capabilities, hash);
    await act(async () => {});
    expect(screen.queryByLabelText(label, { exact: true })).not.toBeInTheDocument();
  });
  it('shows route metadata as disabled fields for a read-only route viewer', async () => {
    const route = { id: 1, route_number: 'C-ROUTE', route_date: '2026-01-01', route_name: 'Invented route', status: 'draft', total_stops: 0, driver_name: 'Invented driver', stops: [] };
    setupFetch({ '/api/routes': () => reply({ routes: [route], total: 1 }), '/api/routes/1': () => reply(route) });
    mount(read, '#routes');
    await userEvent.setup().click(await screen.findByRole('button', { name: 'View', exact: true }));
    const detail = (await screen.findByRole('heading', { name: 'C-ROUTE', exact: true })).closest('aside');
    expect(within(detail).getByLabelText('Driver', { exact: true })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save Metadata' })).not.toBeInTheDocument();
  });
});
