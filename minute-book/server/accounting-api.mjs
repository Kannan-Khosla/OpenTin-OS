import { fail } from "./ledger.mjs";

const referenceEntities = new Set(["Account", "TaxCode", "Vendor", "Customer", "Item"]);
const recordEntities = new Set(["Purchase", "Bill", "Invoice", "SalesReceipt", "RefundReceipt", "CreditMemo", "JournalEntry"]);
const reports = new Set(["ProfitAndLoss", "BalanceSheet", "TrialBalance", "CashFlow", "GeneralLedger", "APAgingSummary", "ARAgingSummary"]);

function query(url, names) {
  for (const key of url.searchParams.keys()) {
    if (!names.includes(key) || url.searchParams.getAll(key).length !== 1) fail("Send each supported accounting filter once.");
  }
  return Object.fromEntries(url.searchParams);
}
function page(value, label = "page") {
  if (value === undefined) return 1;
  if (!/^[1-9]\d{0,5}$/.test(value)) fail(`Choose a valid accounting ${label}.`);
  return Number(value);
}
function bodyWorkspace(body, url) {
  const value = body?.workspace ?? url.searchParams.get("workspace") ?? "demo";
  if (!["demo", "store"].includes(value) || (url.searchParams.has("workspace") && url.searchParams.get("workspace") !== value)) fail("Choose one accounting source workspace.");
  return value;
}
function only(body, names) {
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => !names.includes(key))) fail("Send only the supported accounting fields.");
}

export function createAccountingApi({ accounting, quickbooks, audit = async () => {} }) {
  const provider = quickbooks.provider === "erpnext" ? "erpnext" : "quickbooks";
  const label = provider === "erpnext" ? "ERPNext" : "QuickBooks";
  return async function accountingApi(request, response, url, { user, body, send }) {
    if (!url.pathname.startsWith("/api/accounting/")) return false;
    if (!user || user.disabled || !["owner", "bookkeeper"].includes(user.role)) fail("Your account cannot access Accounting.", 403);
    const owner = () => { if (user.role !== "owner") fail("An owner account is required for this accounting action.", 403); };
    const done = (status, result) => { send(status, result); return true; };
    const idPath = url.pathname.match(/^\/api\/accounting\/documents\/([a-zA-Z0-9_-]{1,128})\/(preview|approve|post|reconcile)$/);
    if (request.method === "GET") {
      if (url.pathname === "/api/accounting/oauth/callback") {
        owner();
        if (provider !== "quickbooks") fail("This accounting provider does not use a QuickBooks callback.", 404);
        try {
          const values = query(url, ["code", "state", "realmId", "error", "error_description"]);
          if (values.error || !values.code || !values.state || !values.realmId) fail("QuickBooks authorization was not completed.");
          await quickbooks.callback({ userId: user.id, state: values.state, code: values.code, realmId: values.realmId });
          await audit(user, "accounting.connection.authorize", "system", "quickbooks", {});
          response.writeHead(302, { Location: "/#accounting?connection=connected" });
        } catch {
          response.writeHead(302, { Location: "/#accounting?connection=failed" });
        }
        response.end();
        return true;
      }
      if (url.pathname === "/api/accounting/state") {
        const values = query(url, ["workspace"]);
        return done(200, await accounting.state(values.workspace || "demo"));
      }
      if (url.pathname === "/api/accounting/documents") {
        const values = query(url, ["workspace", "page", "status"]);
        return done(200, await accounting.documents({ ...values, workspace: values.workspace || "demo", page: page(values.page) }));
      }
      if (url.pathname === "/api/accounting/sources") {
        const values = query(url, ["workspace", "from", "to", "page"]);
        return done(200, await accounting.sources({ ...values, workspace: values.workspace || "demo", page: page(values.page) }));
      }
      if (url.pathname === "/api/accounting/references" || url.pathname === "/api/accounting/records") {
        const references = url.pathname.endsWith("/references");
        const values = query(url, references ? ["entity", "start"] : ["entity", "start", "from", "to"]);
        if (!(references ? referenceEntities : recordEntities).has(values.entity)) fail(`Choose a supported ${label} record type.`);
        return done(200, await quickbooks.query(values.entity, { start: page(values.start, "starting position"), limit: 100, ...(values.from ? { from: values.from } : {}), ...(values.to ? { to: values.to } : {}) }));
      }
      const report = url.pathname.match(/^\/api\/accounting\/reports\/([A-Za-z]+)$/);
      if (report) {
        const values = query(url, ["from", "to", "basis"]);
        if (!reports.has(report[1])) fail("Choose a supported financial report.");
        return done(200, await quickbooks.report(report[1], values));
      }
      if (idPath?.[2] === "preview") {
        query(url, []);
        return done(200, await accounting.preview(idPath[1]));
      }
    } else if (request.method === "POST") {
      query(url, ["workspace"]);
      if (url.pathname === "/api/accounting/connection/start") {
        owner(); only(body, []);
        const result = await quickbooks.start(user.id);
        await audit(user, "accounting.connection.start", "system", provider, {});
        return done(200, result);
      }
      if (url.pathname === "/api/accounting/connection/disconnect") {
        owner(); only(body, []);
        const result = await quickbooks.disconnect();
        await audit(user, "accounting.connection.disconnect", "system", provider, {});
        return done(200, result);
      }
      if (url.pathname === "/api/accounting/mappings") {
        owner();
        return done(200, await accounting.saveMappings(body, user));
      }
      if (url.pathname === "/api/accounting/documents") {
        return done(200, await accounting.saveDocument({ ...body, workspace: bodyWorkspace(body, url) }, user));
      }
      if (url.pathname === "/api/accounting/sources/prepare") {
        only(body, ["workspace", "sourceId"]);
        return done(200, await accounting.prepareSource({ ...body, workspace: bodyWorkspace(body, url) }, user));
      }
      if (idPath?.[2] === "approve") {
        owner(); only(body, ["revision"]);
        return done(200, await accounting.approve(idPath[1], body, user));
      }
      if (idPath?.[2] === "post") {
        owner(); only(body, ["revision"]);
        if (provider === "erpnext") return done(200, await accounting.post(idPath[1],body,user));
        fail(`Financial posting is disabled. No transaction was sent to ${label}.`, 423);
      }
      if (idPath?.[2] === "reconcile") {
        owner(); only(body,["revision"]);
        if (provider === "erpnext") return done(200,await accounting.reconcile(idPath[1],body,user));
      }
    }
    fail("Accounting endpoint not found.", 404);
  };
}
