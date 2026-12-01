import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { createAuth, recoverOwnerAccount } from "../server/auth.mjs";

const originalPassword = "Owner test passphrase 2026";
const nextPassword = "Changed test passphrase 2026";
const initial = { username: "owner", displayName: "Store owner", password: originalPassword };
const requestFor = (auth, token) => ({ headers: { cookie: auth.cookie(token).split(";")[0] } });
const hasStatus = (status) => (error) => error.status === status;

async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "minute-book-auth-"));
  const dbPath = join(directory, "accounts.sqlite");
  let auth = await createAuth({ dbPath, ...options });
  t.after(async () => { await auth.close(); await rm(directory, { recursive: true, force: true }); });
  return { directory, dbPath, get auth() { return auth; }, async restart() { await auth.close(); auth = await createAuth({ dbPath, ...options }); return auth; } };
}

test("first setup has no default password and two concurrent attempts create exactly one owner", async (t) => {
  const { auth } = await fixture(t);
  assert.deepEqual(await auth.session({ headers: {} }), { configured: false, user: null });
  await assert.rejects(auth.setup({ ...initial, password: "short" }), hasStatus(400));
  const outcomes = await Promise.allSettled([auth.setup(initial), auth.setup({ ...initial, username: "other-owner" })]);
  assert.equal(outcomes.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(outcomes.find((result) => result.status === "rejected").reason.status, 409);
  const result = outcomes.find((outcome) => outcome.status === "fulfilled").value;
  assert.equal((await auth.users()).length, 1);
  assert.equal((await auth.requireUser(requestFor(auth, result.token), { owner: true })).role, "owner");
  const stored = await auth.database.prepare("SELECT * FROM auth_users").get();
  assert.match(stored.password_hash, /^scrypt-v1\$[a-f0-9]{32}\$[a-f0-9]{128}$/);
  assert.ok(!JSON.stringify(stored).includes(originalPassword));
  assert.deepEqual(Object.keys(result.user).sort(), ["createdAt", "disabled", "displayName", "id", "role", "updatedAt", "username"]);
  await assert.rejects(auth.requireUser({ headers: {} }), hasStatus(401));
});

test("opaque sessions persist, expire absolutely, reject duplicate cookies and revoke on logout", async (t) => {
  const f = await fixture(t); const issued = await f.auth.setup(initial);
  const req = requestFor(f.auth, issued.token);
  const stored = await f.auth.database.prepare("SELECT * FROM auth_sessions").get();
  assert.equal(stored.token_hash, createHash("sha256").update(issued.token).digest("hex"));
  assert.equal(stored.expires_at - stored.created_at, 12 * 60 * 60 * 1000);
  assert.ok(!JSON.stringify(stored).includes(issued.token));
  assert.match(f.auth.cookie(issued.token), /Path=\/; HttpOnly; SameSite=Strict; Max-Age=43200$/);
  await f.restart(); assert.equal((await f.auth.session(req)).user.id, issued.user.id);
  assert.equal((await f.auth.session({ headers: { cookie: `${req.headers.cookie}; ${req.headers.cookie}` } })).user, null);
  assert.equal((await f.auth.session({ headers: { cookie: "opentin_session=not-a-token" } })).user, null);
  await f.auth.database.prepare("UPDATE auth_sessions SET expires_at=?").run(Date.now() - 1);
  assert.equal((await f.auth.session(req)).user, null);
  const login = await f.auth.login({ username: "OWNER", password: originalPassword });
  await f.auth.logout(requestFor(f.auth, login.token)); await f.restart();
  assert.equal((await f.auth.session(requestFor(f.auth, login.token))).user, null);
  assert.match(f.auth.clearCookie(), /Max-Age=0/);
});

test("hosted bootstrap token is private, survives restart, is required and becomes unusable after setup", async (t) => {
  const f = await fixture(t, { secureCookies: true });
  const path = f.auth.bootstrapTokenPath;
  assert.equal(path, `${f.dbPath}.setup-token`);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const token = (await readFile(path, "utf8")).trim();
  assert.equal(f.auth.setupTokenRequired, true);
  await assert.rejects(f.auth.setup(initial), hasStatus(403));
  await assert.rejects(f.auth.setup({ ...initial, setupToken: "wrong token" }), hasStatus(403));
  assert.equal((await f.auth.users()).length, 0);
  await f.restart(); assert.equal((await readFile(path, "utf8")).trim(), token);
  const issued = await f.auth.setup({ ...initial, setupToken: token });
  await assert.rejects(stat(path), { code: "ENOENT" });
  assert.match(f.auth.cookie(issued.token), /^__Host-opentin_session=/);
  assert.match(f.auth.cookie(issued.token), /; Secure$/);
  assert.match(f.auth.clearCookie(), /; Secure$/);
  await assert.rejects(f.auth.setup({ ...initial, setupToken: token }), hasStatus(409));
  await assert.rejects(createAuth({ dbPath: ":memory:", secureCookies: true }), /explicit setup token/);
  await assert.rejects(createAuth({ dbPath: ":memory:", secureCookies: true, setupToken: "unsafe" }), /32 and 512/);
});

test("explicit bootstrap token also protects local setup when supplied", async (t) => {
  const setupToken = randomBytes(32).toString("base64url");
  const { auth } = await fixture(t, { setupToken });
  assert.equal(auth.bootstrapTokenPath, null);
  await assert.rejects(auth.setup(initial), hasStatus(403));
  assert.equal((await auth.setup({ ...initial, setupToken })).user.role, "owner");
});

test("staff cannot change accounts or business settings, and the last enabled owner is protected", async (t) => {
  const { auth } = await fixture(t); const owner = await auth.setup(initial);
  const staff = await auth.addUser({ username: "staff", displayName: "Counter staff", password: originalPassword, role: "staff" }, owner.user);
  const signIn = await auth.login({ username: "staff", password: originalPassword });
  await assert.rejects(auth.requireUser(requestFor(auth, signIn.token), { owner: true }), hasStatus(403));
  await assert.rejects(auth.addUser({ username: "attacker", displayName: "No", password: originalPassword, role: "owner" }, { ...staff, role: "owner" }), hasStatus(403));
  await assert.rejects(auth.updateUser(owner.user.id, { role: "staff" }, owner.user), (error) => error.code === "LAST_OWNER");
  await assert.rejects(auth.updateUser(owner.user.id, { disabled: true }, owner.user), (error) => error.code === "LAST_OWNER");
  await assert.rejects(auth.saveBusinessSettings({ timezone: "UTC" }, staff), hasStatus(403));
  const second = await auth.addUser({ username: "second", displayName: "Second owner", password: originalPassword, role: "owner" }, owner.user);
  await auth.updateUser(owner.user.id, { disabled: true }, second);
  assert.equal((await auth.session(requestFor(auth, owner.token))).user, null);
  await assert.rejects(auth.addUser({ username: "another", displayName: "No", password: originalPassword, role: "owner" }, owner.user), hasStatus(401));
  await assert.rejects(auth.login({ username: "owner", password: originalPassword }), hasStatus(401));
});

test("role changes and disable/enable cycles revoke all old sessions", async (t) => {
  const { auth } = await fixture(t); const owner = await auth.setup(initial);
  const staff = await auth.addUser({ username: "staff", displayName: "Counter staff", password: originalPassword, role: "staff" }, owner.user);
  const first = await auth.login({ username: "staff", password: originalPassword });
  const second = await auth.login({ username: "staff", password: originalPassword });
  await auth.updateUser(staff.id, { role: "owner" }, owner.user);
  assert.equal((await auth.session(requestFor(auth, first.token))).user, null);
  assert.equal((await auth.session(requestFor(auth, second.token))).user, null);
  const elevated = await auth.login({ username: "staff", password: originalPassword });
  assert.equal((await auth.requireUser(requestFor(auth, elevated.token), { owner: true })).role, "owner");
  await auth.updateUser(staff.id, { disabled: true }, owner.user);
  await auth.updateUser(staff.id, { disabled: false }, owner.user);
  assert.equal((await auth.session(requestFor(auth, elevated.token))).user, null);
});

test("password changes verify the current password and rotate every session", async (t) => {
  const { auth } = await fixture(t); const owner = await auth.setup(initial);
  const other = await auth.login({ username: "owner", password: originalPassword });
  await assert.rejects(auth.changePassword({ currentPassword: "incorrect password", newPassword: nextPassword }, owner.user, requestFor(auth, owner.token)), hasStatus(401));
  const changed = await auth.changePassword({ currentPassword: originalPassword, newPassword: nextPassword }, owner.user, requestFor(auth, owner.token));
  assert.equal((await auth.session(requestFor(auth, owner.token))).user, null);
  assert.equal((await auth.session(requestFor(auth, other.token))).user, null);
  assert.equal((await auth.session(requestFor(auth, changed.token))).user.id, owner.user.id);
  assert.notEqual(changed.token, owner.token);
  await assert.rejects(auth.login({ username: "owner", password: originalPassword }), hasStatus(401));
  assert.equal((await auth.login({ username: "owner", password: nextPassword })).user.id, owner.user.id);
});

test("failed-login limits persist across restart and unknown accounts use the same error", async (t) => {
  const f = await fixture(t); await f.auth.setup(initial);
  let unknownError;
  try { await f.auth.login({ username: "unknown", password: originalPassword }); } catch (error) { unknownError = error; }
  for (let i = 0; i < 10; i++)
    await assert.rejects(f.auth.login({ username: "owner", password: "incorrect password" }), (error) => error.status === unknownError.status && error.code === unknownError.code && error.message === unknownError.message);
  await f.restart();
  await assert.rejects(f.auth.login({ username: "owner", password: originalPassword }), (error) => error.status === 429 && error.code === "AUTH_RATE_LIMITED");
  await f.auth.database.prepare("UPDATE auth_attempts SET started_at=?").run(Date.now() - 16 * 60 * 1000);
  assert.equal((await f.auth.login({ username: "owner", password: originalPassword })).user.username, "owner");
  assert.ok(!JSON.stringify(await f.auth.database.prepare("SELECT * FROM auth_attempts").all()).includes("unknown"));
});

test("audit output and stored details omit passwords, tokens and arbitrary free text", async (t) => {
  const { auth } = await fixture(t); const owner = await auth.setup(initial);
  await auth.audit(owner.user, "expense.create", "store", "expense-id", { amountCents: 1899, method: "cash", password: originalPassword, token: owner.token, apiKey: "ck_secret", note: "customer secret", changedFields: ["password", "secret"] });
  const events = await auth.events({ limit: 1 });
  assert.deepEqual(events[0].details, { amountCents: 1899, method: "cash", changedFields: ["password"] });
  assert.equal(events[0].actorName, owner.user.displayName);
  assert.equal(events[0].actorUsername, owner.user.username);
  const persisted = JSON.stringify(await auth.database.prepare("SELECT * FROM auth_events").all());
  for (const secret of [originalPassword, owner.token, "ck_secret", "customer secret"]) assert.ok(!persisted.includes(secret));
  assert.ok(!JSON.stringify(await auth.users()).includes("password_hash"));
  await assert.rejects(auth.events({ limit: 0 }), hasStatus(400));
  await assert.rejects(auth.audit(owner.user, "expense.create", "store", "bad\nidentifier"), hasStatus(400));
});

test("an accepted operation can audit its disabled actor without granting new access", async (t) => {
  const { auth } = await fixture(t); const owner = await auth.setup(initial);
  const staff = await auth.addUser({ username: "staff", displayName: "Counter staff", password: originalPassword, role: "staff" }, owner.user);
  const signedIn = await auth.login({ username: "staff", password: originalPassword });
  const request = requestFor(auth, signedIn.token);
  const acceptedActor = await auth.requireUser(request);
  await auth.updateUser(staff.id, { disabled: true }, owner.user);
  await auth.audit(acceptedActor, "sale.create", "store", "accepted-sale", { method: "card", status: "pending" });
  const event = (await auth.events({ limit: 1 }))[0];
  assert.equal(event.actorId, staff.id); assert.equal(event.actorName, staff.displayName);
  assert.equal(event.action, "sale.create"); assert.equal(event.entityId, "accepted-sale");
  await assert.rejects(auth.requireUser(request), hasStatus(401));
  await assert.rejects(auth.addUser({ username: "other", displayName: "Other", password: originalPassword, role: "owner" }, acceptedActor), hasStatus(401));
  await assert.rejects(auth.audit({ id: "unknown-user" }, "sale.create", "store", "untrusted"), hasStatus(400));
});

test("business settings validate timezone, persist, and merge simultaneous partial updates", async (t) => {
  const f = await fixture(t); const owner = await f.auth.setup(initial);
  assert.deepEqual(await f.auth.businessSettings(), { businessName: "OpenTin", timezone: "America/Edmonton" });
  await assert.rejects(f.auth.saveBusinessSettings({ timezone: "not/a/timezone" }, owner.user), hasStatus(400));
  await assert.rejects(f.auth.saveBusinessSettings({ businessName: "Store", role: "owner" }, owner.user), hasStatus(400));
  await Promise.all([f.auth.saveBusinessSettings({ businessName: "OpenTin Events" }, owner.user), f.auth.saveBusinessSettings({ timezone: "America/Toronto" }, owner.user)]);
  await f.restart(); assert.deepEqual(await f.auth.businessSettings(), { businessName: "OpenTin Events", timezone: "America/Toronto" });
});

test("account authorization is rechecked after password hashing and audit failures roll back changes", async (t) => {
  const { auth } = await fixture(t); const owner = await auth.setup(initial);
  const pending = auth.addUser({ username: "late-user", displayName: "Late user", password: originalPassword, role: "owner" }, owner.user);
  await auth.database.prepare("UPDATE auth_users SET version=version+1 WHERE id=?").run(owner.user.id);
  await assert.rejects(pending, (error) => error.code === "ACCOUNT_CHANGED");
  assert.equal((await auth.users()).length, 1);
  const before = (await auth.users())[0];
  await auth.database.exec("CREATE TRIGGER fail_audit BEFORE INSERT ON auth_events BEGIN SELECT RAISE(ABORT,'audit unavailable'); END;");
  await assert.rejects(auth.updateUser(before.id, { displayName: "Changed" }, before), /audit unavailable/);
  assert.deepEqual((await auth.users())[0], before);
});

test("filesystem recovery restores an existing owner and revokes all sessions", async (t) => {
  const f = await fixture(t); const owner = await f.auth.setup(initial);
  const staff = await f.auth.addUser({ username: "staff", displayName: "Counter staff", password: originalPassword, role: "staff" }, owner.user);
  const staffLogin = await f.auth.login({ username: "staff", password: originalPassword });
  await assert.rejects(recoverOwnerAccount({ dbPath: f.dbPath, username: "missing", password: nextPassword }), hasStatus(404));
  assert.equal((await f.auth.session(requestFor(f.auth, owner.token))).user.id, owner.user.id);
  const recovered = await recoverOwnerAccount({ dbPath: f.dbPath, username: "staff", password: nextPassword });
  assert.equal(recovered.id, staff.id); assert.equal(recovered.role, "owner");
  assert.equal((await f.auth.session(requestFor(f.auth, owner.token))).user, null);
  assert.equal((await f.auth.session(requestFor(f.auth, staffLogin.token))).user, null);
  assert.equal((await f.auth.login({ username: "staff", password: nextPassword })).user.role, "owner");
  assert.ok((await f.auth.events()).some((event) => event.action === "auth.owner_recovered"));
});
