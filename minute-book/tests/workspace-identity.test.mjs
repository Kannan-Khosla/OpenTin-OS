import test from "node:test";
import assert from "node:assert/strict";
import { createAuth, recoverOwnerAccount } from "../server/auth.mjs";
import { createWorkspaceIdentity, identityConfiguration, safeIdentityReturn } from "../server/workspace-identity.mjs";
import { roleCapabilities, requireCapability } from "../server/identity-permissions.mjs";
import { startLocalIdentityProvider } from "../server/local-identity-provider.mjs";

const password = "Synthetic owner passphrase only";
const requestFor = (auth, token) => ({ headers: { cookie: auth.cookie(token).split(";")[0] } });
const callback = "http://127.0.0.1:4398/api/auth/oidc/callback";
const clientId = "synthetic-books";
const secret = "synthetic-client-secret-not-for-production";
const byCode = (code) => (error) => error.code === code;

async function fixture(t) {
  const provider = await startLocalIdentityProvider({ enabled: true, env: { NODE_ENV: "test" }, clients: [{ client_id: clientId, client_secret: secret, redirect_uris: [callback], response_types: ["code"], grant_types: ["authorization_code"], token_endpoint_auth_method: "client_secret_post" }] });
  const auth = await createAuth({ dbPath: ":memory:" });
  const owner = await auth.setup({ username: "owner", displayName: "Owner", password });
  const env = { MINUTE_BOOK_OIDC_ENABLED: "true", MINUTE_BOOK_OIDC_ALLOW_LOCALHOST: "true", MINUTE_BOOK_OIDC_ISSUER: provider.issuer, MINUTE_BOOK_OIDC_CLIENT_ID: clientId, MINUTE_BOOK_OIDC_CLIENT_SECRET: secret, MINUTE_BOOK_OIDC_CALLBACK_URL: callback, NODE_ENV: "test" };
  const identity = await createWorkspaceIdentity({ auth, env });
  t.after(async () => { await provider.close(); await auth.close(); });
  return { auth, owner, provider, env, identity };
}

async function authorize(start) {
  const jar = new Map(); let location = start.location;
  for (let hops = 0; hops < 12; hops++) {
    if (location.startsWith(callback)) return location;
    const response = await fetch(location, { redirect: "manual", headers: { cookie: [...jar.entries()].map(([key, value]) => `${key}=${value}`).join("; ") } });
    for (const set of response.headers.getSetCookie()) {
      const [pair] = set.split(";"); const separator = pair.indexOf("="); jar.set(pair.slice(0, separator), pair.slice(separator + 1));
    }
    assert.ok([302, 303].includes(response.status), `Synthetic provider returned ${response.status}: ${await response.text()}`);
    location = new URL(response.headers.get("location"), location).href;
  }
  throw new Error("Synthetic provider did not finish");
}

async function signIn(f, returnTo = "/?view=ledger") {
  const start = await f.identity.start({}, { returnTo });
  const url = await authorize(start);
  const request = { headers: { cookie: start.cookie.split(";")[0] } };
  return { result: await f.identity.callback(request, url), request, url };
}

test("shared sign-in defaults off and the synthetic provider cannot run in production or accept remote callbacks", async () => {
  const auth = await createAuth({ dbPath: ":memory:" });
  try {
    const identity = await createWorkspaceIdentity({ auth, env: {} });
    assert.equal(identity.status().enabled, false);
    await assert.rejects(identity.start({}), byCode("IDENTITY_DISABLED"));
    await assert.rejects(startLocalIdentityProvider({ enabled: true, env: { NODE_ENV: "production" } }), /restricted/);
    await assert.rejects(startLocalIdentityProvider({ enabled: true, env: { DYNO: "web.1" } }), /restricted/);
    await assert.rejects(startLocalIdentityProvider({ env: {} }), /restricted/);
    await assert.rejects(startLocalIdentityProvider({ enabled: true, env: {}, clients: [{ redirect_uris: ["https://opentin.ca/callback"] }] }), /loopback/);
    await assert.rejects(startLocalIdentityProvider({ enabled: true, env: {}, clients: [{ redirect_uris: [callback], backchannel_logout_uri: "https://opentin.ca/logout" }] }), /loopback logout/);
    await assert.rejects(startLocalIdentityProvider({ enabled: true, env: {}, clients: [{ redirect_uris: [callback], backchannel_logout_uri: "http://credentials@127.0.0.1/logout" }] }), /loopback logout/);
  } finally { await auth.close(); }
});

