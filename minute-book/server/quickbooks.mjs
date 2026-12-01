import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

const AUTHORIZE_URL = "https://appcenter.intuit.com/connect/oauth2";
const TOKEN_URL = "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer";
const REVOKE_URL = "https://developer.api.intuit.com/v2/oauth2/tokens/revoke";
const API_ORIGINS = {
  sandbox: "https://sandbox-quickbooks.api.intuit.com",
  production: "https://quickbooks.api.intuit.com"
};
const REFERENCES = new Set(["Account", "TaxCode", "Vendor", "Customer", "Item"]);
const FINANCIAL_ENTITIES = new Set(["Purchase", "Bill", "Invoice", "SalesReceipt", "RefundReceipt", "CreditMemo", "JournalEntry"]);
const REPORTS = Object.freeze({
  ProfitAndLoss: "ProfitAndLoss", BalanceSheet: "BalanceSheet", TrialBalance: "TrialBalance",
  CashFlow: "CashFlow", GeneralLedger: "GeneralLedger", APAgingSummary: "AgedPayables", ARAgingSummary: "AgedReceivables"
});
const CONTEXT = Buffer.from("OpenTin OS QuickBooks connection v1");
const REQUEST_TIMEOUT_MS = 10000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const DAY = 86400000;
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const hash = value => createHash("sha256").update(value).digest("hex");
const fail = (status, message, code = "QBO_INVALID_REQUEST") => Object.assign(new Error(message), { status, code });

function settingsCipher(key) {
  if (typeof key !== "string" || !/^[A-Za-z0-9+/]{43}=$/.test(key) || Buffer.from(key, "base64").length !== 32 || Buffer.from(key, "base64").toString("base64") !== key) {
    throw new Error("MINUTE_BOOK_SETTINGS_KEY must be a base64-encoded 32-byte key.");
  }
  const bytes = Buffer.from(key, "base64");
  return {
    encrypt(value) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", bytes, iv);
      cipher.setAAD(CONTEXT);
      const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
    },
    decrypt(value) {
      const encrypted = Buffer.from(value, "base64");
      if (encrypted.length < 29 || encrypted.length > 32768 || encrypted.toString("base64") !== value) throw new Error("Unreadable accounting authorization.");
      const decipher = createDecipheriv("aes-256-gcm", bytes, encrypted.subarray(0, 12));
      decipher.setAAD(CONTEXT);
      decipher.setAuthTag(encrypted.subarray(12, 28));
      return JSON.parse(Buffer.concat([decipher.update(encrypted.subarray(28)), decipher.final()]).toString("utf8"));
    }
  };
}

function origin(value, environment) {
  if (!value) return null;
  let url;
  try { url = new URL(value); } catch { throw new Error("QuickBooks requires a valid public origin."); }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback && environment === "sandbox")) || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("QuickBooks requires an HTTPS origin, or sandbox HTTP loopback for local development.");
  }
  return url.origin;
}

function date(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw fail(400, "Use calendar dates in YYYY-MM-DD format.");
  const parsed = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== value) throw fail(400, "Use a valid calendar date.");
  return parsed;
}

function range(from, to, required = false) {
  if (required && (from === undefined || to === undefined)) throw fail(400, "Choose a report start and end date.");
  const start = from === undefined ? undefined : date(from);
  const end = to === undefined ? undefined : date(to);
  if (start !== undefined && end !== undefined && (end < start || end - start > 185 * DAY)) throw fail(400, "Choose an ordered date range of at most 186 days.");
}

function options(value, allowed) {
  if (!object(value) || Object.keys(value).some(key => !allowed.includes(key))) throw fail(400, "Unsupported QuickBooks request options.");
}

