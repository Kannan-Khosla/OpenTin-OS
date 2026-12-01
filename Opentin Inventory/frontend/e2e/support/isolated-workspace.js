import { expect } from '@playwright/test';

const trustedMutationHeaders = new WeakMap();

export function authenticatedMutation(page, data) {
  const headers = trustedMutationHeaders.get(page);
  if (!headers) throw new Error('registerOperator must run before authenticated API mutations.');
  return { data, headers };
}

export async function registerOperator(page, { displayName, runId }) {
  await page.goto('/');
  await page.getByRole('tab', { name: 'Register' }).click();
  await page.getByLabel('Display name').fill(displayName);
  await page.getByLabel('Email address').fill(`e2e+${runId.toLowerCase()}@example.com`);
  await page.getByLabel('Password').fill('correct-horse-battery-staple');
  const registration = page.waitForResponse((response) => (
    response.url().endsWith('/api/auth/register') && response.request().method() === 'POST'
  ));
  await page.getByRole('button', { name: 'Create account' }).click();
  const response = await registration;
  const csrfToken = response.headers()['x-csrf-token'];
  if (!csrfToken) throw new Error('Registration did not return the CSRF token required for browser mutations.');
  trustedMutationHeaders.set(page, {
    Origin: new URL(page.url()).origin,
    'X-CSRF-Token': csrfToken,
  });
  await expect(page.getByLabel(`Account: ${displayName}`)).toBeVisible();
}

export async function createActiveLocation(page, apiBase, runId) {
  const code = `E2E-${runId}`;
  const response = await page.request.post(`${apiBase}/api/locations`, {
    ...authenticatedMutation(page, {
      warehouse: 'Main Warehouse',
      code,
      name: `E2E Rack ${runId}`,
      is_active: true,
      is_default: false,
    }),
  });
  await expect(response).toBeOK();
  return response.json();
}
