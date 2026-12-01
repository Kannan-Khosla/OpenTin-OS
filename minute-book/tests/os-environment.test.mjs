import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { inventoryEnvironment } from '../scripts/os-environment.mjs';
import { deriveInventoryServiceKeys } from '../server/inventory-service-client.mjs';

test('private service key propagation uses only the persistent seed and cannot enable integrations', () => {
  const previous = { ...process.env };
  try {
    for (const name of ['OPENTIN_OS_INTEGRATIONS', 'MINUTE_BOOK_INTEGRATIONS', 'MINUTE_BOOK_ACCOUNTING_CONNECTIONS']) process.env[name] = 'disabled';
    process.env.OPENTIN_OS_INTEGRATIONS_ENABLED = 'false';
    process.env.OPENTIN_SERVICE_COUNTER_KEY = 'inherited value must never be trusted';
    delete process.env.MINUTE_BOOK_SETTINGS_KEY;
    const missing = inventoryEnvironment('Invented ephemeral browser secret 1');
    for (const [name, value] of Object.entries(deriveInventoryServiceKeys(''))) assert.equal(missing[name], value);
    process.env.MINUTE_BOOK_SETTINGS_KEY = Buffer.alloc(32, 23).toString('base64'); // Invented fixture seed only.
    const first = inventoryEnvironment('Invented ephemeral browser secret 1');
    const second = inventoryEnvironment('Invented ephemeral browser secret 2');
    for (const [name, value] of Object.entries(deriveInventoryServiceKeys(process.env.MINUTE_BOOK_SETTINGS_KEY))) {
      assert.equal(first[name], value); assert.equal(second[name], value);
      assert.notEqual(value, first.OPENTIN_OS_INTERNAL_SECRET);
      assert.notEqual(value, first.WOOCOMMERCE_CONFIGURATION_ENCRYPTION_KEY);
      assert.notEqual(value, process.env.MINUTE_BOOK_SETTINGS_KEY);
    }
    assert.equal(first.WOOCOMMERCE_CONFIGURATION_ENCRYPTION_KEY, createHmac('sha256', process.env.MINUTE_BOOK_SETTINGS_KEY).update('opentin-inventory-configuration-v1').digest('base64url'));
    assert.equal(first.OPENTIN_OS_INTEGRATIONS, 'disabled');
    assert.equal(first.OPENTIN_OS_INTEGRATIONS_ENABLED, 'false');
    assert.equal(first.MINUTE_BOOK_INTEGRATIONS, 'disabled');
    assert.equal(first.MINUTE_BOOK_ACCOUNTING_CONNECTIONS, 'disabled');
    assert.equal(first.WOOCOMMERCE_WEBHOOK_ENABLED, 'false');
    assert.equal(first.WOOCOMMERCE_ALLOW_STOCK_WRITE, 'false');
    process.env.MINUTE_BOOK_SETTINGS_KEY = 'short';
    assert.throws(() => inventoryEnvironment('Invented ephemeral browser secret 1'), /persistent settings key/);
  } finally {
    for (const name of Object.keys(process.env)) if (!(name in previous)) delete process.env[name];
    Object.assign(process.env, previous);
  }
});
