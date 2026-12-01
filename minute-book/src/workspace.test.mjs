import test from "node:test";
import assert from "node:assert/strict";
import { bookRoute, canOpenPage, moduleLink, safeInventoryReturnTo, safeWorkspaceReturnTo, safeModuleUrl, safeSignOutUrl } from "./workspace.js";

test("shared login only returns to paths within the Inventory workspace", () => {
  assert.equal(safeInventoryReturnTo("/inventory/#/items?search=coffee"), "/inventory/#/items?search=coffee");
  assert.equal(safeInventoryReturnTo("/inventory/orders?state=open#pick"), "/inventory/orders?state=open#pick");
  for (const value of [null, "https://untrusted.invalid/inventory/", "//untrusted.invalid", "/api/auth/logout", "/inventory/../api/health", "/inventory/%2e%2e/api/health", "/inventory/\\untrusted.invalid", "/inventory/%5cfoo", "/inventory/%00", "/inventory/%zz", "/inventory/\n"]) {
    assert.equal(safeInventoryReturnTo(value), null, String(value));
  }
});

test("module destinations reject executable, credential-bearing and insecure remote URLs", () => {
  for (const url of ["javascript:alert(1)", "//example.test", "https://user:secret@example.test/", "http://opentin.ca/inventory/", "data:text/html,x"]) assert.equal(safeModuleUrl(url), null);
  assert.equal(safeModuleUrl("http://127.0.0.1:4320/?key=secret#dashboard"), "http://127.0.0.1:4320/");
});

test("record links use stable IDs and enforce module access", () => {
  const workspace = { capabilities: { inventory: true }, modules: [{ id: "inventory", available: true, url: "https://opentin.ca/inventory/" }] };
  assert.equal(moduleLink(workspace, "inventory", { kind: "order", id: 42 }), "https://opentin.ca/inventory/#/orders/open?woo_order_id=42");
  assert.equal(moduleLink(workspace, "inventory", { kind: "product", id: 7, variationId: 9 }), "https://opentin.ca/inventory/#/items?woo_product_id=7&woo_variation_id=9");
  assert.equal(moduleLink(workspace, "inventory", { kind: "order", id: "42&admin=1" }), null);
  workspace.capabilities.inventory = false;
  assert.equal(moduleLink(workspace, "inventory"), null);
});

test("hash record parsing rejects malformed identities and does not trust query values for expense amounts", () => {
  assert.deepEqual(bookRoute("#expenses?receiving_id=8&action=add&amount=1"), { page: "expenses", record: { kind: "receiving", id: "8", invalid: false, draft: true } });
  assert.equal(bookRoute("#transactions?woo_order_id=-1").record.invalid, true);
});

test("workspace role capabilities gate pages", () => {
  assert.equal(canOpenPage(null, "reports"), false);
  assert.equal(canOpenPage({ sales: true }, "checkout"), true);
  assert.equal(canOpenPage({ sales: true }, "reports"), false);
  assert.equal(canOpenPage({ financeRead: true }, "reports"), true);
  assert.equal(canOpenPage({ financeRead: true }, "connections"), false);
});

test("shared sign-out preserves the server URL and rejects executable destinations", () => {
  const destination = "https://identity.example.test/logout?state=nonce&post_logout_redirect_uri=https%3A%2F%2Fbooks.example.test%2F";
  assert.equal(safeSignOutUrl(destination, "https://books.example.test"), destination);
  assert.equal(safeSignOutUrl("http://127.0.0.1:4330/logout?state=nonce", "http://127.0.0.1:4347"), "http://127.0.0.1:4330/logout?state=nonce");
  assert.equal(safeSignOutUrl("javascript:alert(1)", "https://books.example.test"), null);
  assert.equal(safeSignOutUrl("http://identity.example.test/logout", "https://books.example.test"), null);
});

test("Accounting uses a fixed safe hash and explicit accounting access", () => {
  const workspace = { capabilities: { accounting: true }, modules: [{ id: "accounting", available: true, url: "https://os.opentin.ca/#accounting?connection=connected" }] };
  assert.equal(moduleLink(workspace, "accounting"), "https://os.opentin.ca/#accounting");
  assert.equal(moduleLink(workspace, "accounting", { kind: "order", id: 1 }), null);
  workspace.modules[0].url = "/#accounting";
  assert.equal(moduleLink(workspace, "accounting"), "/#accounting");
  workspace.capabilities.accounting = false;
  assert.equal(moduleLink(workspace, "accounting"), null);
  assert.equal(canOpenPage({ financeRead: true }, "accounting"), false);
  assert.equal(canOpenPage({ accounting: true }, "accounting"), true);
});

test("same-origin Books module remains traversable from Accounting without a configured full URL", () => {
  const workspace = { capabilities: { accounting: true }, modules: [{ id: "books", available: true, url: "/" }] };
  assert.equal(moduleLink(workspace, "books"), "/");
  assert.equal(moduleLink(workspace, "books", { kind: "receiving", id: 4, draft: true }), "/#expenses?receiving_id=4&action=add");
});

test('Analytics links and sign-in returns stay inside their mounted workspace',()=>{
  const workspace={capabilities:{analyticsRead:true},modules:[{id:'analytics',available:true,url:'/analytics/'}]};
  assert.equal(moduleLink(workspace,'analytics'),'/analytics/');
  assert.equal(moduleLink(workspace,'analytics',{kind:'order',id:1}),null);
  workspace.capabilities.analyticsRead=false;assert.equal(moduleLink(workspace,'analytics'),null);
  assert.equal(safeWorkspaceReturnTo('/analytics/seo?range=7'),'/analytics/seo?range=7');
  assert.equal(safeWorkspaceReturnTo('/inventory/#/items'),'/inventory/#/items');
  for(const path of ['/analytics/../api/auth/logout','/analytics/%2e%2e/api/auth','/analytics/%5cfoo','//evil.invalid/analytics/','/analytics/%00'])
    assert.equal(safeWorkspaceReturnTo(path),null,path);
});