test("configuration and return allowlists reject unsafe callback and local production exceptions", () => {
  const env = { MINUTE_BOOK_OIDC_ENABLED: "true", MINUTE_BOOK_OIDC_ALLOW_LOCALHOST: "true", MINUTE_BOOK_OIDC_ISSUER: "http://127.0.0.1:4399", MINUTE_BOOK_OIDC_CLIENT_ID: clientId, MINUTE_BOOK_OIDC_CLIENT_SECRET: secret, MINUTE_BOOK_OIDC_CALLBACK_URL: callback };
  assert.ok(identityConfiguration(env));
  for (const override of [{ NODE_ENV: "production" }, { DYNO: "web.1" }, { MINUTE_BOOK_OIDC_ALLOW_LOCALHOST: "false" }, { MINUTE_BOOK_OIDC_CALLBACK_URL: "http://example.com/api/auth/oidc/callback" }, { MINUTE_BOOK_OIDC_CALLBACK_URL: "https://books.example.com/evil" }, { MINUTE_BOOK_OIDC_ISSUER: "https://user:secret@identity.example.com/" }]) assert.throws(() => identityConfiguration({ ...env, ...override }), byCode("IDENTITY_CONFIGURATION"));
  for (const value of ["https://evil.example/", "//evil.example/", "/\\evil.example", "/api/auth/logout", "/%2f%2fevil.example", "/?x=\r\nLocation:evil"]) assert.throws(() => safeIdentityReturn(value));
  assert.equal(safeIdentityReturn("/?view=ledger#record-1"), "/?view=ledger#record-1");
});

test("real authorization-code exchange uses PKCE, nonce and explicit issuer/subject staff mapping", async (t) => {
  const f = await fixture(t);
  await f.identity.link({ userId: f.owner.user.id, issuer: f.provider.issuer, subject: f.provider.subject }, f.owner.user);
  const start = await f.identity.start({}, { returnTo: "/?view=ledger" });
  const authUrl = new URL(start.location);
  assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
  assert.ok(authUrl.searchParams.get("nonce"));
  assert.match(start.cookie, /HttpOnly; SameSite=Lax; Max-Age=300/);
  const url = await authorize(start);
  const request = { headers: { cookie: start.cookie.split(";")[0] } };
  const result = await f.identity.callback(request, url);
  assert.equal(result.user.id, f.owner.user.id);
  assert.equal(result.returnTo, "/?view=ledger");
  assert.equal((await f.auth.session(requestFor(f.auth, result.token))).user.role, "owner");
  assert.equal((await f.auth.database.prepare("SELECT COUNT(*) AS count FROM auth_identity_flows").get()).count, 0);
  await assert.rejects(f.identity.callback(request, url), byCode("IDENTITY_EXPIRED"));
});

test("unknown identities never create staff, even after valid provider authentication", async (t) => {
  const f = await fixture(t);
  await assert.rejects(signIn(f), byCode("IDENTITY_NOT_LINKED"));
  assert.equal((await f.auth.users()).length, 1);
  assert.equal((await f.identity.links(f.owner.user)).length, 0);
});

test("callback binding rejects wrong browser, duplicated state, expiry and nonce tampering", async (t) => {
  const f = await fixture(t);
  const start = await f.identity.start({}); const url = await authorize(start);
  const request = { headers: { cookie: start.cookie.split(";")[0] } };
  await assert.rejects(f.identity.callback({ headers: {} }, url), byCode("IDENTITY_EXPIRED"));
  await assert.rejects(f.identity.callback({ headers: { cookie: `${request.headers.cookie}; ${request.headers.cookie}` } }, url), byCode("IDENTITY_EXPIRED"));
  await assert.rejects(f.identity.callback(request, `${url}&state=duplicate`), byCode("IDENTITY_INVALID"));
  await f.auth.database.prepare("UPDATE auth_identity_flows SET nonce='wrong-nonce'").run();
  await assert.rejects(f.identity.callback(request, url), byCode("IDENTITY_VERIFICATION_FAILED"));
  const another = await f.identity.start({}); const anotherUrl = await authorize(another);
  await f.auth.database.prepare("UPDATE auth_identity_flows SET expires_at=0").run();
  await assert.rejects(f.identity.callback({ headers: { cookie: another.cookie.split(";")[0] } }, anotherUrl), byCode("IDENTITY_EXPIRED"));
});

test("identity links require an existing enabled account, owner permission and no conflicting mapping", async (t) => {
  const f = await fixture(t);
  const staff = await f.auth.addUser({ username: "staff", displayName: "Staff", password, role: "staff" }, f.owner.user);
  const body = { userId: staff.id, issuer: f.provider.issuer, subject: f.provider.subject };
  await assert.rejects(f.identity.link(body, { ...staff, role: "owner" }), byCode("OWNER_REQUIRED"));
  await assert.rejects(f.identity.link({ ...body, issuer: "https://other.example" }, f.owner.user), byCode("IDENTITY_INVALID"));
  await f.identity.link(body, f.owner.user);
  await assert.rejects(f.identity.link({ ...body, userId: f.owner.user.id }, f.owner.user), byCode("IDENTITY_ALREADY_LINKED"));
  const signed = await signIn(f);
  await f.identity.unlink({ issuer: body.issuer, subject: body.subject }, f.owner.user);
  assert.equal((await f.auth.session(requestFor(f.auth, signed.result.token))).user, null);
  await assert.rejects(signIn(f), byCode("IDENTITY_NOT_LINKED"));
});

