import test from "node:test";
import assert from "node:assert/strict";
import { createServer, get } from "node:http";
import { createHmac } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { inventoryIdentity } from "../server/inventory-gateway.mjs";
import { createApp } from "../server/index.mjs";

async function fixture(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), "opentin-os-gateway-"));
  writeFileSync(join(directory, "index.html"), "<h1>Inventory workspace</h1>");
  const secret = "Synthetic gateway fixture key only, not a credential";
  let upstreamCalls = 0;
  const upstream = createServer(async (req, res) => {
    upstreamCalls++;
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const [payload, signature] = (req.headers["x-opentin-identity"] || "").split(".");
    if (payload) assert.equal(signature, createHmac("sha256", secret).update(payload).digest("hex"));
    if (req.url === "/api/reports/callback") { res.writeHead(303, { Location: "/#/settings/google-sheets?result=cancelled" }); res.end(); return; }
    if (req.url === "/api/reports/bad-redirect") { res.writeHead(303, { Location: "http://%" }); res.end(); return; }
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "private, no-store", "Set-Cookie": "must-not-leak=true" });
    res.end(JSON.stringify({ claims: payload ? JSON.parse(Buffer.from(payload, "base64url")) : null, headers: req.headers, body: Buffer.concat(chunks).toString(), url: req.url }));
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const app = await createApp({ dbPath: join(directory, "books.sqlite"), seed: false, inventoryTarget: `http://127.0.0.1:${upstream.address().port}`, inventorySecret: secret, inventoryDirectory: directory, ...options });
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => { await app.close(); await new Promise(resolve => upstream.close(resolve)); rmSync(directory, { recursive: true }); });
  const setup = await fetch(base + "/api/auth/setup", { method: "POST", headers: { "Content-Type": "application/json", "X-Minute-Book": "1" }, body: JSON.stringify({ username: "owner", displayName: "Fixture owner", password: "Synthetic fixture owner password 2030" }) });
  assert.equal(setup.status, 200);
  assert.match(setup.headers.get("set-cookie"), options.inventoryTarget === "" ? /SameSite=Strict/ : /SameSite=Lax/);
  const user = (await setup.json()).user;
  const cookie = setup.headers.get("set-cookie").split(";")[0];
  return { base, cookie, user, directory, get upstreamCalls() { return upstreamCalls; } };
}

