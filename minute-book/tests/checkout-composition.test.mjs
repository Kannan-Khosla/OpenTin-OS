import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server/index.mjs';

test('standalone checkout cannot start without its private Inventory target, stable key and shared sign-in', async () => {
  const configured = { inventoryCheckoutEnabled:true,inventoryTarget:'http://127.0.0.1:1',settingsKey:Buffer.alloc(32,1).toString('base64'),authEnabled:true };
  for (const override of [{inventoryTarget:''},{settingsKey:''},{authEnabled:false}]) {
    await assert.rejects(createApp({...configured,...override}),/shared sign-in, a private Inventory target and a persistent settings key/);
  }
});
