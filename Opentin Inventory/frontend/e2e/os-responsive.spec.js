import { expect, test } from '@playwright/test';

const origin = process.env.OPENTIN_E2E_OS_URL;
const username = process.env.OPENTIN_E2E_OS_USERNAME;
const password = process.env.OPENTIN_E2E_OS_PASSWORD;
const enabled = process.env.OPENTIN_E2E_OS_LOCAL === '1' && origin && username && password;
if (origin && !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(origin).hostname)) {
  throw new Error('The combined-workspace browser suite requires a disposable localhost instance.');
}

const viewports = [
  { width: 320, height: 640 },
  { width: 390, height: 844 },
  { width: 768, height: 1024 },
  { width: 1024, height: 768 },
  { width: 1440, height: 900 },
];
const routes = [
  '/#overview', '/#transactions', '/#expenses', '/#checkout', '/#cash', '/#reports', '/#settings', '/#accounting', '/#gst',
  '/inventory/#/dashboard', '/inventory/#/items', '/inventory/#/items/new', '/inventory/#/items/import', '/inventory/#/items/imports', '/inventory/#/items/categories',
  '/inventory/#/inventory/all', '/inventory/#/inventory/by-location', '/inventory/#/inventory/low-stock', '/inventory/#/inventory/expiring', '/inventory/#/inventory/par-level', '/inventory/#/inventory/movements',
  '/inventory/#/locations', '/inventory/#/locations/new', '/inventory/#/receiving/direct', '/inventory/#/receiving/invoice', '/inventory/#/receiving/bulk', '/inventory/#/receiving/history',
  '/inventory/#/scanner', '/inventory/#/orders/open', '/inventory/#/orders/allocate', '/inventory/#/orders/pick', '/inventory/#/cycle-count', '/inventory/#/reports', '/inventory/#/routes', '/inventory/#/insights', '/inventory/#/settings',
  '/analytics/', '/analytics/seo', '/analytics/email/designs', '/analytics/sources',
  '/crm/', '/crm/contacts', '/crm/contacts/new', '/crm/contacts/import', '/crm/pipeline', '/crm/automations', '/crm/automations/new', '/crm/templates', '/crm/templates/email/new', '/crm/templates/sms/new', '/crm/segments', '/crm/segments/new', '/crm/messages', '/crm/settings',
];

