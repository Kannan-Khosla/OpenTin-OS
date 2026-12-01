import { createHash, randomBytes } from "node:crypto";
import * as oidc from "openid-client";
import { createRemoteJWKSet, jwtVerify } from "jose";

const lifetime = 5 * 60 * 1000;
const hash = (value) => createHash("sha256").update(value).digest("hex");
const random = () => randomBytes(32).toString("base64url");
const fail = (message, status = 400, code = "IDENTITY_INVALID") => { throw Object.assign(new Error(message), { status, code }); };
const loopback = (url) => ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);

export function identityConfiguration(env = process.env) {
  if (env.MINUTE_BOOK_OIDC_ENABLED !== "true") return null;
  const local = env.MINUTE_BOOK_OIDC_ALLOW_LOCALHOST === "true" && env.NODE_ENV !== "production" && !env.DYNO;
  const readUrl = (value, label, callback = false) => {
    let url;
    try { url = new URL(value); } catch { fail(`Configure a valid ${label}.`, 503, "IDENTITY_CONFIGURATION"); }
    if (url.username || url.password || url.search || url.hash || (url.protocol !== "https:" && !(local && url.protocol === "http:" && loopback(url))))
      fail(`Configure a secure ${label}.`, 503, "IDENTITY_CONFIGURATION");
    if (callback && url.pathname !== "/api/auth/oidc/callback") fail("The identity callback path must be /api/auth/oidc/callback.", 503, "IDENTITY_CONFIGURATION");
    return url;
  };
  const issuer = readUrl(env.MINUTE_BOOK_OIDC_ISSUER, "identity issuer");
  const callback = readUrl(env.MINUTE_BOOK_OIDC_CALLBACK_URL, "identity callback", true);
  const clientId = env.MINUTE_BOOK_OIDC_CLIENT_ID;
  const secret = env.MINUTE_BOOK_OIDC_CLIENT_SECRET;
  if (typeof clientId !== "string" || !clientId || clientId.length > 255 || typeof secret !== "string" || secret.length < 16 || secret.length > 4096)
    fail("Configure the staff identity client ID and secret.", 503, "IDENTITY_CONFIGURATION");
  if ((issuer.protocol === "http:" || callback.protocol === "http:") && !(loopback(issuer) && loopback(callback)))
    fail("Local identity testing requires both issuer and callback on loopback.", 503, "IDENTITY_CONFIGURATION");
  return { issuer: env.MINUTE_BOOK_OIDC_ISSUER, callback: callback.href, origin: callback.origin, clientId, secret, local, secure: callback.protocol === "https:" };
}

