import {
  createHash,
  randomBytes,
  randomUUID,
  scrypt,
  timingSafeEqual,
} from "node:crypto";
import {
  chmodSync,
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { fail } from "./ledger.mjs";
import { openDatabase } from "./database.mjs";

const derive = promisify(scrypt);
const scryptOptions = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const dummySalt = randomBytes(16);
const dummyHash = randomBytes(64);
const sessionLifetime = 12 * 60 * 60 * 1000;
const attemptWindow = 15 * 60 * 1000;
const userColumns =
  "id,username,display_name AS displayName,COALESCE((SELECT role FROM auth_role_profiles WHERE user_id=auth_users.id),role) AS role,COALESCE((SELECT disabled FROM auth_role_profiles WHERE user_id=auth_users.id),disabled) AS disabled,created_at AS createdAt,updated_at AS updatedAt";
export const staffRoles = Object.freeze(["owner", "staff", "cashier", "warehouse", "bookkeeper"]);
let activeHashes = 0;

function authError(message, status, code) {
  throw Object.assign(new Error(message), { status, code });
}
function fields(body, allowed) {
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    Object.keys(body).some((key) => !allowed.includes(key))
  )
    fail("Send a JSON object containing only supported fields.");
}
function username(value) {
  if (
    typeof value !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._@-]{2,63}$/.test(value)
  )
    fail(
      "Username must be 3–64 letters, numbers, dots, underscores, @ signs or hyphens.",
    );
  return value.toLowerCase();
}
function name(value, label = "Display name") {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > 80 ||
    /[\u0000-\u001f\u007f]/u.test(value)
  )
    fail(`${label} must be text between 1 and 80 characters.`);
  return value.trim();
}
function password(value, creating = false) {
  if (
    typeof value !== "string" ||
    value.length < (creating ? 15 : 1) ||
    value.length > 128 ||
    Buffer.byteLength(value, "utf8") > 512 ||
    /[\u0000-\u001f\u007f]/u.test(value)
  )
    fail(
      creating
        ? "Use a password between 15 and 128 characters."
        : "Enter a valid password.",
    );
  return value;
}
function role(value) {
  if (!staffRoles.includes(value)) fail("Choose owner, staff, cashier, warehouse or bookkeeper.");
  return value;
}
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const redactUser = (row) =>
  row
    ? {
        id: row.id,
        username: row.username,
        displayName: row.displayName,
        role: row.role,
        disabled: Boolean(row.disabled),
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      }
    : null;

async function keyFor(value, salt) {
  // Bound expensive work before it reaches libuv's otherwise unbounded queue.
  if (activeHashes >= 2)
    authError(
      "Account verification is busy. Try again shortly.",
      429,
      "AUTH_BUSY",
    );
  activeHashes++;
  try {
    return await derive(value, salt, 64, scryptOptions);
  } finally {
    activeHashes--;
  }
}
async function hashPassword(value) {
  const salt = randomBytes(16);
  const hash = await keyFor(password(value, true), salt);
  return `scrypt-v1$${salt.toString("hex")}$${hash.toString("hex")}`;
}
async function verifyPassword(value, encoded) {
  const parts =
    typeof encoded === "string" &&
    /^scrypt-v1\$[a-f0-9]{32}\$[a-f0-9]{128}$/.test(encoded)
      ? encoded.split("$")
      : null;
  const actual = await keyFor(
    value,
    parts ? Buffer.from(parts[1], "hex") : dummySalt,
  );
  const matches = timingSafeEqual(
    actual,
    parts ? Buffer.from(parts[2], "hex") : dummyHash,
  );
  return Boolean(parts && matches);
}
function redactedDetails(details) {
  const result = {};
  if (!details || typeof details !== "object" || Array.isArray(details))
    return result;
  for (const key of ["amountCents", "count", "rows", "files", "bytes"])
    if (
      Number.isSafeInteger(details[key]) &&
      Math.abs(details[key]) <= 100_000_000
    )
      result[key] = details[key];
  for (const [key, choices] of Object.entries({
    role: staffRoles,
    method: ["cash", "card", "etransfer"],
    status: [
      "pending",
      "completed",
      "cancelled",
      "refunded",
      "needs_attention",
      "synced",
      "failed",
    ],
  }))
    if (choices.includes(details[key])) result[key] = details[key];
  if (typeof details.disabled === "boolean") result.disabled = details.disabled;
  if (Array.isArray(details.changedFields))
    result.changedFields = details.changedFields.filter((field) =>
      [
        "displayName",
        "role",
        "disabled",
        "password",
        "businessName",
        "timezone",
      ].includes(field),
    );
  return result;
}

