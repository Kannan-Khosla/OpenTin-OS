// Run only against development/run-local-checkout.mjs and its private invented-data directory.
import { chromium, expect } from '../../Opentin Inventory/frontend/node_modules/@playwright/test/index.mjs';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
const root = process.env.OPENTIN_LOCAL_CHECKOUT_DIR;
if (!root?.startsWith('/private/tmp/opentin-checkout-')) throw Error('Choose the owned local checkout fixture directory.');
const settings = JSON.parse(readFileSync(root + '/settings.json'));
const { url } = JSON.parse(readFileSync(root + '/runtime.json'));
if (new URL(url).hostname !== '127.0.0.1') throw Error('Loopback only.');
const evidence = root + '/screens'; mkdirSync(evidence, { recursive: true });
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await context.newPage(); page.setDefaultTimeout(15000); page.setDefaultNavigationTimeout(15000);
const errors = []; const forbidden = [];
page.on('pageerror', error => errors.push(error.message));
await context.route('**/*', route => {
  const target = new URL(route.request().url());
  if (target.origin === url || ['data:', 'blob:'].includes(target.protocol)) return route.continue();
  forbidden.push(target.origin); return route.abort();
});
const request = async (path, body) => {
  const response = body === undefined ? await page.request.get(url + path) : await page.request.post(url + path, { headers: { Origin: url, 'X-Minute-Book': '1' }, data: body });
  return { status: response.status(), body: await response.json() };
};
const balances = () => {
  const db = new DatabaseSync(root + '/inventory.sqlite', { readOnly: true, timeout: 5000 });
  try { return db.prepare('SELECT id,in_stock,allocated,sellable FROM inventory_items ORDER BY id').all().map(row => ({ ...row })); } finally { db.close(); }
};
const postingCount = id => { const db = new DatabaseSync(root + '/store.sqlite', { readOnly: true, timeout: 5000 }); try { return db.prepare('SELECT COUNT(*) AS n FROM book_postings WHERE transaction_id=?').get(id).n; } finally { db.close(); } };
async function screenshot(name) { await page.screenshot({ path: evidence + '/' + name + '.png', fullPage: true, timeout: 15000 }); }
async function checkFit(width, name) {
  await page.setViewportSize({ width, height: width < 700 ? 844 : 900 });
  await page.evaluate(() => document.fonts.ready);
  const fit = await page.evaluate(() => ({ width: innerWidth, scroll: document.documentElement.scrollWidth }));
  assert.ok(fit.scroll <= fit.width + 1, `${name} horizontal overflow at ${width}: ${JSON.stringify(fit)}`);
}
const results = [];
try {
  await page.goto(url + '/#checkout');
  await expect(page.getByLabel('Username', { exact: true })).toBeVisible();
  await checkFit(375, 'login'); await screenshot('login-mobile');
  await page.getByLabel('Username', { exact: true }).fill(settings.username);
  await page.getByLabel('Password', { exact: true }).fill(settings.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'New sale', exact: true })).toBeVisible();
  await expect(page.getByText('Local test shop', { exact: true })).toBeVisible();
  results.push('Shared sign-in and local-only banner');
  for (const width of [320, 375, 768, 1280]) { await checkFit(width, 'checkout'); await screenshot('checkout-' + width); }
  const recovered = await request('/api/sales/open?workspace=store');
  if (recovered.status === 200) for (const sale of recovered.body.transactions || []) {
    if (sale.method === 'card' && sale.paymentStatus === 'pending') await request(`/api/payments/${sale.id}/simulate?workspace=store`, {});
    await request(`/api/sales/${sale.id}/complete?workspace=store`, {});
  }
  for (const [method, quantity, width] of [['card', 1, 1280], ['cash', 2, 375], ['etransfer', 1, 768]]) {
    await page.setViewportSize({ width, height: 900 });
    await page.getByRole('button', { name: 'Refresh ledger', exact: true }).click();
    const before = balances();
    await page.getByRole('button', { name: 'Add Test · Classic Tin to sale', exact: true }).click();
    if (quantity === 2) await page.getByRole('button', { name: 'Increase Test · Classic Tin', exact: true }).click();
    await page.getByLabel('Stock location for Test · Classic Tin').selectOption('1');
    await page.getByRole('button', { name: 'Review price & tax', exact: true }).click();
    await expect(page.getByText(/Quote checked\./)).toBeVisible();
    await page.getByRole('radio', { name: method === 'card' ? 'WooPayments' : method === 'cash' ? 'Cash' : 'E-transfer', exact: true }).check();
    if (method === 'cash') await page.getByLabel('Cash received ($)', { exact: true }).fill('50');
    if (method === 'etransfer') await page.getByLabel('Received transfer reference').fill('LOCAL-TEST-TRANSFER');
    const saleResponse = page.waitForResponse(response => response.url().includes('/api/sales?') && response.request().method() === 'POST');
    await page.getByRole('button', { name: method === 'card' ? 'Create test payment order' : method === 'cash' ? 'Record cash sale' : 'Record e-transfer', exact: true }).click();
    const response = await saleResponse; const data = await response.json();
    assert.equal(response.status(), 201, JSON.stringify(data)); const sale = data.transaction;
    assert.equal(balances()[0].in_stock, before[0].in_stock, 'Taking payment must not physically deduct stock');
    assert.equal(balances()[0].allocated, before[0].allocated + quantity, 'Stock must be reserved');
    const dialog = page.getByRole('dialog'); await expect(dialog).toBeVisible();
    if (method === 'card') {
      assert.equal(sale.paymentVerified, false); assert.equal(postingCount(sale.id), 0);
      assert.equal((await request(`/api/sales/${sale.id}/complete?workspace=store`, {})).status, 409);
      assert.deepEqual(balances()[0], { ...before[0], allocated: before[0].allocated + quantity, sellable: before[0].sellable - quantity });
      await expect(dialog.locator('img')).toBeVisible();
      await screenshot('card-qr-desktop');
      const customer = await context.newPage(); customer.setDefaultTimeout(15000);
      try {
        await customer.goto(sale.paymentUrl); await customer.getByRole('button', { name: 'Simulate successful payment', exact: true }).click();
        await expect(customer.getByRole('status')).toContainText('Test payment confirmed');
      } finally { await customer.close(); }
      await dialog.getByRole('button', { name: /Retry payment check|Check payment & inventory|Recover this sale/ }).click();
    } else { assert.equal(sale.paymentVerified, true); if (method === 'cash') assert.equal(sale.changeCents, 800); }
    const complete = dialog.getByRole('button', { name: 'Complete sale & update stock', exact: true }); await expect(complete).toBeVisible();
    await checkFit(width, 'payment modal'); await screenshot(method + '-paid-' + width);
    const completion = page.waitForResponse(response => response.url().includes(`/sales/${sale.id}/complete?`));
    await complete.click(); const done = await completion; const completed = await done.json();
    assert.equal(done.status(), 200, JSON.stringify(completed)); assert.equal(completed.transaction.fulfillmentStatus, 'completed');
    await expect(dialog).not.toBeVisible();
    const after = balances(); assert.equal(after[0].in_stock, before[0].in_stock - quantity); assert.equal(after[0].allocated, before[0].allocated);
    assert.equal(postingCount(sale.id), 1);
    const retry = await request(`/api/sales/${sale.id}/complete?workspace=store`, {}); assert.equal(retry.status, 200);
    assert.deepEqual(balances(), after); assert.equal(postingCount(sale.id), 1);
    results.push(`${method}: reserve → verify → handoff; one stock deduction and one ledger posting; retry safe`);
  }
  await page.goto(url + '/inventory/#/items');
  await expect(page.getByText('TEST-101', { exact: true }).first()).toBeVisible();
  await expect(page.getByLabel('Username', { exact: true })).toHaveCount(0);
  for (const width of [375, 1280]) { await checkFit(width, 'Inventory'); await screenshot('inventory-' + width); }
  results.push('Inventory shares the sign-in and displays the updated physical stock');
  await page.goto(url + '/#transactions'); await expect(page.getByRole('heading', { name: 'Transactions', exact: true })).toBeVisible();
  await screenshot('transactions-desktop');
  assert.deepEqual(errors, []); assert.deepEqual(forbidden, []);
  results.push('No browser exceptions or requests outside the local origin');
  writeFileSync(evidence + '/results.json', JSON.stringify({ results, breakpoints: [320,375,768,1280], balances: balances(), errors, forbidden }, null, 2));
  console.log(JSON.stringify({ passed: true, results, evidence }, null, 2));
} finally { await browser.close(); }