test("signed backchannel logout revokes the matching session and rejects wrong audience, nonce and forged tokens", async (t) => {
  const f = await fixture(t);
  await f.identity.link({ userId: f.owner.user.id, issuer: f.provider.issuer, subject: f.provider.subject }, f.owner.user);
  const { result } = await signIn(f);
  for (const token of ["forged", await f.provider.signLogout({ audience: "wrong-client" }), await f.provider.signLogout({ audience: clientId, nonce: "forbidden" })]) await assert.rejects(f.identity.backchannelLogout(token), byCode("IDENTITY_LOGOUT_INVALID"));
  assert.ok((await f.auth.session(requestFor(f.auth, result.token))).user);
  const token = await f.provider.signLogout({ audience: clientId });
  assert.equal((await f.identity.backchannelLogout(token)).revoked, 1);
  assert.equal((await f.auth.session(requestFor(f.auth, result.token))).user, null);
  assert.equal((await f.identity.backchannelLogout(token)).revoked, 0);
});

test("new role profiles preserve existing staff behavior and deny access on older releases", async (t) => {
  const f = await fixture(t);
  for (const role of ["cashier", "warehouse", "bookkeeper"]) {
    const account = await f.auth.addUser({ username: role, displayName: role, password, role }, f.owner.user);
    assert.equal(account.role, role);
    assert.equal(account.disabled, false);
    const stored = await f.auth.database.prepare("SELECT role,disabled FROM auth_users WHERE id=?").get(account.id);
    assert.equal(stored.disabled, 1);
    assert.equal((await f.auth.login({ username: role, password })).user.role, role);
  }
  assert.equal(roleCapabilities("staff").financeRead, true);
  assert.equal(roleCapabilities("cashier").financeRead, false);
  assert.equal(roleCapabilities("warehouse").financeWrite, false);
  assert.equal(roleCapabilities("bookkeeper").export, true);
  assert.throws(() => requireCapability({ role: "warehouse" }, "financeRead"), byCode("CAPABILITY_REQUIRED"));
  const warehouse = (await f.auth.users()).find((account) => account.role === "warehouse");
  const session = await f.auth.login({ username: "warehouse", password });
  await f.auth.updateUser(warehouse.id, { disabled: true }, f.owner.user);
  assert.equal((await f.auth.session(requestFor(f.auth, session.token))).user, null);
  await assert.rejects(f.auth.login({ username: "warehouse", password }), byCode("INVALID_CREDENTIALS"));
  const restored = await f.auth.updateUser(warehouse.id, { role: "staff", disabled: false }, f.owner.user);
  assert.equal(restored.role, "staff");
  assert.equal((await f.auth.database.prepare("SELECT COUNT(*) AS count FROM auth_role_profiles WHERE user_id=?").get(warehouse.id)).count, 0);
});

const inventoryKeys = ["inventoryRead", "inventoryCatalogWrite", "inventoryStockWrite", "inventoryExport", "inventoryAdmin", "inventoryFinanceRead"];
test("Inventory capabilities are explicit per role without changing legacy Books permissions", () => {
  const expected = {
    owner: [true, true, true, true, true, true],
    staff: [true, true, true, true, false, true],
    warehouse: [true, false, true, false, false, false],
    cashier: [true, false, false, false, false, false],
    bookkeeper: [true, false, false, true, false, true],
  };
  for (const [role, values] of Object.entries(expected)) {
    assert.deepEqual(inventoryKeys.map(key => roleCapabilities(role)[key]), values, role);
  }
  assert.deepEqual(inventoryKeys.map(key => roleCapabilities("unlisted")[key]), inventoryKeys.map(() => false));
  assert.equal(roleCapabilities("cashier").sales, true);
  assert.equal(roleCapabilities("staff").export, false);
  const copy = roleCapabilities("owner"); copy.inventoryRead = false;
  assert.equal(roleCapabilities("owner").inventoryRead, true);
});

test("all legacy Books permission keys retain their original role values", () => {
  const legacyKeys = ["financeRead", "financeWrite", "sales", "cash", "inventory", "administration", "export", "corrections", "accounting"];
  const expected = {
    owner: [true, true, true, true, true, true, true, true, true],
    staff: [true, true, true, true, true, false, false, false, false],
    cashier: [false, true, true, true, true, false, false, false, false],
    warehouse: [false, false, false, false, true, false, false, false, false],
    bookkeeper: [true, true, false, false, true, false, true, false, true],
  };
  for (const [role, values] of Object.entries(expected))
    assert.deepEqual(legacyKeys.map(key => roleCapabilities(role)[key]), values, role);
});
