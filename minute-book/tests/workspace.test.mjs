import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkspace, workspaceUrl } from "../server/workspace.mjs";
import { createWooCommerce } from "../server/woocommerce.mjs";

test("isolated workspace only traverses local apps and respects access", () => {
  for (const url of ["https://opentin.ca/inventory/", "javascript:alert(1)", "//evil.test", "http://user:pass@localhost:4320", "http://localhost:4320/?redirect=https://evil.test"]) {
    assert.throws(() => workspaceUrl(url));
  }
  assert.equal(workspaceUrl("https://inventory.example/", { isolated: false }), "https://inventory.example/");
  const view = createWorkspace({ inventoryUrl: "http://localhost:4320/" });
  assert.equal(view({ capabilities: { inventory: true } }).modules[1].available, true);
  assert.equal(view({ capabilities: { inventory: false } }).modules[1].url, null);
  assert.equal(view({ capabilities: {} }).integrations.enabled, false);
});

test("disabled connector cannot save credentials or send requests, including saved credentials", async t => {
  const dir = await mkdtemp(join(tmpdir(), "opentin-isolation-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const settingsPath = join(dir, "woocommerce.json");
  const credentials = { storeUrl: "https://opentin.ca", consumerKey: "ck_" + "a".repeat(40), consumerSecret: "cs_" + "b".repeat(40) };
  await writeFile(settingsPath, JSON.stringify(credentials));
  let calls = 0;
  const woo = await createWooCommerce({ settingsPath, enabled: false, transport: async () => { calls++; } });
  assert.equal((await woo.getSettings()).configured, false);
  for (const operation of [() => woo.saveSettings(credentials), () => woo.testConnection(), () => woo.catalogue(), () => woo.quote({}), () => woo.getSale("test")]) {
    await assert.rejects(operation, /disabled/);
  }
  assert.equal(calls, 0);
});


test("shared Inventory launcher uses its authoritative read permission independently of legacy permissions and role labels", () => {
  const shared = createWorkspace({ sharedSession: true, inventoryUrl: "http://127.0.0.1:4320/inventory/" });
  for (const role of ["owner", "staff", "cashier", "warehouse", "bookkeeper"]) {
    const view = shared({ role, capabilities: { inventory: false, inventoryRead: true, accounting: false } });
    assert.equal(view.modules[1].available, true);
    assert.equal(view.modules[1].url, "http://127.0.0.1:4320/inventory/");
    assert.equal(view.modules[2].available, false);
  }
  for (const inventoryRead of [undefined, false, 1, "true"]) {
    const view = shared({ role: "owner", capabilities: { inventory: true, inventoryRead } });
    assert.equal(view.modules[1].available, false);
    assert.equal(view.modules[1].url, null);
  }
});

test('Analytics shares the host and needs both the installed service and explicit read access',()=>{
  const launch=createWorkspace({sharedSession:true,analyticsEnabled:true});
  const module=capabilities=>launch({capabilities}).modules.find(item=>item.id==='analytics');
  assert.deepEqual(module({analyticsRead:true}),{id:'analytics',name:'Analytics',url:'/analytics/',available:true});
  for(const value of [false,undefined,1,'true'])assert.equal(module({analyticsRead:value}).available,false);
  assert.equal(createWorkspace()({capabilities:{analyticsRead:true}}).modules.find(item=>item.id==='analytics').available,false);
});

test('read-only sales setup is advertised independently of payment and stock permissions',()=>{
  const view=createWorkspace({salesReportingEnabled:true,integrationsEnabled:false,sharedSession:true,analyticsEnabled:true})({capabilities:{analyticsRead:true}});
  assert.equal(view.integrations.salesReportingEnabled,true);
  assert.equal(view.integrations.enabled,false);
  assert.equal(view.mode,'isolated');
});