export function safeIdentityReturn(value = "/") {
  if (typeof value !== "string" || value.length > 2048 || !/^\/(?:[?#]|$|inventory\/|analytics\/|crm\/)/.test(value) || /[\\\u0000-\u0020\u007f]/.test(value))
    fail("Choose a return destination inside OpenTin OS.");
  const url = new URL(value, "https://minute-book.invalid");
  let decoded;
  try { decoded = decodeURIComponent(url.pathname); } catch { fail("Choose a return destination inside OpenTin OS."); }
  if (url.origin !== "https://minute-book.invalid" || !(url.pathname === "/" || url.pathname.startsWith('/inventory/') || url.pathname.startsWith('/analytics/') || url.pathname.startsWith('/crm/')) || /[\\\u0000-\u0020\u007f]/.test(decoded)) fail("Choose a return destination inside OpenTin OS.");
  return `${url.pathname}${url.search}${url.hash}`;
}

export async function createWorkspaceIdentity({ auth, env = process.env, now = Date.now } = {}) {
  const settings = identityConfiguration(env);
  const db = auth.database;
  const cookieName = settings?.secure ? "__Host-opentin_identity" : "opentin_identity";
  const cookie = (value, seconds) => `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${settings?.secure ? "; Secure" : ""}`;
  const clearCookie = () => cookie("", 0);
  function required() { if (!settings) fail("Shared staff sign-in is not configured. Use your existing account.", 503, "IDENTITY_DISABLED"); }
  let discovered;
  async function configuration() {
    required();
    if (!discovered) {
      discovered = oidc.discovery(new URL(settings.issuer), settings.clientId, settings.secret, undefined, {
        timeout: 10,
        execute: settings.local ? [oidc.allowInsecureRequests] : [],
      }).then((client) => {
        const metadata = client.serverMetadata();
        for (const key of ["authorization_endpoint", "token_endpoint", "jwks_uri", "end_session_endpoint"]) {
          if (!metadata[key] && key === "end_session_endpoint") continue;
          const endpoint = new URL(metadata[key]);
          if (endpoint.username || endpoint.password || endpoint.hash || (endpoint.protocol !== "https:" && !(settings.local && endpoint.protocol === "http:" && loopback(endpoint))))
            fail("The identity provider returned an unsafe endpoint.", 503, "IDENTITY_CONFIGURATION");
        }
        oidc.enableNonRepudiationChecks(client);
        return client;
      }).catch(() => { discovered = undefined; fail("Staff sign-in is unavailable. Use your existing account or try again.", 503, "IDENTITY_UNAVAILABLE"); });
    }
    return discovered;
  }
  function browserToken(request) {
    const header = request?.headers?.cookie;
    if (typeof header !== "string" || header.length > 8192) return null;
    const values = header.split(";").map((part) => part.trim()).filter((part) => part.startsWith(`${cookieName}=`));
    const token = values.length === 1 ? values[0].slice(cookieName.length + 1) : "";
    return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
  }
  function identityInput(body, allowUser = true) {
    required();
    const allowed = allowUser ? ["userId", "issuer", "subject"] : ["issuer", "subject"];
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((key) => !allowed.includes(key)) || body.issuer !== settings.issuer || typeof body.subject !== "string" || !body.subject || body.subject.length > 255 || /[\u0000-\u001f\u007f]/.test(body.subject)) fail("Choose an identity from the configured issuer.");
    if (allowUser && (typeof body.userId !== "string" || !body.userId)) fail("Choose an existing staff account.");
  }
  return {
    status() { return { enabled: Boolean(settings), configured: Boolean(settings), providerLabel: "OpenTin staff sign-in", startUrl: settings ? "/api/auth/oidc/start" : null }; },
    clearCookie,
    async start(request, { returnTo = "/" } = {}) {
      required();
      const destination = safeIdentityReturn(returnTo);
      const client = await configuration();
      const state = random(); const browser = random(); const nonce = oidc.randomNonce(); const verifier = oidc.randomPKCECodeVerifier();
      await db.transaction(async () => {
        await db.prepare("DELETE FROM auth_identity_flows WHERE expires_at<=?").run(now());
        const count = await db.prepare("SELECT COUNT(*) AS count FROM auth_identity_flows").get();
        if (count.count >= 500) fail("Too many staff sign-in requests. Try again shortly.", 429, "IDENTITY_RATE_LIMITED");
        await db.prepare("INSERT INTO auth_identity_flows VALUES (?,?,?,?,?,?,?)").run(hash(state), hash(browser), verifier, nonce, settings.issuer, destination, now() + lifetime);
      });
      const location = oidc.buildAuthorizationUrl(client, {
        redirect_uri: settings.callback, response_type: "code", scope: "openid", state, nonce,
        code_challenge: await oidc.calculatePKCECodeChallenge(verifier), code_challenge_method: "S256",
      }).href;
      return { location, cookie: cookie(browser, lifetime / 1000) };
    },
    async callback(request, currentUrl) {
      required();
      const url = new URL(currentUrl, settings.origin);
      const callback = new URL(settings.callback);
      if (url.origin !== callback.origin || url.pathname !== callback.pathname || url.hash || url.searchParams.getAll("state").length !== 1 || url.searchParams.getAll("code").length > 1)
        fail("This staff sign-in callback is invalid.");
      const state = url.searchParams.get("state"); const browser = browserToken(request);
      if (!state || !/^[A-Za-z0-9_-]{43}$/.test(state) || !browser) fail("Staff sign-in expired. Start again.", 400, "IDENTITY_EXPIRED");
      const flow = await db.transaction(async () => {
        const found = await db.prepare("SELECT * FROM auth_identity_flows WHERE state_hash=? AND browser_hash=? AND expires_at>?").get(hash(state), hash(browser), now());
        if (!found || found.issuer !== settings.issuer) fail("Staff sign-in expired. Start again.", 400, "IDENTITY_EXPIRED");
        await db.prepare("DELETE FROM auth_identity_flows WHERE state_hash=?").run(hash(state));
        return found;
      });
      let claims;
      try {
        const tokens = await oidc.authorizationCodeGrant(await configuration(), url, { pkceCodeVerifier: flow.verifier, expectedState: state, expectedNonce: flow.nonce, idTokenExpected: true });
        claims = tokens.claims();
      } catch { fail("Staff sign-in could not be verified. Start again.", 401, "IDENTITY_VERIFICATION_FAILED"); }
      identityInput({ issuer: claims?.iss, subject: claims?.sub }, false);
      if (claims.sid !== undefined && (typeof claims.sid !== "string" || !claims.sid || claims.sid.length > 255)) fail("The staff session could not be verified.", 401);
      const result = await auth.identityLogin({ issuer: claims.iss, subject: claims.sub, sid: claims.sid ?? null });
      return { ...result, returnTo: safeIdentityReturn(flow.return_to), clearCookie: clearCookie() };
    },
    async links(actor) {
      await auth.requireActor(actor, { owner: true });
      return db.prepare("SELECT issuer,subject,user_id AS userId,created_at AS createdAt FROM auth_identities ORDER BY created_at,user_id").all();
    },
    async link(body, actor) {
      identityInput(body);
      return db.transaction(async () => {
        const owner = await auth.requireActor(actor, { owner: true });
        const current = (await auth.users()).find((account) => account.id === body.userId && !account.disabled);
        if (!current) fail("Choose an enabled staff account.", 404);
        const existing = await db.prepare("SELECT user_id,subject FROM auth_identities WHERE issuer=? AND (subject=? OR user_id=?)").get(body.issuer, body.subject, body.userId);
        if (existing && (existing.user_id !== body.userId || existing.subject !== body.subject)) fail("This account or identity is already linked. Unlink it first.", 409, "IDENTITY_ALREADY_LINKED");
        await db.prepare("INSERT INTO auth_identities VALUES (?,?,?,?) ON CONFLICT(issuer,subject) DO NOTHING").run(body.issuer, body.subject, body.userId, new Date(now()).toISOString());
        await auth.revokeUserSessions(body.userId);
        await auth.audit(owner, "auth.identity_linked", "system", body.userId);
        return { userId: body.userId, issuer: body.issuer, subject: body.subject };
      });
    },
    async unlink(body, actor) {
      identityInput(body, false);
      return db.transaction(async () => {
        const owner = await auth.requireActor(actor, { owner: true });
        const link = await db.prepare("SELECT user_id FROM auth_identities WHERE issuer=? AND subject=?").get(body.issuer, body.subject);
        if (!link) fail("Staff identity link not found.", 404);
        await db.prepare("DELETE FROM auth_identities WHERE issuer=? AND subject=?").run(body.issuer, body.subject);
        await auth.revokeUserSessions(link.user_id);
        await auth.audit(owner, "auth.identity_unlinked", "system", link.user_id);
        return { userId: link.user_id };
      });
    },
    async logout(request) {
      await auth.logout(request);
      if (!settings) return { location: null };
      try {
        const client = await configuration();
        if (!client.serverMetadata().end_session_endpoint) return { location: null };
        return { location: oidc.buildEndSessionUrl(client, { client_id: settings.clientId, post_logout_redirect_uri: `${settings.origin}/` }).href };
      } catch { return { location: null }; }
    },
    async backchannelLogout(token) {
      required();
      if (typeof token !== "string" || token.length > 16384) fail("Invalid staff logout notification.", 400);
      let payload;
      try {
        const metadata = (await configuration()).serverMetadata();
        const result = await jwtVerify(token, createRemoteJWKSet(new URL(metadata.jwks_uri)), { issuer: settings.issuer, audience: settings.clientId, algorithms: ["RS256", "ES256", "PS256", "EdDSA"], requiredClaims: ["iss", "aud", "iat", "jti"], maxTokenAge: "5m", clockTolerance: 5 });
        payload = result.payload;
        if (payload.nonce !== undefined || typeof payload.jti !== "string" || !payload.jti || payload.jti.length > 255 || !payload.events || typeof payload.events !== "object" || !Object.hasOwn(payload.events, "http://schemas.openid.net/event/backchannel-logout") || (!payload.sub && !payload.sid) || (payload.sub !== undefined && (typeof payload.sub !== "string" || payload.sub.length > 255)) || (payload.sid !== undefined && (typeof payload.sid !== "string" || payload.sid.length > 255))) throw new Error("Invalid logout claims");
      } catch { fail("The staff logout notification could not be verified.", 401, "IDENTITY_LOGOUT_INVALID"); }
      return db.transaction(async () => {
        await db.prepare("DELETE FROM auth_identity_logout_replays WHERE expires_at<=?").run(now());
        const digest = hash(`${settings.issuer}\0${payload.jti}`);
        if (await db.prepare("SELECT token_hash FROM auth_identity_logout_replays WHERE token_hash=?").get(digest)) return { revoked: 0 };
        await db.prepare("INSERT INTO auth_identity_logout_replays VALUES (?,?)").run(digest, now() + 10 * 60 * 1000);
        const result = await db.prepare("DELETE FROM auth_sessions WHERE token_hash IN (SELECT token_hash FROM auth_identity_sessions WHERE issuer=? AND (CAST(? AS TEXT) IS NULL OR subject=?) AND (CAST(? AS TEXT) IS NULL OR sid=?))").run(settings.issuer, payload.sub ?? null, payload.sub ?? null, payload.sid ?? null, payload.sid ?? null);
        return { revoked: Number(result.changes) };
      });
    },
  };
}