function tokenResponse(body, previous = {}) {
  const token = value => typeof value === "string" && value.length > 0 && value.length <= 8192 && !/[\u0000-\u0020\u007f]/.test(value);
  const duration = value => Number.isSafeInteger(value) && value > 0 && value <= 160000000;
  if (!object(body) || !token(body.access_token) || !token(body.refresh_token) || typeof body.token_type !== "string" || body.token_type.toLowerCase() !== "bearer" || !duration(body.expires_in) || body.expires_in > 86400 || !duration(body.x_refresh_token_expires_in)) {
    throw fail(502, "QuickBooks returned an invalid authorization response.", "QBO_INVALID_RESPONSE");
  }
  if (body.x_refresh_token_hard_expires_in !== undefined && !duration(body.x_refresh_token_hard_expires_in)) throw fail(502, "QuickBooks returned an invalid authorization response.", "QBO_INVALID_RESPONSE");
  const now = Date.now();
  const hardExpiry = body.x_refresh_token_hard_expires_in ? now + body.x_refresh_token_hard_expires_in * 1000 : previous.refreshHardExpiresAt;
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    accessExpiresAt: now + body.expires_in * 1000,
    refreshExpiresAt: Math.min(now + body.x_refresh_token_expires_in * 1000, hardExpiry || Infinity),
    ...(hardExpiry ? { refreshHardExpiresAt: hardExpiry } : {})
  };
}

async function responseJson(response, maximum, allowEmpty) {
  if (!response || !Number.isInteger(response.status) || response.status < 100 || response.status > 599 || response.redirected || response.status >= 300 && response.status < 400) {
    throw fail(502, "QuickBooks returned an invalid or redirected response.", "QBO_INVALID_RESPONSE");
  }
  const declared = response.headers?.get("content-length");
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > maximum)) {
    await response.body?.cancel?.();
    throw fail(502, "QuickBooks response exceeded the safe size limit.", "QBO_INVALID_RESPONSE");
  }
  let total = 0;
  const chunks = [];
  if (!response.body || typeof response.body[Symbol.asyncIterator] !== "function") {
    if (response.status === 204 && allowEmpty) return null;
    throw fail(502, "QuickBooks returned an unreadable response.", "QBO_INVALID_RESPONSE");
  }
  for await (const chunk of response.body) {
    total += chunk.byteLength;
    if (total > maximum) throw fail(502, "QuickBooks response exceeded the safe size limit.", "QBO_INVALID_RESPONSE");
    chunks.push(Buffer.from(chunk));
  }
  if (!total && allowEmpty && response.status >= 200 && response.status < 300) return null;
  if (!/\bapplication\/json\b/i.test(response.headers?.get("content-type") || "")) throw fail(502, "QuickBooks returned an unsupported response format.", "QBO_INVALID_RESPONSE");
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw fail(502, "QuickBooks returned invalid JSON.", "QBO_INVALID_RESPONSE"); }
  if (!object(body)) throw fail(502, "QuickBooks returned an invalid response.", "QBO_INVALID_RESPONSE");
  return body;
}