function bootstrapFile(path) {
  let descriptor;
  try {
    descriptor = openSync(
      path,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    writeFileSync(descriptor, `${randomBytes(32).toString("base64url")}\n`);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
  descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(descriptor);
    // Windows reports every file as 0o666 (access is controlled by ACLs, not mode bits), so only check bits elsewhere.
    if (!stat.isFile() || stat.size > 512 || (process.platform !== "win32" && stat.mode & 0o077))
      throw new Error(
        "Bootstrap token file must be a private regular file with mode 0600.",
      );
    const token = readFileSync(descriptor, "utf8").trim();
    if (!/^[A-Za-z0-9_-]{43}$/.test(token))
      throw new Error(
        "Bootstrap token file is invalid. Restore it or supply MINUTE_BOOK_SETUP_TOKEN.",
      );
    return { hash: sha256(token), stat };
  } finally {
    closeSync(descriptor);
  }
}

export async function createAuth({ dbPath, databaseUrl, namespace = "minute_book_auth", secureCookies = false, setupToken, sameSite = "Strict" } = {}) {
  if (!["Strict", "Lax"].includes(sameSite)) throw new Error("Invalid session cookie policy.");
  if (!databaseUrl && (typeof dbPath !== "string" || !dbPath))
    throw new Error("An account database path is required.");
  if (setupToken !== undefined && (typeof setupToken !== "string" || Buffer.byteLength(setupToken) < 32 || Buffer.byteLength(setupToken) > 512))
    throw new Error("The setup token must contain between 32 and 512 bytes.");
  if (!databaseUrl && dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    try { if (!lstatSync(dbPath).isFile()) throw new Error("Account database must be a regular file."); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  const db = await openDatabase({ dbPath, databaseUrl, namespace });
  const postgres = db.dialect === "postgres";
  let bootstrapHash = setupToken === undefined ? null : sha256(setupToken);
  let bootstrapTokenPath = null;
  let bootstrapStat = null;
  const configured = async () => (await db.prepare("SELECT COUNT(*) AS count FROM auth_users").get()).count > 0;
  const atomic = (operation) => db.transaction(operation);
  try {
    if (!postgres && dbPath !== ":memory:") chmodSync(dbPath, 0o600);
    await atomic(async () => {
      await db.exec(`
        CREATE TABLE IF NOT EXISTS auth_users (
          id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL,
          role TEXT NOT NULL CHECK(role IN ('owner','staff')), disabled INTEGER NOT NULL DEFAULT 0 CHECK(disabled IN (0,1)),
          password_hash TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS auth_sessions (
          token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES auth_users(id), user_version INTEGER NOT NULL,
          created_at BIGINT NOT NULL, expires_at BIGINT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS auth_role_profiles (
          user_id TEXT PRIMARY KEY REFERENCES auth_users(id),
          role TEXT NOT NULL CHECK(role IN ('cashier','warehouse','bookkeeper')),
          disabled INTEGER NOT NULL CHECK(disabled IN (0,1))
        );
        CREATE TABLE IF NOT EXISTS auth_identities (
          issuer TEXT NOT NULL, subject TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES auth_users(id),
          created_at TEXT NOT NULL, PRIMARY KEY(issuer,subject), UNIQUE(issuer,user_id)
        );
        CREATE TABLE IF NOT EXISTS auth_identity_sessions (
          token_hash TEXT PRIMARY KEY, issuer TEXT NOT NULL, subject TEXT NOT NULL, sid TEXT,
          FOREIGN KEY(token_hash) REFERENCES auth_sessions(token_hash) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS auth_session_user ON auth_sessions(user_id);
        CREATE INDEX IF NOT EXISTS auth_session_expiry ON auth_sessions(expires_at);
        CREATE TABLE IF NOT EXISTS auth_identity_flows (
          state_hash TEXT PRIMARY KEY, browser_hash TEXT NOT NULL, verifier TEXT NOT NULL, nonce TEXT NOT NULL,
          issuer TEXT NOT NULL, return_to TEXT NOT NULL, expires_at BIGINT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS auth_identity_flow_expiry ON auth_identity_flows(expires_at);
        CREATE TABLE IF NOT EXISTS auth_identity_logout_replays (token_hash TEXT PRIMARY KEY, expires_at BIGINT NOT NULL);
        CREATE TABLE IF NOT EXISTS auth_attempts (key TEXT PRIMARY KEY, attempts INTEGER NOT NULL, started_at BIGINT NOT NULL);
        CREATE TABLE IF NOT EXISTS auth_events (
          ${postgres ? "rowid BIGINT GENERATED BY DEFAULT AS IDENTITY UNIQUE," : ""}
          id TEXT PRIMARY KEY, actor_id TEXT, action TEXT NOT NULL, workspace TEXT NOT NULL,
          entity_id TEXT NOT NULL, details TEXT NOT NULL, created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS auth_event_recent ON auth_events(created_at DESC);
        CREATE TABLE IF NOT EXISTS auth_settings (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
        INSERT INTO auth_settings VALUES (1, '{"businessName":"OpenTin","timezone":"America/Edmonton"}') ON CONFLICT(id) DO NOTHING;
        CREATE TABLE IF NOT EXISTS auth_bootstrap (id INTEGER PRIMARY KEY CHECK(id=1), token_hash TEXT NOT NULL);
      `);
      if (await configured()) return;
      if (postgres) {
        if (!bootstrapHash) throw new Error("Set MINUTE_BOOK_SETUP_TOKEN before creating the hosted owner account.");
        await db.prepare("INSERT INTO auth_bootstrap VALUES (1,?) ON CONFLICT(id) DO NOTHING").run(bootstrapHash);
        const saved = await db.prepare("SELECT token_hash FROM auth_bootstrap WHERE id=1").get();
        if (saved.token_hash !== bootstrapHash)
          throw new Error("MINUTE_BOOK_SETUP_TOKEN does not match the persisted owner setup token.");
      } else if (secureCookies && !bootstrapHash) {
        if (dbPath === ":memory:") throw new Error("Hosted in-memory setup requires an explicit setup token.");
        bootstrapTokenPath = `${dbPath}.setup-token`;
        const saved = bootstrapFile(bootstrapTokenPath);
        bootstrapHash = saved.hash; bootstrapStat = saved.stat;
      }
    });
  } catch (error) { await db.close(); throw error; }
  const cookieName = secureCookies ? "__Host-opentin_session" : "opentin_session";
  const user = (id) => db.prepare(`SELECT ${userColumns},password_hash,version FROM auth_users WHERE id=?`).get(id);
  async function liveActor(actor, owner = false) {
    const current = actor && typeof actor.id === "string" ? await user(actor.id) : null;
    if (!current || current.disabled) authError("Sign in to continue.", 401, "AUTH_REQUIRED");
    if (owner && current.role !== "owner") authError("An owner account is required.", 403, "OWNER_REQUIRED");
    return current;
  }
  async function writeEvent(actor, action, workspace, entityId, details = {}) {
    if (typeof action !== "string" || !/^[a-z][a-z0-9_.:-]{2,79}$/.test(action) || !["system", "demo", "store", "gst"].includes(workspace) || typeof entityId !== "string" || !/^[a-zA-Z0-9._:-]{0,128}$/.test(entityId))
      fail("Invalid audit event.");
    const id = randomUUID();
    await db.prepare("INSERT INTO auth_events (id,actor_id,action,workspace,entity_id,details,created_at) VALUES (?,?,?,?,?,?,?)").run(id, actor?.id ?? null, action, workspace, entityId, JSON.stringify(redactedDetails(details)), new Date().toISOString());
    return id;
  }
  async function attempt(keys) {
    const now = Date.now();
    await atomic(async () => {
      await db.prepare("DELETE FROM auth_attempts WHERE started_at <= ?").run(now - attemptWindow);
      await db.prepare("DELETE FROM auth_sessions WHERE expires_at <= ?").run(now);
      for (const [key, limit] of keys) {
        const previous = await db.prepare("SELECT attempts FROM auth_attempts WHERE key=?").get(key);
        if (previous && previous.attempts >= limit)
          authError("Too many sign-in attempts. Try again in 15 minutes.", 429, "AUTH_RATE_LIMITED");
      }
      for (const [key] of keys)
        await db.prepare("INSERT INTO auth_attempts VALUES (?,1,?) ON CONFLICT(key) DO UPDATE SET attempts=auth_attempts.attempts+1").run(key, now);
    });
  }
  async function newSession(current) {
    const token = randomBytes(32).toString("base64url"); const now = Date.now();
    await db.prepare("DELETE FROM auth_sessions WHERE expires_at <= ?").run(now);
    await db.prepare("INSERT INTO auth_sessions VALUES (?,?,?,?,?)").run(sha256(token), current.id, current.version, now, now + sessionLifetime);
    return { user: redactUser(current), token };
  }
  async function saveRoleProfile(id, nextRole, disabled = 0) {
    // Older releases must deny new roles rather than treating a warehouse account as unrestricted staff.
    if (["owner", "staff"].includes(nextRole)) await db.prepare("DELETE FROM auth_role_profiles WHERE user_id=?").run(id);
    else {
      await db.prepare("INSERT INTO auth_role_profiles (user_id,role,disabled) VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET role=excluded.role,disabled=excluded.disabled").run(id, nextRole, disabled);
      await db.prepare("UPDATE auth_users SET disabled=1 WHERE id=?").run(id);
    }
  }
  function requestToken(request) {
    const header = request?.headers?.cookie;
    if (typeof header !== "string" || header.length > 8192) return null;
    const values = header.split(";").map((part) => part.trim()).filter((part) => part.startsWith(`${cookieName}=`));
    if (values.length !== 1) return null;
    const token = values[0].slice(cookieName.length + 1);
    return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
  }
  async function session(request) {
    const token = requestToken(request);
    const row = token ? await db.prepare("SELECT user_id,user_version FROM auth_sessions WHERE token_hash=? AND expires_at>?").get(sha256(token), Date.now()) : null;
    const current = row ? await user(row.user_id) : null;
    return { configured: await configured(), user: current && !current.disabled && current.version === row.user_version ? redactUser(current) : null };
  }
  async function requireUser(request, { owner = false } = {}) {
    const current = (await session(request)).user;
    if (!current) authError("Sign in to continue.", 401, "AUTH_REQUIRED");
    if (owner && current.role !== "owner") authError("An owner account is required.", 403, "OWNER_REQUIRED");
    return current;
  }
  async function setup(body) {
    fields(body, ["username", "displayName", "password", "setupToken"]);
    if (await configured()) authError("The owner account is already configured. Sign in instead.", 409, "ALREADY_CONFIGURED");
    await attempt([["setup", 10]]);
    if (bootstrapHash && (typeof body.setupToken !== "string" || body.setupToken.length > 512 || !timingSafeEqual(Buffer.from(bootstrapHash, "hex"), Buffer.from(sha256(body.setupToken), "hex"))))
      authError("Enter the private setup token from the server.", 403, "SETUP_TOKEN_REQUIRED");
    const loginName = username(body.username); const displayName = name(body.displayName);
    const encoded = await hashPassword(body.password);
    const result = await atomic(async () => {
      if (await configured()) authError("The owner account is already configured. Sign in instead.", 409, "ALREADY_CONFIGURED");
      const id = randomUUID(); const now = new Date().toISOString();
      await db.prepare("INSERT INTO auth_users (id,username,display_name,role,password_hash,created_at,updated_at) VALUES (?,?,?,'owner',?,?,?)").run(id, loginName, displayName, encoded, now, now);
      await db.prepare("DELETE FROM auth_bootstrap").run();
      const current = await user(id); await writeEvent(current, "auth.setup", "system", id);
      return newSession(current);
    });
    if (bootstrapTokenPath && bootstrapStat) {
      try {
        const current = lstatSync(bootstrapTokenPath);
        if (current.isFile() && current.ino === bootstrapStat.ino && current.dev === bootstrapStat.dev) unlinkSync(bootstrapTokenPath);
      } catch { /* A remaining token is unusable once setup has completed. */ }
    }
    return result;
  }
  async function login(body) {
    fields(body, ["username", "password"]);
    const loginName = username(body.username); const supplied = password(body.password);
    const accountKey = `login:${sha256(loginName)}`;
    await attempt([["login:all", 120], [accountKey, 10]]);
    const candidate = await db.prepare(`SELECT ${userColumns},password_hash,version FROM auth_users WHERE username=?`).get(loginName);
    const valid = await verifyPassword(supplied, candidate?.password_hash);
    return (await atomic(async () => {
      const current = candidate ? await user(candidate.id) : null;
      if (!valid || !current || current.disabled || current.version !== candidate.version) {
        await writeEvent(null, "auth.login_failed", "system", "");
        return null;
      }
      await db.prepare("DELETE FROM auth_attempts WHERE key=?").run(accountKey);
      await writeEvent(current, "auth.login", "system", current.id);
      return newSession(current);
    })) || authError("Username or password is incorrect.", 401, "INVALID_CREDENTIALS");
  }
  async function logout(request) {
    const token = requestToken(request); if (!token) return;
    await atomic(async () => {
      const current = (await session(request)).user;
      await db.prepare("DELETE FROM auth_sessions WHERE token_hash=?").run(sha256(token));
      if (current) await writeEvent(current, "auth.logout", "system", current.id);
    });
  }
  async function users() { return (await db.prepare(`SELECT ${userColumns} FROM auth_users ORDER BY created_at,id`).all()).map(redactUser); }
  async function addUser(body, actor) {
    const authorized = await liveActor(actor, true); fields(body, ["username", "displayName", "password", "role"]);
    const loginName = username(body.username); const displayName = name(body.displayName); const nextRole = role(body.role);
    if (await db.prepare("SELECT id FROM auth_users WHERE username=?").get(loginName)) authError("That username is already in use.", 409, "USERNAME_EXISTS");
    const encoded = await hashPassword(body.password);
    return atomic(async () => {
      const owner = await liveActor(actor, true);
      if (owner.version !== authorized.version) authError("The account changed. Sign in again.", 409, "ACCOUNT_CHANGED");
      if ((await db.prepare("SELECT COUNT(*) AS count FROM auth_users").get()).count >= 50) fail("This business supports up to 50 accounts.", 409);
      if (await db.prepare("SELECT id FROM auth_users WHERE username=?").get(loginName)) authError("That username is already in use.", 409, "USERNAME_EXISTS");
      const id = randomUUID(); const now = new Date().toISOString();
      await db.prepare("INSERT INTO auth_users (id,username,display_name,role,password_hash,created_at,updated_at) VALUES (?,?,?,?,?,?,?)").run(id, loginName, displayName, ["owner", "staff"].includes(nextRole) ? nextRole : "staff", encoded, now, now);
      await saveRoleProfile(id, nextRole);
      await writeEvent(owner, "auth.user_created", "system", id, { role: nextRole }); return redactUser(await user(id));
    });
  }
  async function updateUser(id, body, actor) {
    const authorized = await liveActor(actor, true); fields(body, ["displayName", "role", "disabled", "password"]);
    if (typeof id !== "string" || !await user(id)) fail("Account not found.", 404);
    if (!Object.keys(body).length) fail("Choose an account field to update.");
    if (body.displayName !== undefined) name(body.displayName);
    if (body.role !== undefined) role(body.role);
    if (body.disabled !== undefined && typeof body.disabled !== "boolean") fail("Disabled must be true or false.");
    const encoded = body.password === undefined ? null : await hashPassword(body.password);
    return atomic(async () => {
      const owner = await liveActor(actor, true); const current = await user(id);
      if (owner.version !== authorized.version) authError("The account changed. Sign in again.", 409, "ACCOUNT_CHANGED");
      const nextRole = body.role ?? current.role; const disabled = body.disabled === undefined ? current.disabled : Number(body.disabled);
      if (current.role === "owner" && !current.disabled && (nextRole !== "owner" || disabled) && (await db.prepare("SELECT COUNT(*) AS count FROM auth_users WHERE role='owner' AND disabled=0").get()).count <= 1)
        authError("Keep at least one enabled owner account.", 409, "LAST_OWNER");
      await db.prepare("UPDATE auth_users SET display_name=?,role=?,disabled=?,password_hash=?,version=version+1,updated_at=? WHERE id=?").run(body.displayName === undefined ? current.displayName : name(body.displayName), ["owner", "staff"].includes(nextRole) ? nextRole : "staff", disabled, encoded ?? current.password_hash, new Date().toISOString(), id);
      await saveRoleProfile(id, nextRole, disabled);
      await db.prepare("DELETE FROM auth_sessions WHERE user_id=?").run(id);
      await writeEvent(owner, "auth.user_updated", "system", id, { changedFields: Object.keys(body), role: nextRole, disabled: Boolean(disabled) });
      return redactUser(await user(id));
    });
  }
  async function changePassword(body, actor, request) {
    fields(body, ["currentPassword", "newPassword"]);
    const current = await liveActor(actor);
    if ((await requireUser(request)).id !== current.id) authError("Sign in to change your password.", 401, "AUTH_REQUIRED");
    await attempt([[`password:${current.id}`, 10]]);
    if (!await verifyPassword(password(body.currentPassword), current.password_hash)) authError("The current password is incorrect.", 401, "INVALID_CREDENTIALS");
    const encoded = await hashPassword(body.newPassword);
    return atomic(async () => {
      const fresh = await liveActor(actor);
      if (fresh.version !== current.version || (await requireUser(request)).id !== fresh.id) authError("The account changed. Sign in again.", 409, "ACCOUNT_CHANGED");
      await db.prepare("UPDATE auth_users SET password_hash=?,version=version+1,updated_at=? WHERE id=?").run(encoded, new Date().toISOString(), fresh.id);
      await db.prepare("DELETE FROM auth_sessions WHERE user_id=?").run(fresh.id);
      await db.prepare("DELETE FROM auth_attempts WHERE key=?").run(`password:${fresh.id}`);
      await writeEvent(fresh, "auth.password_changed", "system", fresh.id);
      return newSession(await user(fresh.id));
    });
  }
  async function businessSettings() { return JSON.parse((await db.prepare("SELECT value FROM auth_settings WHERE id=1").get()).value); }
  async function saveBusinessSettings(body, actor) {
    fields(body, ["businessName", "timezone"]);
    if (!Object.keys(body).length) fail("Choose a business setting to update.");
    const changes = {};
    if (body.businessName !== undefined) changes.businessName = name(body.businessName, "Business name");
    if (body.timezone !== undefined) {
      if (typeof body.timezone !== "string" || body.timezone.length > 80) fail("Choose a valid IANA timezone.");
      try { changes.timezone = new Intl.DateTimeFormat("en-CA", { timeZone: body.timezone }).resolvedOptions().timeZone; }
      catch { fail("Choose a valid IANA timezone."); }
    }
    return atomic(async () => {
      const owner = await liveActor(actor, true); const next = { ...await businessSettings(), ...changes };
      await db.prepare("UPDATE auth_settings SET value=? WHERE id=1").run(JSON.stringify(next));
      await writeEvent(owner, "business.settings_updated", "system", "", { changedFields: Object.keys(body) }); return next;
    });
  }
  return {
    database: db, bootstrapTokenPath, setupTokenRequired: Boolean(bootstrapHash), session, setup, login, logout, requireUser, users, addUser, updateUser, changePassword, businessSettings, saveBusinessSettings,
    async identityLogin({ issuer, subject, sid = null }) {
      return atomic(async () => {
        const link = await db.prepare("SELECT user_id FROM auth_identities WHERE issuer=? AND subject=?").get(issuer, subject);
        const current = link ? await user(link.user_id) : null;
        if (!current || current.disabled) authError("This identity is not linked to an enabled staff account.", 403, "IDENTITY_NOT_LINKED");
        const result = await newSession(current);
        await db.prepare("INSERT INTO auth_identity_sessions (token_hash,issuer,subject,sid) VALUES (?,?,?,?)").run(sha256(result.token), issuer, subject, sid);
        await writeEvent(current, "auth.identity_login", "system", current.id);
        return result;
      });
    },
    async requireActor(actor, { owner = false } = {}) { return redactUser(await liveActor(actor, owner)); },
    async revokeUserSessions(id) {
      await db.prepare("DELETE FROM auth_sessions WHERE user_id=?").run(id);
    },
    cookie(token) {
      if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error("Invalid session token.");
      return `${cookieName}=${token}; Path=/; HttpOnly; SameSite=${sameSite}; Max-Age=${sessionLifetime / 1000}${secureCookies ? "; Secure" : ""}`;
    },
    clearCookie() { return `${cookieName}=; Path=/; HttpOnly; SameSite=${sameSite}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${secureCookies ? "; Secure" : ""}`; },
    async audit(actor, action, workspace, entityId, details) {
      // Record accepted operations even if their actor was subsequently disabled.
      return atomic(async () => {
        const historicalActor = actor && typeof actor.id === "string" ? await user(actor.id) : null;
        if (!historicalActor) fail("The audit actor was not found.");
        return writeEvent(historicalActor, action, workspace, entityId, details);
      });
    },
    async events({ limit = 100 } = {}) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) fail("Choose an audit limit between 1 and 500.");
      return (await db.prepare("SELECT e.id,e.actor_id AS actorId,u.username AS actorUsername,u.display_name AS actorName,e.action,e.workspace,e.entity_id AS entityId,e.details,e.created_at AS createdAt FROM auth_events e LEFT JOIN auth_users u ON u.id=e.actor_id ORDER BY e.created_at DESC,e.rowid DESC LIMIT ?").all(limit)).map((event) => ({ ...event, details: JSON.parse(event.details) }));
    },
    async close() { await db.close(); },
  };
}

// Existing database access is recovery authority. Never expose this through HTTP.
export async function recoverOwnerAccount({ dbPath, databaseUrl, namespace = "minute_book_auth", username: value, password: supplied }) {
  if (!databaseUrl && !lstatSync(dbPath).isFile()) throw new Error("Choose an existing account database.");
  const loginName = username(value); const encoded = await hashPassword(supplied);
  const auth = await createAuth({ dbPath, databaseUrl, namespace }); const db = auth.database;
  try {
    return await db.transaction(async () => {
      const current = await db.prepare(`SELECT ${userColumns} FROM auth_users WHERE username=?`).get(loginName);
      if (!current) fail("Account not found.", 404);
      await db.prepare("UPDATE auth_users SET role='owner',disabled=0,password_hash=?,version=version+1,updated_at=? WHERE id=?").run(encoded, new Date().toISOString(), current.id);
      await db.prepare("DELETE FROM auth_role_profiles WHERE user_id=?").run(current.id);
      await db.prepare("DELETE FROM auth_sessions").run();
      await db.prepare("DELETE FROM auth_attempts").run();
      const recovered = (await auth.users()).find((account) => account.id === current.id);
      await auth.audit(recovered, "auth.owner_recovered", "system", current.id);
      return recovered;
    });
  } finally { await auth.close(); }
}