test("one Books session opens Inventory and proxies a fresh bound identity without client credentials", async t => {
  const { base, cookie, user } = await fixture(t);
  const anonymous = await fetch(base + "/inventory/", { redirect: "manual" });
  assert.equal(anonymous.status, 302);
  assert.equal(anonymous.headers.get("location"), "/?returnTo=%2Finventory%2F");
  assert.equal((await fetch(base + "/inventory/api/items")).status, 401);
  assert.equal((await fetch(base + "/inventory/", { headers: { Cookie: cookie } })).status, 200);
  const response = await fetch(base + "/inventory/api/items?search=stock", { headers: { Cookie: cookie, Authorization: "client-secret", "X-OpenTin-Identity": "forged" } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(response.headers.get("set-cookie"), null);
  const result = await response.json();
  assert.equal(result.claims.sub, user.id);
  assert.equal(result.claims.aud, "opentin-inventory");
  assert.equal(result.claims.method, "GET");
  assert.equal(result.claims.path, "/api/items");
  assert.equal(result.claims.exp - result.claims.iat, 15);
  assert.equal(result.url, "/api/items?search=stock");
  assert.equal(result.headers.cookie, undefined);
  assert.equal(result.headers.authorization, undefined);
});

test('browser gateway refuses private paths including encoded aliases and never forwards service assertions', async t => {
  const f = await fixture(t);
  for (const path of ['/_services/inventory/v1/readiness', '/%5fservices/inventory/v1/readiness', '/_services%2finventory/v1/readiness', '/inventory/_services/inventory/v1/readiness']) {
    const before = f.upstreamCalls;
    for (const cookie of ['', f.cookie]) {
      const response = await fetch(f.base + '/inventory' + path, { headers: { Cookie: cookie, 'X-OpenTin-Service': 'invented-private-assertion' }, redirect: 'manual' });
      assert.ok([302, 403, 404].includes(response.status), path);
    }
    assert.equal(f.upstreamCalls, before);
  }
  const result = await fetch(f.base + '/inventory/api/items', { headers: { Cookie: f.cookie, 'X-OpenTin-Service': 'must-not-forward' } }).then(response => response.json());
  assert.equal(result.headers['x-opentin-service'], undefined);
});

test("Inventory writes enforce same-origin intent, stream payloads, and cannot create a separate login", async t => {
  const { base, cookie } = await fixture(t);
  const headers = { Cookie: cookie, "Content-Type": "application/json" };
  assert.equal((await fetch(base + "/inventory/api/items", { method: "POST", headers, body: "{}" })).status, 403);
  assert.equal((await fetch(base + "/inventory/api/items", { method: "POST", headers: { ...headers, Origin: "https://foreign.invalid", "X-Minute-Book": "1" }, body: "{}" })).status, 403);
  const valid = { ...headers, Origin: base, "X-Minute-Book": "1" };
  const response = await fetch(base + "/inventory/api/items", { method: "POST", headers: valid, body: '{"sku":"TEST-ONLY"}' });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.body, '{"sku":"TEST-ONLY"}');
  assert.equal(result.claims.method, "POST");
  assert.equal((await fetch(base + "/inventory/api/auth/register", { method: "POST", headers: valid, body: "{}" })).status, 409);
  assert.equal((await fetch(base + "/inventory/secret.sqlite", { headers: { Cookie: cookie } })).status, 404);
  assert.equal((await fetch(base + "/inventory/api/items%2fsecret", { headers: { Cookie: cookie } })).status, 400);
});

test("Inventory logout revokes the same session used by Minute Book", async t => {
  const { base, cookie } = await fixture(t);
  const logout = await fetch(base + "/inventory/api/auth/logout", { method: "POST", headers: { Cookie: cookie, Origin: base, "X-Minute-Book": "1" }, body: "{}" });
  assert.equal(logout.status, 204);
  assert.match(logout.headers.get("set-cookie"), /Max-Age=0/);
  assert.equal((await fetch(base + "/api/auth/session", { headers: { Cookie: cookie } }).then(r => r.json())).user, null);
  assert.equal((await fetch(base + "/inventory/api/items", { headers: { Cookie: cookie } })).status, 401);
});

test("only the exact Woo webhook uses processor signature auth, and OAuth redirects stay under Inventory", async t => {
  const { base, cookie } = await fixture(t);
  const webhook = await fetch(base + "/inventory/api/integrations/woocommerce/webhooks/orders", { method: "POST", headers: { "Content-Type": "application/json", "X-WC-Webhook-Signature": "fixture-signature", "X-WC-Webhook-Source": "https://fixture.invalid", "X-OpenTin-Identity": "forged" }, body: "{}" });
  assert.equal(webhook.status, 200);
  const result = await webhook.json();
  assert.equal(result.claims, null);
  assert.equal(result.headers["x-wc-webhook-signature"], "fixture-signature");
  assert.equal(result.headers["x-opentin-identity"], undefined);
  assert.equal(result.headers.host, new URL(base).host);
  assert.equal(result.headers["x-forwarded-proto"], "http");
  assert.equal((await fetch(base + "/inventory/api/integrations/woocommerce/webhooks/orders")).status, 401);
  assert.equal((await fetch(base + "/inventory/api/integrations/woocommerce/webhooks/other", { method: "POST", body: "{}" })).status, 401);
  const callback = await fetch(base + "/inventory/api/reports/callback", { headers: { Cookie: cookie }, redirect: "manual" });
  assert.equal(callback.status, 303);
  assert.equal(callback.headers.get("location"), "/inventory/#/settings/google-sheets?result=cancelled");
  const malformed = await fetch(base + "/inventory/api/reports/bad-redirect", { headers: { Cookie: cookie }, redirect: "manual" });
  assert.equal(malformed.status, 502);
  assert.equal((await fetch(base + "/inventory/api/items", { headers: { Cookie: cookie } })).status, 200);
});

test("gateway signs only the versioned Inventory capability subset from the central role map", () => {
  for (const role of ["owner", "staff", "warehouse", "cashier", "bookkeeper"]) {
    const token = inventoryIdentity({ id: "90000000-0000-4000-8000-000000000001", username: "fixture", displayName: "Fixture", role, capabilities: { inventoryAdmin: true } }, "GET", "/api/items", "synthetic-secret", 100);
    const [payload, signature] = token.split(".");
    const claims = JSON.parse(Buffer.from(payload, "base64url"));
    assert.equal(signature, createHmac("sha256", "synthetic-secret").update(payload).digest("hex"));
    assert.equal(claims.role, role === "owner" ? "owner" : "staff");
    assert.equal(claims.sub, "90000000-0000-4000-8000-000000000001");
    assert.equal(claims.name, "Fixture");
    assert.equal(claims.inventoryCapabilitiesVersion, 1);
    assert.deepEqual(Object.keys(claims.inventoryCapabilities).sort(), ["inventoryRead", "inventoryCatalogWrite", "inventoryStockWrite", "inventoryExport", "inventoryAdmin", "inventoryFinanceRead"].sort());
    assert.equal(claims.inventoryCapabilities.inventoryRead, true);
    assert.equal(claims.inventoryCapabilities.inventoryAdmin, role === "owner");
    assert.equal(claims.inventoryCapabilities.inventoryFinanceRead, ["owner", "staff", "bookkeeper"].includes(role));
  }
});

test("shared role journeys open Inventory with a compatible capability-bound identity and safe reciprocal launcher", async t => {
  const f = await fixture(t, { inventoryUrl: "http://127.0.0.1:4320/inventory/" });
  for (const role of ["owner", "staff", "cashier", "warehouse", "bookkeeper"]) {
    let cookie = f.cookie;
    if (role !== "owner") {
      const added = await fetch(f.base + "/api/team", { method: "POST", headers: { Cookie: f.cookie, Origin: f.base, "X-Minute-Book": "1", "Content-Type": "application/json" }, body: JSON.stringify({ username: role, displayName: "Invented " + role, role, password: "Synthetic role journey password 2030" }) });
      assert.equal(added.status, 201);
      const login = await fetch(f.base + "/api/auth/login", { method: "POST", headers: { Origin: f.base, "X-Minute-Book": "1", "Content-Type": "application/json" }, body: JSON.stringify({ username: role, password: "Synthetic role journey password 2030" }) });
      assert.equal(login.status, 200);
      cookie = login.headers.get("set-cookie").split(";")[0];
    }
    const workspace = await fetch(f.base + "/api/workspace", { headers: { Cookie: cookie } }).then(r => r.json());
    assert.equal(workspace.modules.find(m => m.id === "inventory").available, true, role);
    assert.equal((await fetch(f.base + "/inventory/", { headers: { Cookie: cookie } })).status, 200, role);
    const response = await fetch(f.base + "/inventory/api/auth/me", { headers: { Cookie: cookie } });
    assert.equal(response.status, 200, role);
    const { claims } = await response.json();
    assert.equal(claims.role, role === "owner" ? "owner" : "staff");
    assert.equal(claims.name, role === "owner" ? "Fixture owner" : "Invented " + role);
    assert.equal(claims.inventoryCapabilities.inventoryRead, true);
    assert.equal(claims.inventoryCapabilities.inventoryStockWrite, ["owner", "staff", "warehouse"].includes(role));
    assert.equal(claims.inventoryCapabilities.inventoryFinanceRead, ["owner", "staff", "bookkeeper"].includes(role));
    assert.equal(claims.inventoryCapabilities.inventoryAdmin, role === "owner");
    assert.equal(workspace.capabilities.financeWrite, ["owner", "staff", "cashier", "bookkeeper"].includes(role));
    assert.equal(workspace.modules.find(m => m.id === "accounting").available, ["owner", "bookkeeper"].includes(role));
  }
});

test("unknown and disabled accounts stay blocked before static or upstream access", async () => {
  const { createInventoryGateway } = await import("../server/inventory-gateway.mjs");
  for (const user of [{ role: "unknown" }, { role: "warehouse", disabled: true }]) {
    for (const path of ["/inventory/", "/inventory/api/items"]) {
      let status, body;
      const gateway = createInventoryGateway({ target: "http://127.0.0.1:9", secret: "invented-loopback-fixture-secret-over-32-bytes", directory: "/private/tmp", auth: { session: async () => ({ user }) } });
      assert.equal(await gateway({ method: "GET", headers: {} }, { writeHead(value) { status = value; }, end(value) { body = JSON.parse(value); } }, new URL("http://fixture.invalid" + path)), true);
      assert.equal(status, 403);
      assert.match(body.detail, /access|account/i);
    }
  }
});

test("Inventory gateway failures and logout responses cannot be cached", async t => {
  const { base, cookie } = await fixture(t);
  for (const [path, options, expected] of [
    ["/inventory/api/items", {}, 401],
    ["/inventory/api/items", { method: "POST", headers: { Cookie: cookie }, body: "{}" }, 403],
    ["/inventory/api/items%2fsecret", { headers: { Cookie: cookie } }, 400],
    ["/inventory/api/reports/bad-redirect", { headers: { Cookie: cookie } }, 502],
    ["/inventory/api/auth/logout", { method: "POST", headers: { Cookie: cookie, Origin: base, "X-Minute-Book": "1" }, body: "{}" }, 204],
  ]) {
    const response = await fetch(base + path, options);
    assert.equal(response.status, expected);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
  }
});

test("Inventory outer origin and host denials are private before gateway dispatch while other paths retain their cache policy", async t => {
  const f = await fixture(t);
  for (const path of ["/inventory/api/items", "/inventory?next=1", "/inventory/assets/missing.js"]) {
    for (const headers of [{ Origin: "https://foreign.invalid" }, { Host: "foreign.invalid" }]) {
      const response = await new Promise((resolve, reject) => get(f.base + path, { headers }, resolve).on("error", reject));
      const chunks = []; for await (const chunk of response) chunks.push(chunk);
      assert.equal(response.statusCode, 403);
      assert.equal(response.headers["cache-control"], "private, no-store");
      assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()), { error: headers.Origin ? "This origin is not allowed." : "Use the local Minute Book address." });
    }
  }
  assert.equal(f.upstreamCalls, 0);
  for (const path of ["/api/health", "/inventory-lookalike/api/items"]) {
    const response = await fetch(f.base + path, { headers: { Origin: "https://foreign.invalid" } });
    assert.equal(response.status, 403);
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  const ordinary = await fetch(f.base + "/api/health");
  assert.equal(ordinary.status, 200);
  assert.equal(ordinary.headers.get("cache-control"), "no-store");
  const standalone = await fixture(t, { inventoryTarget: "" });
  const response = await fetch(standalone.base + "/inventory/api/items", { headers: { Origin: "https://foreign.invalid" } });
  assert.equal(response.status, 403);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(standalone.upstreamCalls, 0);
});

test("Inventory authentication storage failures keep the ordinary generic 500 body and private cache header", async t => {
  const f = await fixture(t);
  // Break only the disposable fixture's session table so the real auth.session await throws.
  const database = new DatabaseSync(join(f.directory, "accounts.sqlite"));
  try { database.exec("ALTER TABLE auth_sessions RENAME TO fixture_unavailable_auth_sessions"); }
  finally { database.close(); }
  for (const [path, cache] of [["/inventory/api/items", "private, no-store"], ["/api/auth/session", "no-store"]]) {
    const response = await fetch(f.base + path, { headers: { Cookie: f.cookie } });
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: "The request could not be saved. Please try again." });
    assert.equal(response.headers.get("cache-control"), cache);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  }
  assert.equal(f.upstreamCalls, 0);
});