test.describe('OpenTin OS combined workspace acceptance', () => {
  test.skip(!enabled, 'Set OPENTIN_E2E_OS_LOCAL=1 and the local URL/owner credentials for an isolated QA instance.');
  let context;

  test.beforeAll(async ({ browser }) => {
    context = await browser.newContext({ colorScheme: 'light' });
    await context.route('**/*', route => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      return route.continue();
    });
    const page = await context.newPage();
    await page.goto(origin + '/');
    await page.getByLabel('Username', { exact: true }).fill(username);
    await page.getByLabel('Password', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.locator('.os-books')).toBeVisible();
    await page.close();
  });

  test.afterAll(async () => { await context?.close(); });

  for (const viewport of viewports) {
    for (const route of routes) {
      test(`${viewport.width}px ${route}`, async () => {
        const page = await context.newPage();
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        try {
          await page.setViewportSize(viewport);
          const response = await page.goto(origin + route);
          expect(response.status()).toBe(200);
          await expect(page.locator('h1').first()).toBeVisible();
          await expect(page.getByLabel('Username', { exact: true })).toHaveCount(0);
          await page.evaluate(() => document.fonts.ready);
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          await expect(page.locator('.loading-state:visible,.loading-strip:visible,[aria-busy="true"]:visible')).toHaveCount(0);
          const layout = await page.evaluate(() => ({
            viewport: innerWidth,
            width: document.documentElement.scrollWidth,
            bodyWidth: document.body.scrollWidth,
            background: getComputedStyle(document.body).backgroundColor,
            clipped: [...document.querySelectorAll('h1, main > section, .page-heading')].filter(element => {
              const box = element.getBoundingClientRect();
              return box.width && box.height && (box.left < -1 || box.right > innerWidth + 1);
            }).map(element => element.tagName + '.' + element.className),
          }));
          expect(layout.width, JSON.stringify(layout)).toBeLessThanOrEqual(viewport.width + 1);
          expect(layout.bodyWidth, JSON.stringify(layout)).toBeLessThanOrEqual(viewport.width + 1);
          expect(layout.clipped, JSON.stringify(layout)).toEqual([]);
          expect(layout.background).toBe('rgb(10, 16, 25)');
          expect(errors).toEqual([]);
        } finally { await page.close(); }
      });
    }
  }

  test('read-only report filters do not produce an unsaved-record warning', async () => {
    const page = await context.newPage();
    const dialogs = [];
    page.on('dialog', async dialog => { dialogs.push(dialog.message()); await dialog.dismiss(); });
    try {
      await page.goto(origin + '/#reports');
      await page.getByLabel('From', { exact: true }).fill('2025-01-01');
      await page.getByRole('button', { name: 'Update report', exact: true }).click();
      await page.getByRole('button', { name: 'Overview', exact: true }).click();
      await expect(page).toHaveURL(origin + '/#overview');
      expect(dialogs).toEqual([]);
    } finally { await page.close(); }
  });

  test('workflow forms open inline without a blocking modal layer', async () => {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 320, height: 640 });
      await page.goto(origin + '/#expenses');
      await page.getByRole('button', { name: 'Add expense', exact: true }).first().click();
      const expense = page.getByRole('dialog', { name: 'Add an expense', exact: true });
      await expect(expense).toBeVisible();
      await expect(page.locator('dialog:modal')).toHaveCount(0);
      expect(await expense.evaluate(element => document.querySelector('main').contains(element))).toBe(true);
      await page.keyboard.press('Escape');
      await expect(expense).toHaveCount(0);
      await page.goto(origin + '/inventory/#/locations');
      await page.getByRole('button', { name: 'Import', exact: true }).click();
      const locations = page.getByRole('dialog', { name: 'Import locations CSV', exact: true });
      await expect(locations).toBeVisible();
      await expect(page.locator('dialog:modal')).toHaveCount(0);
      expect(await locations.evaluate(element => document.querySelector('main').contains(element))).toBe(true);
      await page.keyboard.press('Escape');
      await expect(locations).toHaveCount(0);
    } finally { await page.close(); }
  });

  test('inline expense drafts survive a cancelled switch and close on accepted navigation', async () => {
    const page = await context.newPage();
    let discard = false;
    page.on('dialog', dialog => discard ? dialog.accept() : dialog.dismiss());
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(origin + '/#expenses');
      await page.getByRole('button', { name: 'Add expense', exact: true }).first().click();
      const expense = page.getByRole('dialog', { name: 'Add an expense', exact: true });
      await expense.getByLabel('Merchant', { exact: true }).fill('Unsaved local draft');
      await page.getByRole('button', { name: 'A little help', exact: true }).click();
      await expect(expense.getByLabel('Merchant', { exact: true })).toHaveValue('Unsaved local draft');
      discard = true;
      await page.getByRole('button', { name: 'Overview', exact: true }).click();
      await expect(page).toHaveURL(origin + '/#overview');
      await expect(expense).toHaveCount(0);
    } finally { await page.close(); }
  });

  test('saved and explicitly cancelled cash counts clear the unsaved-record warning', async () => {
    const page = await context.newPage();
    const dialogs = [];
    page.on('dialog', async dialog => { dialogs.push(dialog.message()); await dialog.dismiss(); });
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(origin + '/#cash');
      await page.getByRole('button', { name: 'Open cash session', exact: true }).click();
      const form = page.getByRole('dialog');
      await form.getByLabel('Opening cash · CAD', { exact: true }).fill('0.00');
      await form.getByRole('button', { name: 'Save cash entry', exact: true }).click();
      await expect(page.getByText('Session open', { exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'Overview', exact: true }).click();
      await expect(page).toHaveURL(origin + '/#overview');
      expect(dialogs).toEqual([]);
      await page.goto(origin + '/#cash');
      await page.getByRole('button', { name: 'Count & close', exact: true }).click();
      await page.getByRole('dialog').getByLabel('Cash counted · CAD', { exact: true }).fill('0.00');
      await page.getByRole('dialog').getByLabel('Reason or closing note', { exact: true }).fill('Synthetic local QA: no physical cash or payment.');
      await page.getByRole('dialog').getByRole('button', { name: 'Close session', exact: true }).click();
      await expect(page.getByText('No open session', { exact: true })).toBeVisible();
      await page.reload();
      await expect(page.getByText('Balanced', { exact: true }).first()).toBeVisible();
      await page.getByRole('button', { name: 'Open cash session', exact: true }).click();
      await page.getByRole('dialog').getByLabel('Opening cash · CAD', { exact: true }).fill('1.00');
      await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
      await page.getByRole('button', { name: 'Overview', exact: true }).click();
      await expect(page).toHaveURL(origin + '/#overview');
      expect(dialogs).toEqual([]);
    } finally { await page.close(); }
  });

  test('a pending inline save blocks background editing and navigation until it settles', async () => {
    const page = await context.newPage();
    page.on('dialog', dialog => dialog.accept());
    await page.addInitScript(() => {
      const fetch = window.fetch.bind(window);
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      window.__opentinQaReleaseSave = release;
      window.__opentinQaSavePending = false;
      window.fetch = async (input, options) => {
        if (typeof input === 'string' && new URL(input, location.href).pathname === '/api/expenses' && options?.method === 'POST') {
          window.__opentinQaSavePending = true;
          await gate;
        }
        return fetch(input, options);
      };
    });
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(origin + '/#expenses');
      await page.getByRole('button', { name: 'Add expense', exact: true }).first().click();
      const expense = page.getByRole('dialog', { name: 'Add an expense', exact: true });
      await expense.getByLabel('How much did you spend?', { exact: true }).fill('1.23');
      await expense.getByLabel('Merchant', { exact: true }).fill('Synthetic delayed save ' + Date.now());
      await expense.getByRole('combobox', { name: 'Paid with', exact: true }).selectOption('card');
      await expense.getByRole('button', { name: 'Save expense', exact: true }).click();
      await expect(expense).toHaveAttribute('aria-busy', 'true');
      await expect(page.locator('.sidebar')).toHaveJSProperty('inert', true);
      await expect(page.locator('.topbar')).toHaveJSProperty('inert', true);
      await page.goto(origin + '/#reports');
      await expect(page).toHaveURL(origin + '/#expenses');
      await expect(expense).toBeVisible();
      await page.evaluate(() => window.__opentinQaReleaseSave());
      await expect(expense).toHaveCount(0);
      await expect(page.locator('.sidebar')).toHaveJSProperty('inert', false);
      await page.getByRole('button', { name: 'Add expense', exact: true }).first().click();
      await expect(page.getByRole('dialog').getByLabel('Merchant', { exact: true })).toHaveValue('');
    } finally {
      await page.evaluate(() => window.__opentinQaReleaseSave?.()).catch(() => {});
      await page.close();
    }
  });

  for (const viewport of [{ width: 320, height: 480 }, { width: 1440, height: 900 }]) {
    test(`expense validation, retry and persistence at ${viewport.width}px`, async () => {
      const page = await context.newPage();
      await page.addInitScript(() => {
        const fetch = window.fetch.bind(window);
        window.__opentinQaExpenseFailures = 0;
        window.fetch = async (input, options) => {
          if (typeof input === 'string' && new URL(input, location.href).pathname === '/api/expenses' && options?.method === 'POST' && window.__opentinQaExpenseFailures === 0) {
            window.__opentinQaExpenseFailures++;
            return new Response('<html>Proxy temporarily unavailable</html>', { status: 502, headers: { 'Content-Type': 'text/html' } });
          }
          return fetch(input, options);
        };
      });
      try {
        await page.setViewportSize(viewport);
        await page.goto(origin + '/#expenses');
        await page.getByRole('button', { name: 'Add expense', exact: true }).first().click();
        const dialog = page.getByRole('dialog');
        const merchant = `QA-${viewport.width}-${Date.now()}-` + 'LongMerchantName'.repeat(5);
        await dialog.getByLabel('How much did you spend?', { exact: true }).fill('0.001');
        await dialog.getByLabel('Merchant', { exact: true }).fill(merchant);
        await dialog.getByRole('combobox', { name: 'Paid with', exact: true }).selectOption('card');
        await dialog.getByRole('button', { name: 'Save expense', exact: true }).click();
        await expect(dialog.getByRole('alert')).toContainText('no more than two decimal places');
        await dialog.getByLabel('How much did you spend?', { exact: true }).fill('12.34');
        await dialog.getByRole('button', { name: 'Save expense', exact: true }).click();
        expect(await page.evaluate(() => window.__opentinQaExpenseFailures)).toBe(1);
        await expect(dialog.getByRole('alert')).toContainText('Please try again');
        await expect(dialog.getByLabel('Merchant', { exact: true })).toHaveValue(merchant);
        const bounds = await dialog.boundingBox();
        expect(bounds.x).toBeGreaterThanOrEqual(0);
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(viewport.width + 1);
        await expect(page.locator('dialog:modal')).toHaveCount(0);
        await expect(dialog).toHaveCSS('max-height', 'none');
        await dialog.getByRole('button', { name: 'Save expense', exact: true }).click();
        await expect(dialog).toHaveCount(0);
        await expect(page.getByText(merchant, { exact: true }).first()).toBeVisible();
        await page.reload();
        await expect(page.getByText(merchant, { exact: true }).first()).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      } finally { await page.close(); }
    });
  }

  test('a locally created inventory item survives refresh without a stock or provider write', async () => {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(origin + '/inventory/#/items/new');
      const sku = 'LOCAL-QA-' + Date.now();
      await page.getByRole('textbox', { name: 'SKU', exact: true }).fill(sku);
      await page.getByRole('textbox', { name: 'Product Title', exact: true }).fill('Synthetic quality check item with a long descriptive product title for small screens');
      await page.getByRole('button', { name: 'Save Changes', exact: true }).click();
      await expect(page).toHaveURL(/\/inventory\/#\/items\/\d+$/);
      await page.reload();
      await expect(page.getByRole('textbox', { name: 'SKU', exact: true })).toHaveValue(sku);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    } finally { await page.close(); }
  });

  test('CRM contact, note and pipeline changes persist locally', async () => {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(origin + '/crm/contacts/new');
      const email = `local-quality-${Date.now()}@example.invalid`;
      await page.getByLabel('Email', { exact: true }).fill(email);
      await page.getByLabel('First name', { exact: true }).fill('Local quality check');
      await page.getByRole('button', { name: 'Add contact', exact: true }).click();
      await expect(page).toHaveURL(/\/crm\/contacts\/\d+/);
      await page.getByLabel('Note', { exact: true }).fill('Synthetic local contact; no email or SMS may be sent.');
      await page.getByRole('button', { name: 'Add note', exact: true }).click();
      await page.getByRole('combobox', { name: 'Pipeline stage', exact: true }).selectOption('Sales|Qualified');
      await page.getByRole('button', { name: 'Move', exact: true }).click();
      await page.reload();
      await expect(page.getByText('Synthetic local contact; no email or SMS may be sent.', { exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
      await expect(page.getByRole('button', { name: 'Start', exact: true })).toBeDisabled();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    } finally { await page.close(); }
  });

  test('one staff session traverses every workspace and sign-out protects all of them', async () => {
    const page = await context.newPage();
    try {
      await page.goto(origin + '/crm/');
      for (const [name, path] of [['Inventory', '/inventory/'], ['Accounting', '/#accounting'], ['Analytics', '/analytics/'], ['Minute Book', '/'], ['CRM', '/crm/']]) {
        await page.getByRole('navigation', { name: 'OpenTin OS workspaces', exact: true }).getByRole('link', { name, exact: true }).click();
        await expect(page).toHaveURL(origin + path);
        await expect(page.getByLabel('Username', { exact: true })).toHaveCount(0);
        await page.reload();
        await expect(page.locator('h1').first()).toBeVisible();
      }
      await page.getByRole('button', { name: 'Sign out', exact: true }).click();
      await expect(page.getByLabel('Username', { exact: true })).toBeVisible();
      await page.goto(origin + '/inventory/');
      await expect(page.getByLabel('Username', { exact: true })).toBeVisible();
    } finally { await page.close(); }
  });
});
