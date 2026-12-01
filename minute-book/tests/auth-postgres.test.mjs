import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createAuth, recoverOwnerAccount } from "../server/auth.mjs";
import { openDatabase } from "../server/database.mjs";

const databaseUrl = process.env.MINUTE_BOOK_TEST_DATABASE_URL;
if (databaseUrl && !["127.0.0.1", "localhost", "[::1]"].includes(new URL(databaseUrl).hostname))
  throw new Error("PostgreSQL account fixtures require a local test database.");
const password = "Postgres fixture passphrase 2026";
const initial = { username: "owner", displayName: "Store owner", password };
const requestFor = (auth, token) => ({ headers: { cookie: auth.cookie(token).split(";")[0] } });
const pgTest = (label, fn) => test(label, { skip: !databaseUrl }, fn);

async function fixture(t) {
  const namespace = `auth_test_${randomBytes(8).toString("hex")}`;
  const options = { databaseUrl, namespace, secureCookies: true };
  const administrator = await openDatabase(options);
  const handles = [];
  t.after(async () => {
    try { await administrator.exec(`DROP SCHEMA "${namespace}" CASCADE`); }
    finally { await Promise.all([...handles.map((auth) => auth.close()), administrator.close()]); }
  });
  return { options, administrator, async connect(setupToken) {
    const auth = await createAuth({ ...options, setupToken }); handles.push(auth); return auth;
  } };
}

pgTest("PostgreSQL bootstrap persists only its hash and concurrent dynos create one owner", async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.connect(), /MINUTE_BOOK_SETUP_TOKEN/);
  const setupToken = randomBytes(32).toString("base64url");
  const first = await f.connect(setupToken);
  assert.equal(first.bootstrapTokenPath, null); assert.equal(first.setupTokenRequired, true);
  const stored = await first.database.prepare("SELECT * FROM auth_bootstrap").get();
  assert.equal(stored.token_hash, createHash("sha256").update(setupToken).digest("hex"));
  assert.ok(!JSON.stringify(stored).includes(setupToken));
  await assert.rejects(f.connect(randomBytes(32).toString("base64url")), /persisted owner setup token/);
  const second = await f.connect(setupToken);
  await assert.rejects(second.setup(initial), (error) => error.code === "SETUP_TOKEN_REQUIRED");
  const attempts = await Promise.allSettled([
    first.setup({ ...initial, setupToken }),
    second.setup({ ...initial, username: "other-owner", setupToken }),
  ]);
  assert.equal(attempts.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(attempts.find((r) => r.status === "rejected").reason.code, "ALREADY_CONFIGURED");
  const winner = attempts.find((r) => r.status === "fulfilled").value;
  assert.equal((await first.users()).length, 1);
  assert.equal((await first.database.prepare("SELECT COUNT(*) AS count FROM auth_bootstrap").get()).count, 0);
  const session = await first.database.prepare("SELECT * FROM auth_sessions").get();
  assert.ok(Number.isSafeInteger(session.created_at)); assert.ok(session.created_at > 2_147_483_647);
  assert.equal(session.expires_at - session.created_at, 43_200_000);
  const restarted = await f.connect();
  assert.equal((await restarted.session(requestFor(restarted, winner.token))).user.id, winner.user.id);
  await assert.rejects(restarted.setup(initial), (error) => error.code === "ALREADY_CONFIGURED");
});

pgTest("PostgreSQL revocation and the last-owner lock span connections; recovery revokes every session", async (t) => {
  const f = await fixture(t); const setupToken = randomBytes(32).toString("base64url");
  const first = await f.connect(setupToken);
  const owner = await first.setup({ ...initial, setupToken });
  const second = await f.connect();
  const otherOwner = await first.addUser({ username: "second-owner", displayName: "Second owner", password, role: "owner" }, owner.user);
  const staff = await first.addUser({ username: "staff", displayName: "Counter staff", password, role: "staff" }, owner.user);
  const staffSession = await second.login({ username: "staff", password });
  await first.updateUser(staff.id, { disabled: true }, owner.user);
  assert.equal((await second.session(requestFor(second, staffSession.token))).user, null);
  const changes = await Promise.allSettled([
    first.updateUser(owner.user.id, { role: "staff" }, owner.user),
    second.updateUser(otherOwner.id, { role: "staff" }, otherOwner),
  ]);
  assert.equal(changes.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(changes.find((r) => r.status === "rejected").reason.code, "LAST_OWNER");
  assert.equal((await second.users()).filter((u) => u.role === "owner" && !u.disabled).length, 1);
  const recovered = await recoverOwnerAccount({ ...f.options, username: "staff", password: "Recovered fixture passphrase 2026" });
  assert.equal(recovered.id, staff.id); assert.equal(recovered.disabled, false); assert.equal(recovered.role, "owner");
  assert.equal((await first.database.prepare("SELECT COUNT(*) AS count FROM auth_sessions").get()).count, 0);
  assert.equal((await second.login({ username: "staff", password: "Recovered fixture passphrase 2026" })).user.role, "owner");
  const event = (await second.events()).find((e) => e.action === "auth.owner_recovered");
  assert.equal(event.actorName, staff.displayName); assert.equal(event.actorId, staff.id);
});

pgTest("PostgreSQL login limits persist and are shared across application connections", async (t) => {
  const f = await fixture(t); const setupToken = randomBytes(32).toString("base64url");
  const first = await f.connect(setupToken); await first.setup({ ...initial, setupToken });
  const second = await f.connect();
  for (let i = 0; i < 10; i++)
    await assert.rejects((i % 2 ? first : second).login({ username: "owner", password: "Incorrect fixture passphrase" }), (error) => error.code === "INVALID_CREDENTIALS");
  const restarted = await f.connect();
  await assert.rejects(restarted.login({ username: "owner", password }), (error) => error.code === "AUTH_RATE_LIMITED");
  const failures = (await restarted.events()).filter((e) => e.action === "auth.login_failed");
  assert.equal(failures.length, 10); assert.equal(typeof failures[0].createdAt, "string");
  await restarted.database.prepare("UPDATE auth_attempts SET started_at=?").run(Date.now() - 16 * 60 * 1000);
  assert.equal((await restarted.login({ username: "owner", password })).user.username, "owner");
});