export async function initializeQuickBooks(database) {
  await database.exec(`
    CREATE TABLE IF NOT EXISTS accounting_connection (
      id TEXT PRIMARY KEY CHECK (id = 'quickbooks'),
      encrypted_settings TEXT NOT NULL DEFAULT '',
      environment TEXT NOT NULL DEFAULT 'sandbox' CHECK (environment IN ('sandbox', 'production')),
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS accounting_oauth_flows (
      state_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      environment TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  await database.prepare("INSERT INTO accounting_connection (id, encrypted_settings, environment, updated_at) VALUES ('quickbooks', '', 'sandbox', ?) ON CONFLICT (id) DO NOTHING").run(new Date().toISOString());
}

export async function createQuickBooks({ database, settingsKey, clientId = "", clientSecret = "", environment = "sandbox", publicOrigin, connectionsEnabled = false, financialWritesEnabled = false, transport = fetch } = {}) {
  if (!Object.hasOwn(API_ORIGINS, environment)) throw new Error("QuickBooks environment must be sandbox or production.");
  if (typeof connectionsEnabled !== "boolean" || typeof financialWritesEnabled !== "boolean" || typeof transport !== "function") throw new Error("Invalid QuickBooks runtime configuration.");
  for (const value of [clientId, clientSecret]) if (typeof value !== "string" || value.length > 2048 || /[\u0000-\u0020\u007f:]/.test(value)) throw new Error("Invalid QuickBooks client configuration.");
  const callbackOrigin = origin(publicOrigin, environment);
  const redirectUri = callbackOrigin ? `${callbackOrigin}/api/accounting/oauth/callback` : null;
  const cipher = settingsKey ? settingsCipher(settingsKey) : null;
  const configured = Boolean(clientId && clientSecret && cipher && redirectUri);
  const clientHash = hash(clientId);
  const basic = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
  await initializeQuickBooks(database);

  async function request(url, init = {}, { oauth = false, allowEmpty = false } = {}) {
    const controller = new AbortController();
    let timer;
    const expired = new Promise((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(fail(504, "QuickBooks did not respond in time.", "QBO_TIMEOUT")); }, REQUEST_TIMEOUT_MS);
    });
    try {
      return await Promise.race([expired, (async () => {
        const response = await transport(url, { ...init, signal: controller.signal, redirect: "error" });
        if (response.status === 429) {
          await response.body?.cancel?.();
          const error = fail(429, "QuickBooks is busy. Try again later.", "QBO_RATE_LIMIT");
          const retry = response.headers?.get("retry-after");
          if (/^\d+$/.test(retry || "")) error.retryAfter = Math.min(Number(retry), 3600);
          throw error;
        }
        if (response.status === 401) {
          await response.body?.cancel?.();
          throw fail(409, "Reconnect the QuickBooks company to continue.", "QBO_RECONNECT");
        }
        if (response.status === 404) {
          await response.body?.cancel?.();
          throw fail(404, "This QuickBooks record is unavailable.", "QBO_NOT_FOUND");
        }
        const body = await responseJson(response, oauth ? 65536 : MAX_BODY_BYTES, allowEmpty);
        if (oauth && response.status === 400 && body?.error === "invalid_grant") throw fail(409, "Reconnect the QuickBooks company to continue.", "QBO_RECONNECT");
        if (!oauth && response.status === 400 && Array.isArray(body?.Fault?.Error) && body.Fault.Error.some(error => error?.code === "610")) throw fail(404, "This QuickBooks record is unavailable.", "QBO_NOT_FOUND");
        if (response.status < 200 || response.status >= 300 || body?.Fault || body?.error) throw fail(response.status >= 500 ? 502 : 422, "QuickBooks could not accept this request. Review the connection and accounting details.", "QBO_PROVIDER_ERROR");
        return body;
      })()]);
    } catch (error) {
      if (error?.code?.startsWith("QBO_")) throw error;
      throw fail(502, "The QuickBooks service could not be reached.", "QBO_UNAVAILABLE");
    } finally { clearTimeout(timer); }
  }

  const enabled = () => {
    if (!connectionsEnabled) throw fail(423, "QuickBooks connections are disabled until the owner configures this integration.", "QBO_CONNECTIONS_DISABLED");
    if (!configured) throw fail(503, "Configure the QuickBooks client, callback origin and persistent settings key first.", "QBO_NOT_CONFIGURED");
  };
  async function load() {
    const row = await database.prepare("SELECT encrypted_settings, environment FROM accounting_connection WHERE id = 'quickbooks'").get();
    if (!row?.encrypted_settings) return null;
    try {
      const value = cipher?.decrypt(row.encrypted_settings);
      if (!object(value) || value.version !== 1 || value.environment !== row.environment || !/^\d{1,30}$/.test(value.realmId) || typeof value.accessToken !== "string" || typeof value.refreshToken !== "string" || !Number.isSafeInteger(value.accessExpiresAt) || !Number.isSafeInteger(value.refreshExpiresAt) || typeof value.clientHash !== "string") throw new Error();
      return value;
    } catch { return { unreadable: true }; }
  }
  const save = value => database.prepare("UPDATE accounting_connection SET encrypted_settings = ?, environment = ?, updated_at = ? WHERE id = 'quickbooks'").run(cipher.encrypt(value), environment, new Date().toISOString());
  function connectionProblem(value) {
    if (!value) return "No QuickBooks company is connected.";
    if (value.unreadable) return "The saved connection cannot be read. Restore the matching settings key or reconnect.";
    if (value.environment !== environment || value.clientHash !== clientHash) return "QuickBooks configuration changed. Reconnect the company.";
    if (value.needsReconnect || value.refreshExpiresAt <= Date.now()) return "Reconnect the QuickBooks company to continue.";
    return null;
  }
  async function status() {
    const saved = await load();
    const problem = connectionProblem(saved);
    return {
      configured, connectionsEnabled, connected: Boolean(configured && connectionsEnabled && !problem), environment,
      companyName: saved && !saved.unreadable ? saved.companyName || null : null,
      companyCurrency: saved && !saved.unreadable ? saved.companyCurrency || null : null,
      realmId: saved && !saved.unreadable ? saved.realmId : null,
      lastConnectedAt: saved && !saved.unreadable ? saved.lastConnectedAt || null : null,
      needsReconnect: Boolean(saved && problem), financialWritesEnabled,
      reason: !configured ? "QuickBooks client details, callback origin and a persistent settings key are required." : !connectionsEnabled ? "QuickBooks connections are disabled." : problem
    };
  }
  const flowHash = state => hash(`${state}:${environment}:${redirectUri}:${clientId}`);
  const headers = accessToken => ({ Authorization: `Bearer ${accessToken}`, Accept: "application/json" });
  const apiUrl = (realmId, path) => new URL(`/v3/company/${realmId}/${path}`, API_ORIGINS[environment]);
  const tokenRequest = body => request(TOKEN_URL, { method: "POST", headers: { Authorization: basic, Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body).toString() }, { oauth: true });

  async function access(forceToken, binding = {}) {
    enabled();
    const result = await database.transaction(async () => {
      const saved = await load();
      if (connectionProblem(saved)) return { error: fail(409, "Reconnect the QuickBooks company to continue.", "QBO_RECONNECT") };
      if (binding.realmId && saved.realmId !== binding.realmId || binding.environment && environment !== binding.environment) return { error: fail(409, "The connected QuickBooks company changed. Review this document again.", "QBO_COMPANY_CHANGED") };
      if (saved.accessExpiresAt > Date.now() + 60000 && (!forceToken || forceToken !== saved.accessToken)) return { saved };
      try {
        const rotated = tokenResponse(await tokenRequest({ grant_type: "refresh_token", refresh_token: saved.refreshToken }), saved);
        const updated = { ...saved, ...rotated, needsReconnect: false };
        await save(updated);
        return { saved: updated };
      } catch (error) {
        // A lost refresh response may already have rotated the credential; never retry it blindly.
        if (["QBO_RECONNECT", "QBO_TIMEOUT", "QBO_UNAVAILABLE", "QBO_INVALID_RESPONSE"].includes(error.code) || error.status === 502) await save({ ...saved, needsReconnect: true });
        return { error };
      }
    });
    if (result.error) throw result.error;
    return result.saved;
  }

  async function api(path, init = {}, binding) {
    let saved = await access(undefined, binding);
    try { return await request(apiUrl(saved.realmId, path), { ...init, headers: { ...headers(saved.accessToken), ...init.headers } }); }
    catch (error) {
      if (error.code !== "QBO_RECONNECT") throw error;
      saved = await access(saved.accessToken, binding);
      try { return await request(apiUrl(saved.realmId, path), { ...init, headers: { ...headers(saved.accessToken), ...init.headers } }); }
      catch (secondError) {
        if (secondError.code === "QBO_RECONNECT") await database.transaction(async () => {
          const current = await load();
          if (current?.accessToken === saved.accessToken) await save({ ...current, needsReconnect: true });
        });
        throw secondError;
      }
    }
  }

  return {
    status,
    async start(userId) {
      enabled();
      if (typeof userId !== "string" || !userId || userId.length > 200 || /[\u0000-\u001f\u007f]/.test(userId)) throw fail(400, "A signed-in owner is required.");
      const state = randomBytes(32).toString("hex");
      const now = new Date().toISOString();
      await database.transaction(async () => {
        await database.prepare("DELETE FROM accounting_oauth_flows WHERE expires_at <= ? OR user_id = ?").run(now, userId);
        await database.prepare("INSERT INTO accounting_oauth_flows (state_hash, user_id, environment, expires_at, created_at) VALUES (?, ?, ?, ?, ?)").run(flowHash(state), userId, environment, new Date(Date.now() + 10 * 60000).toISOString(), now);
      });
      const url = new URL(AUTHORIZE_URL);
      url.search = new URLSearchParams({ client_id: clientId, response_type: "code", scope: "com.intuit.quickbooks.accounting", redirect_uri: redirectUri, state }).toString();
      return { url: url.toString() };
    },
    async callback({ userId, state, code, realmId } = {}) {
      enabled();
      if (typeof state !== "string" || !/^[a-f0-9]{64}$/.test(state) || typeof code !== "string" || !code || code.length > 4096 || /[\u0000-\u0020\u007f]/.test(code) || typeof realmId !== "string" || !/^\d{1,30}$/.test(realmId)) throw fail(400, "Invalid QuickBooks authorization callback.");
      const result = await database.transaction(async () => {
        const flow = await database.prepare("SELECT user_id, environment, expires_at FROM accounting_oauth_flows WHERE state_hash = ?").get(flowHash(state));
        if (!flow || flow.user_id !== userId || flow.environment !== environment || flow.expires_at <= new Date().toISOString()) return { error: fail(400, "This QuickBooks connection request expired or does not belong to this owner.", "QBO_INVALID_STATE") };
        // Commit nonce consumption even on provider failure; never exchange one code twice.
        await database.prepare("DELETE FROM accounting_oauth_flows WHERE state_hash = ?").run(flowHash(state));
        try {
          const tokens = tokenResponse(await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: redirectUri }));
          const company = await request(apiUrl(realmId, `companyinfo/${realmId}`), { headers: headers(tokens.accessToken) });
          const preferences = await request(apiUrl(realmId, "preferences"), { headers: headers(tokens.accessToken) });
          if (!object(company.CompanyInfo) || typeof company.CompanyInfo.CompanyName !== "string" || !company.CompanyInfo.CompanyName || company.CompanyInfo.CompanyName.length > 500 || !object(preferences.Preferences)) throw fail(502, "QuickBooks returned invalid company details.", "QBO_INVALID_RESPONSE");
          const currency = preferences.Preferences.CurrencyPrefs?.HomeCurrency?.value;
          if (currency !== undefined && (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency))) throw fail(502, "QuickBooks returned invalid company currency details.", "QBO_INVALID_RESPONSE");
          await save({ version: 1, environment, clientHash, realmId, companyName: company.CompanyInfo.CompanyName, companyCurrency: currency || null, ...tokens, lastConnectedAt: new Date().toISOString(), needsReconnect: false });
          return {};
        } catch (error) { return { error }; }
      });
      if (result.error) throw result.error;
      return status();
    },
    async disconnect() {
      let revokeFailed = false;
      await database.transaction(async () => {
        const saved = await load();
        if (configured && connectionsEnabled && saved && !saved.unreadable && saved.clientHash === clientHash) {
          try { await request(REVOKE_URL, { method: "POST", headers: { Authorization: basic, Accept: "application/json", "Content-Type": "application/json" }, body: JSON.stringify({ token: saved.refreshToken }) }, { oauth: true, allowEmpty: true }); }
          catch { revokeFailed = true; }
        }
        await database.prepare("UPDATE accounting_connection SET encrypted_settings = '', environment = ?, updated_at = ? WHERE id = 'quickbooks'").run(environment, new Date().toISOString());
        await database.prepare("DELETE FROM accounting_oauth_flows").run();
      });
      return { ...await status(), ...(revokeFailed ? { reason: "Disconnected locally. Provider revocation was not confirmed; remove this app from QuickBooks connected apps." } : {}) };
    },
    async read(entity, id) {
      if (!REFERENCES.has(entity) || typeof id !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(id)) throw fail(400, "Choose a valid QuickBooks reference and record ID.");
      const body = await api(`${entity.toLowerCase()}/${id}`);
      const record = body[entity];
      if (!object(record) || record.Id !== id || typeof record.Active !== "boolean" || record.CurrencyRef !== undefined && (!object(record.CurrencyRef) || typeof record.CurrencyRef.value !== "string" || !/^[A-Z]{3}$/.test(record.CurrencyRef.value))) throw fail(502, "QuickBooks returned an invalid reference record.", "QBO_INVALID_RESPONSE");
      return record;
    },
    async query(entity, values = {}) {
      if (!REFERENCES.has(entity) && !FINANCIAL_ENTITIES.has(entity)) throw fail(400, "Unsupported QuickBooks record type.");
      options(values, ["start", "limit", "from", "to"]);
      const { start = 1, limit = 100, from, to } = values;
      if (!Number.isSafeInteger(start) || start < 1 || start > 1000000 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw fail(400, "Choose a valid page position and a page size from 1 to 100.");
      if (REFERENCES.has(entity) && (from !== undefined || to !== undefined)) throw fail(400, "Date filters are only supported for financial records.");
      range(from, to);
      const filters = [from === undefined ? "" : `TxnDate >= '${from}'`, to === undefined ? "" : `TxnDate <= '${to}'`].filter(Boolean);
      const query = `SELECT * FROM ${entity}${filters.length ? ` WHERE ${filters.join(" AND ")}` : ""} STARTPOSITION ${start} MAXRESULTS ${limit + 1}`;
      const body = await api(`query?${new URLSearchParams({ query })}`);
      const response = body.QueryResponse;
      if (!object(response)) throw fail(502, "QuickBooks returned an invalid record list.", "QBO_INVALID_RESPONSE");
      const records = response[entity] ?? [];
      if (!Array.isArray(records) || records.length > limit + 1 || records.some(record => !object(record) || typeof record.Id !== "string" || !record.Id || record.Id.length > 100)) throw fail(502, "QuickBooks returned an invalid record list.", "QBO_INVALID_RESPONSE");
      const hasMore = records.length > limit;
      return { items: records.slice(0, limit), hasMore, nextStart: hasMore ? start + limit : null };
    },
    async report(name, values = {}) {
      if (!Object.hasOwn(REPORTS, name)) throw fail(400, "Unsupported QuickBooks report.");
      options(values, ["from", "to", "basis"]);
      const { from, to, basis = "Accrual" } = values;
      range(from, to, true);
      if (!["Cash", "Accrual"].includes(basis)) throw fail(400, "Choose Cash or Accrual accounting basis.");
      const aging = name === "APAgingSummary" || name === "ARAgingSummary";
      const parameters = aging ? { report_date: to, aging_method: "Report_Date" } : { start_date: from, end_date: to, accounting_method: basis };
      const body = await api(`reports/${REPORTS[name]}?${new URLSearchParams(parameters)}`);
      if (!object(body.Header) || !object(body.Columns) || !object(body.Rows)) throw fail(502, "QuickBooks returned an invalid report.", "QBO_INVALID_RESPONSE");
      return { Header: body.Header, Columns: body.Columns, Rows: body.Rows };
    },
    async create(entity, payload, requestId, binding = {}) {
      if (!financialWritesEnabled) throw fail(423, "Financial posting is disabled. This release only prepares and reviews accounting drafts.", "QBO_FINANCIAL_WRITES_DISABLED");
      options(binding, ["realmId", "environment"]);
      if (binding.realmId !== undefined && (typeof binding.realmId !== "string" || !/^\d{1,30}$/.test(binding.realmId))) throw fail(400, "Invalid QuickBooks company binding.");
      if (binding.environment !== undefined && !Object.hasOwn(API_ORIGINS, binding.environment)) throw fail(400, "Invalid QuickBooks environment binding.");
      if (!FINANCIAL_ENTITIES.has(entity) || !object(payload) || Object.hasOwn(payload, "Id") || Object.hasOwn(payload, "SyncToken") || Object.hasOwn(payload, "sparse") || typeof requestId !== "string" || !/^[A-Za-z0-9_.:-]{1,50}$/.test(requestId)) throw fail(400, "Invalid QuickBooks create request.");
      let body;
      try { body = JSON.stringify(payload); } catch { throw fail(400, "Invalid QuickBooks document payload."); }
      if (Buffer.byteLength(body) > 65536) throw fail(400, "QuickBooks document payload is too large.");
      try {
        const response = await api(`${entity.toLowerCase()}?${new URLSearchParams({ requestid: requestId })}`, { method: "POST", headers: { "Content-Type": "application/json" }, body }, binding);
        const record = response[entity];
        if (!object(record) || typeof record.Id !== "string" || !record.Id || record.Id.length > 100) throw fail(502, "QuickBooks returned an invalid created record.", "QBO_INVALID_RESPONSE");
        return { id: record.Id, entity, record };
      } catch (error) {
        if (["QBO_UNAVAILABLE", "QBO_TIMEOUT", "QBO_INVALID_RESPONSE"].includes(error.code) || error.status === 502) error.uncertain = true;
        throw error;
      }
    }
  };
}
