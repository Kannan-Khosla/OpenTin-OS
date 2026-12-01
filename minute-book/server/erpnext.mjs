import { createHash } from "node:crypto";

const fail = (status, message, code = "ERPNEXT_INVALID_REQUEST") => Object.assign(new Error(message), { status, code });
const capabilities = { connectionMode: "server_token", reportBases: ["Accrual"], recordLabels: { Purchase: "Paid purchase invoices", Bill: "Purchase invoices", Invoice: "Sales invoices", SalesReceipt: "POS sales invoices", RefundReceipt: "POS return invoices", CreditMemo: "Sales return invoices", JournalEntry: "Journal entries" } };
// ERPNext v15 report filters and read-only RPC: https://github.com/frappe/erpnext/tree/version-15/erpnext/accounts/report
const REPORTS = { ProfitAndLoss: "Profit and Loss Statement", BalanceSheet: "Balance Sheet", TrialBalance: "Trial Balance", CashFlow: "Cash Flow", GeneralLedger: "General Ledger", APAgingSummary: "Accounts Payable Summary", ARAgingSummary: "Accounts Receivable Summary" };
const REFERENCES = { Account: "Account", Vendor: "Supplier", Customer: "Customer", Item: "Item" };
const TAX_TYPES = { purchase: "Purchase Taxes and Charges Template", sales: "Sales Taxes and Charges Template" };
const FINANCIAL = {
  Purchase: ["Purchase Invoice", { is_paid: 1, is_return: 0 }], Bill: ["Purchase Invoice", { is_paid: 0, is_return: 0 }],
  Invoice: ["Sales Invoice", { is_pos: 0, is_return: 0 }], SalesReceipt: ["Sales Invoice", { is_pos: 1, is_return: 0 }],
  RefundReceipt: ["Sales Invoice", { is_pos: 1, is_return: 1 }], CreditMemo: ["Sales Invoice", { is_pos: 0, is_return: 1 }], JournalEntry: ["Journal Entry", {}]
};
const REF_FIELDS = {
  Account: ["name", "account_name", "company", "root_type", "account_type", "account_currency", "is_group", "disabled"],
  Vendor: ["name", "supplier_name", "default_currency", "disabled"], Customer: ["name", "customer_name", "default_currency", "disabled"],
  Item: ["name", "item_code", "item_name", "stock_uom", "is_purchase_item", "is_sales_item", "is_stock_item", "disabled"],
  TaxCode: ["name", "title", "company", "disabled"]
};
const ITEM_DEFAULT_FIELDS = ["company", "income_account", "expense_account", "buying_cost_center", "selling_cost_center"];
const TAX_FIELDS = ["charge_type", "rate", "row_id", "account_head", "description", "category", "add_deduct_tax", "included_in_print_rate", "included_in_paid_amount", "cost_center", "tax_amount"];
const invalid = () => fail(502, "ERPNext returned malformed or out-of-scope accounting data.", "ERPNEXT_INVALID_RESPONSE");
function pick(row, fields) {
  if (!object(row)) throw invalid();
  const result = {};
  for (const key of fields) if (row[key] !== undefined) {
    const value = row[key];
    if (value !== null && !["string", "number", "boolean"].includes(typeof value) || typeof value === "number" && !Number.isFinite(value) || typeof value === "string" && (value.length > 2000 || /[\p{Cc}]/u.test(value))) throw invalid();
    result[key] = value;
  }
  return result;
}
function flag(value) { if (![0, 1, false, true].includes(value)) throw invalid(); return Boolean(value); }
function date(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw fail(400, "Use dates in YYYY-MM-DD format.");
  const parsed = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== value) throw fail(400, "Use a valid calendar date.");
  return parsed;
}
function range(from, to, required = false) {
  if (required && (from === undefined || to === undefined)) throw fail(400, "Choose a report start and end date.");
  const start = from === undefined ? undefined : date(from);
  const end = to === undefined ? undefined : date(to);
  if (start !== undefined && end !== undefined && (end < start || end - start > 185 * 86400000)) throw fail(400, "Choose an ordered range of at most 186 days.");
}
function options(value, allowed) { if (!object(value) || Object.keys(value).some(key => !allowed.includes(key))) throw fail(400, "Unsupported ERPNext request options."); }

export async function initializeERPNext(database) {
  await database.exec(`CREATE TABLE IF NOT EXISTS erpnext_connection (
    id TEXT PRIMARY KEY CHECK (id = 'erpnext'),
    fingerprint TEXT NOT NULL,
    company_name TEXT NOT NULL,
    company_currency TEXT NOT NULL CHECK (company_currency = 'CAD'),
    company_defaults TEXT NOT NULL,
    connected_at TEXT NOT NULL,
    needs_reconnect INTEGER NOT NULL DEFAULT 0 CHECK (needs_reconnect IN (0,1))
  )`);
}

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const nativeName = value => typeof value === "string" && value.length > 0 && Array.from(value).length <= 140 && !/[\p{Cc}]/u.test(value) && value !== "." && value !== "..";
const hash = value => createHash("sha256").update(value).digest("hex");
const COMPANY_FIELDS = ["default_receivable_account", "default_payable_account", "default_income_account", "default_expense_account", "cost_center", "default_currency"];

function origin(value, environment) {
  if (value === "") return "";
  if (typeof value !== "string" || !/^https?:\/\/[^/?#]+\/?$/.test(value) || /[\s\p{Cc}\\]/u.test(value)) throw new Error("ERPNext requires an exact HTTPS origin.");
  let url;
  try { url = new URL(value); } catch { throw new Error("ERPNext requires an exact HTTPS origin."); }
  const literalLoopback = /^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::[0-9]+)?\/?$/.test(value);
  if ((url.protocol !== "https:" && !(environment === "sandbox" && literalLoopback)) || url.username || url.password || url.pathname !== "/" || url.search || url.hash || /[?#]/.test(value)) throw new Error("ERPNext requires an HTTPS origin, or literal sandbox HTTP loopback.");
  return url.origin;
}

export async function createERPNext({ database, baseUrl = "", company = "", apiKey = "", apiSecret = "", environment = "sandbox", connectionsEnabled = false, financialWritesEnabled = false, transport = fetch } = {}) {
  if (!["sandbox", "production"].includes(environment) || typeof connectionsEnabled !== "boolean" || typeof financialWritesEnabled !== "boolean" || typeof transport !== "function") throw new Error("Invalid ERPNext runtime configuration.");
  for (const value of [apiKey, apiSecret]) if (typeof value !== "string" || value.length > 2048 || /[\s\p{Cc}:]/u.test(value)) throw new Error("Invalid ERPNext server credentials.");
  const externalUrl = origin(baseUrl, environment);
  if (company !== "" && !nativeName(company)) throw new Error("Invalid ERPNext company configuration.");
  const present = [externalUrl, company, apiKey, apiSecret].filter(Boolean).length;
  if (present !== 0 && present !== 4) throw new Error("Configure the ERPNext origin, company and both server credentials together.");
  const configured = present === 4;
  const fingerprint = hash(JSON.stringify([externalUrl, company, apiKey, apiSecret, environment]));
  const realmId = configured ? hash(JSON.stringify([externalUrl, company])) : null;
  await initializeERPNext(database);
  const load = () => database.prepare("SELECT * FROM erpnext_connection WHERE id = 'erpnext'").get();
  const problem = row => !row ? "No ERPNext company is connected." : row.fingerprint !== fingerprint ? "ERPNext configuration changed. Reconnect the company." : row.needs_reconnect ? "Reconnect ERPNext to continue." : null;
  async function status() {
    const row = await load();
    const matches = row?.fingerprint === fingerprint;
    const reason = !configured ? "ERPNext server configuration is required." : !connectionsEnabled ? "ERPNext connections are disabled." : problem(row);
    return { configured, connected: Boolean(configured && connectionsEnabled && !problem(row)), needsReconnect: Boolean(row && problem(row)), connectionsEnabled, companyName: matches ? row.company_name : null, companyCurrency: matches ? row.company_currency : null, companyDefaults: matches ? JSON.parse(row.company_defaults) : null, realmId, environment, financialWritesEnabled: Boolean(financialWritesEnabled && configured && connectionsEnabled && !problem(row)), lastConnectedAt: matches ? row.connected_at : null, reason, capabilities };
  }
  function enabled() {
    if (!connectionsEnabled) throw fail(423, "ERPNext connections are disabled.", "ERPNEXT_CONNECTIONS_DISABLED");
    if (!configured) throw fail(503, "Configure the ERPNext company and server credentials first.", "ERPNEXT_NOT_CONFIGURED");
  }
  async function access() {
    enabled();
    if (problem(await load())) throw fail(409, "Connect ERPNext to continue.", "ERPNEXT_RECONNECT");
  }
  async function request(path, {method = "GET", body: outgoingBody} = {}) {
    const url = new URL(path, externalUrl);
    const controller = new AbortController();
    let timer;
    const expired = new Promise((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(fail(504, "ERPNext did not respond in time.", "ERPNEXT_TIMEOUT")); }, 10000);
    });
    try {
      return await Promise.race([expired, (async () => {
        const response = await transport(url, { method, headers: { Authorization: `token ${apiKey}:${apiSecret}`, Accept: "application/json", ...(outgoingBody ? {"Content-Type":"application/json"} : {}) }, ...(outgoingBody ? {body:JSON.stringify(outgoingBody)} : {}), signal: controller.signal, redirect: "error" });
        if (!response || !Number.isInteger(response.status) || response.status < 100 || response.status > 599 || response.redirected || response.status >= 300 && response.status < 400 || response.url && new URL(response.url).origin !== externalUrl) throw fail(502, "ERPNext returned an invalid or redirected response.", "ERPNEXT_INVALID_RESPONSE");
        if ([401, 403, 404, 429].includes(response.status)) {
          await response.body?.cancel?.();
          if (response.status === 401) {
            await database.prepare("UPDATE erpnext_connection SET needs_reconnect = 1 WHERE id = 'erpnext' AND fingerprint = ?").run(fingerprint);
            throw fail(409, "Reconnect ERPNext to continue.", "ERPNEXT_RECONNECT");
          }
          if (response.status === 403) throw fail(403, "The ERPNext server user does not have permission to read this data.", "ERPNEXT_PERMISSION");
          if (response.status === 404) throw fail(404, "This ERPNext record or report is unavailable.", "ERPNEXT_NOT_FOUND");
          const error = fail(429, "ERPNext is busy. Try again later.", "ERPNEXT_RATE_LIMIT");
          const retry = response.headers?.get("retry-after");
          if (/^\d+$/.test(retry || "")) error.retryAfter = Math.min(Number(retry), 3600);
          throw error;
        }
        const maximum = 2 * 1024 * 1024;
        const declared = response.headers?.get("content-length");
        if (declared && (!/^\d+$/.test(declared) || Number(declared) > maximum)) {
          await response.body?.cancel?.();
          throw fail(502, "ERPNext response exceeded the safe size limit.", "ERPNEXT_INVALID_RESPONSE");
        }
        if (!/\bapplication\/json\b/i.test(response.headers?.get("content-type") || "") || !response.body || typeof response.body[Symbol.asyncIterator] !== "function") throw fail(502, "ERPNext returned an unreadable JSON response.", "ERPNEXT_INVALID_RESPONSE");
        let total = 0;
        const chunks = [];
        for await (const chunk of response.body) {
          total += chunk.byteLength;
          if (total > maximum) throw fail(502, "ERPNext response exceeded the safe size limit.", "ERPNEXT_INVALID_RESPONSE");
          chunks.push(Buffer.from(chunk));
        }
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw fail(502, "ERPNext returned invalid JSON.", "ERPNEXT_INVALID_RESPONSE"); }
        if (!object(body)) throw fail(502, "ERPNext returned an invalid response.", "ERPNEXT_INVALID_RESPONSE");
        if (response.status < 200 || response.status >= 300 || body.exc || body.exception || body.exc_type || body.error) throw fail(response.status >= 500 ? 502 : 422, "ERPNext could not return this data. Review the connection and accounting setup.", "ERPNEXT_PROVIDER_ERROR");
        return body;
      })()]);
    } catch (error) {
      if (error?.code?.startsWith("ERPNEXT_")) throw error;
      throw fail(502, "The ERPNext service could not be reached.", "ERPNEXT_UNAVAILABLE");
    } finally { clearTimeout(timer); }
  }

  function reference(entity, row, doctype, prefix = "", direct = false) {
    if (!object(row) || !nativeName(row.name) || row.doctype !== undefined && row.doctype !== doctype) throw invalid();
    const unsafe = message => { throw direct ? fail(422, message, "ERPNEXT_UNSAFE_REFERENCE") : invalid(); };
    if (flag(row.disabled)) unsafe("Choose an active ERPNext reference.");
    const native = { doctype, ...pick(row, REF_FIELDS[entity]) };
    let display = row.name;
    let currency = "CAD";
    const result = { Id: prefix + row.name, Active: true, Native: native };
    if (entity === "Account") {
      if (row.company !== company) unsafe("Choose an account for the connected ERPNext company.");
      if (flag(row.is_group)) unsafe("Choose a leaf ERPNext account.");
      currency = row.account_currency;
      if (!nativeName(row.root_type) || row.account_type != null && typeof row.account_type !== "string") throw invalid();
      const types = { "Expense Account": "Expense", "Direct Expense": "Expense", "Indirect Expense": "Expense", "Income Account": "Income", "Direct Income": "Income", "Indirect Income": "Income", "Cost of Goods Sold": "Cost of Goods Sold", Receivable: "Accounts Receivable", Payable: "Accounts Payable", Bank: "Bank", Cash: "Bank" };
      const roots = { Expense: "Expense", Income: "Income", Asset: "Other Current Asset", Liability: "Other Current Liability", Equity: "Equity" };
      result.AccountType = Object.hasOwn(types, row.account_type) ? types[row.account_type] : roots[row.root_type];
      if (!result.AccountType || typeof result.AccountType !== "string") throw invalid();
      display = row.account_name || row.name;
    } else if (entity === "Item") {
      if (flag(row.is_stock_item)) unsafe("Choose a non-stock ERPNext item. OpenTin owns stock.");
      if (!Array.isArray(row.item_defaults) || row.item_defaults.length > 100) throw invalid();
      if (row.item_defaults.some(value => !object(value) || !nativeName(value.company))) throw invalid();
      native.item_defaults = row.item_defaults.filter(value => value.company === company).map(value => pick(value, ITEM_DEFAULT_FIELDS));
      if (native.item_defaults.length > 1) unsafe("The ERPNext item has duplicate defaults for the connected company.");
      display = row.item_name || row.item_code || row.name;
      result.Type = "Service";
    } else if (entity === "TaxCode") {
      if (row.company !== company) unsafe("Choose a tax template for the connected ERPNext company.");
      if (!Array.isArray(row.taxes) || row.taxes.length > 100) throw invalid();
      native.taxes = row.taxes.map(value => pick(value, TAX_FIELDS));
      display = row.title || row.name;
      result.Type = prefix === "purchase:" ? "Purchase" : "Sales";
    } else {
      currency = row.default_currency || "CAD";
      display = row[entity === "Vendor" ? "supplier_name" : "customer_name"] || row.name;
      result.DisplayName = display;
    }
    if (currency !== "CAD") unsafe("Choose an ERPNext reference in CAD.");
    if (typeof display !== "string" || !display || display.length > 500) throw invalid();
    return { ...result, Name: display, CurrencyRef: { value: currency } };
  }
  async function read(entity, id) {
    let doctype = REFERENCES[entity];
    let name = id;
    let prefix = "";
    if (entity === "TaxCode" && typeof id === "string") {
      const separator = id.indexOf(":");
      const type = id.slice(0, separator);
      doctype = Object.hasOwn(TAX_TYPES, type) ? TAX_TYPES[type] : undefined;
      name = id.slice(separator + 1);
      prefix = `${type}:`;
    }
    if (!Object.hasOwn(REFERENCES, entity) && entity !== "TaxCode" || !doctype || !nativeName(name)) throw fail(400, "Choose a supported ERPNext reference and native name.");
    await access();
    const body = await request(`/api/resource/${encodeURIComponent(doctype)}/${encodeURIComponent(name)}`);
    if (!object(body.data) || body.data.name !== name) throw invalid();
    return reference(entity, body.data, doctype, prefix, true);
  }
  async function list(doctype, fields, filters, start, limit, order = "name asc") {
    const parameters = new URLSearchParams({ fields: JSON.stringify(fields), filters: JSON.stringify(filters), order_by: order, limit_start: String(start), limit_page_length: String(limit) });
    const body = await request(`/api/resource/${encodeURIComponent(doctype)}?${parameters}`);
    if (!Array.isArray(body.data) || body.data.length > limit || body.data.some(row => !object(row) || !nativeName(row.name)) || new Set(body.data.map(row => row.name)).size !== body.data.length) throw invalid();
    return body.data;
  }
  function financial(entity, row, from, to) {
    const [doctype, classification] = FINANCIAL[entity];
    if (row.company !== company || row.docstatus !== 1 || Object.entries(classification).some(([key, value]) => Number(row[key]) !== value || ![0,1,false,true].includes(row[key]))) throw invalid();
    try { date(row.posting_date); } catch { throw invalid(); }
    if (from !== undefined && row.posting_date < from || to !== undefined && row.posting_date > to || doctype !== "Journal Entry" && row.currency !== "CAD") throw invalid();
    const total = row[doctype === "Journal Entry" ? "total_debit" : "grand_total"];
    if (typeof total !== "number" || !Number.isFinite(total) || row.outstanding_amount !== undefined && (typeof row.outstanding_amount !== "number" || !Number.isFinite(row.outstanding_amount))) throw invalid();
    const partyField = doctype === "Purchase Invoice" ? "supplier" : doctype === "Sales Invoice" ? "customer" : null;
    const party = {};
    if (partyField && row[partyField] !== undefined) {
      const display = row[`${partyField}_name`] || row[partyField];
      if (!nativeName(row[partyField]) || typeof display !== "string" || display.length > 500 || /[\p{Cc}]/u.test(display)) throw invalid();
      party[partyField === "supplier" ? "VendorRef" : "CustomerRef"] = { value: row[partyField], name: display };
    }
    return { Id: row.name, DocNumber: row.name, TxnDate: row.posting_date, TotalAmt: total, CurrencyRef: { value: "CAD" }, ...party, ...(row.outstanding_amount !== undefined ? { Balance: row.outstanding_amount } : {}), Native: { doctype } };
  }
  async function query(entity, values = {}) {
    if (!Object.hasOwn(REFERENCES, entity) && entity !== "TaxCode" && !Object.hasOwn(FINANCIAL, entity)) throw fail(400, "Unsupported ERPNext record type.");
    options(values, ["start", "limit", "from", "to"]);
    const { start = 1, limit = 100, from, to } = values;
    if (!Number.isSafeInteger(start) || start < 1 || start > 1000000 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw fail(400, "Choose a valid page position and a page size from 1 to 100.");
    if (!Object.hasOwn(FINANCIAL, entity) && (from !== undefined || to !== undefined)) throw fail(400, "Date filters are supported only for financial records.");
    range(from, to);
    await access();
    let rows;
    let items;
    if (entity === "TaxCode") {
      rows = [];
      for (const [type, doctype] of Object.entries(TAX_TYPES)) {
        let offset = 0;
        while (rows.length < start + limit) {
          // shortcut: tax catalogs scan at most 10,000 names; use a durable cursor if larger catalogs are needed.
          if (offset >= 10000) throw fail(422, "This tax catalog is too large to page safely.", "ERPNEXT_PAGE_LIMIT");
          const size = Math.min(100, start + limit - rows.length);
          const batch = await list(doctype, REF_FIELDS.TaxCode, [["company", "=", company], ["disabled", "=", 0]], offset, size);
          if (batch.some(row => row.company !== company || flag(row.disabled))) throw invalid();
          rows.push(...batch.map(row => ({ ...row, prefix: `${type}:` })));
          offset += batch.length;
          if (batch.length < size) break;
        }
        if (rows.length >= start + limit) break;
      }
      rows = rows.slice(start - 1);
      items = [];
      for (const row of rows.slice(0, limit)) items.push(await read("TaxCode", row.prefix + row.name));
    } else if (Object.hasOwn(FINANCIAL, entity)) {
      const [doctype, classification] = FINANCIAL[entity];
      const filters = [["company", "=", company], ["docstatus", "=", 1], ...Object.entries(classification).map(([key, value]) => [key, "=", value])];
      if (from !== undefined) filters.push(["posting_date", ">=", from]);
      if (to !== undefined) filters.push(["posting_date", "<=", to]);
      const fields = ["name", "company", "docstatus", "posting_date", ...(doctype === "Journal Entry" ? ["total_debit"] : ["currency", "grand_total", "outstanding_amount", ...(doctype === "Purchase Invoice" ? ["supplier", "supplier_name"] : ["customer", "customer_name"]), ...Object.keys(classification)])];
      rows = await list(doctype, fields, filters, start - 1, limit + 1, "posting_date desc, name desc");
      const normalized = rows.map(row => financial(entity, row, from, to));
      items = normalized.slice(0, limit);
    } else {
      const filters = [["disabled", "=", 0]];
      if (entity === "Account") filters.push(["company", "=", company], ["is_group", "=", 0], ["account_currency", "=", "CAD"]);
      if (entity === "Item") filters.push(["is_stock_item", "=", 0]);
      rows = await list(REFERENCES[entity], REF_FIELDS[entity], filters, start - 1, limit + 1);
      if (entity === "Item") {
        if (rows.some(row => flag(row.disabled) || flag(row.is_stock_item))) throw invalid();
        items = [];
        for (const row of rows.slice(0, limit)) items.push(await read(entity, row.name));
      } else items = rows.map(row => reference(entity, row, REFERENCES[entity])).slice(0, limit);
    }
    const hasMore = rows.length > limit;
    return { items, hasMore, nextStart: hasMore ? start + limit : null };
  }

  async function fiscalYear(from, to) {
    const rows = await list("Fiscal Year", ["name", "year_start_date", "year_end_date"], [["disabled", "=", 0], ["year_start_date", "<=", from], ["year_end_date", ">=", to]], 0, 101);
    const matching = [];
    if (rows.length > 100) throw fail(422, "Too many fiscal years match this period.", "ERPNEXT_FISCAL_YEAR");
    for (const row of rows) {
      const body = await request(`/api/resource/Fiscal%20Year/${encodeURIComponent(row.name)}`);
      const year = body.data;
      if (!object(year) || year.name !== row.name || !Array.isArray(year.companies) || year.companies.length > 100 || year.companies.some(value => !object(value) || !nativeName(value.company))) throw invalid();
      try { date(year.year_start_date); date(year.year_end_date); } catch { throw invalid(); }
      if (!flag(year.disabled) && year.year_start_date <= from && year.year_end_date >= to && (!year.companies.length || year.companies.some(value => value.company === company))) matching.push(year.name);
    }
    if (matching.length !== 1) throw fail(422, "Choose a period contained in one enabled fiscal year for the connected company.", "ERPNEXT_FISCAL_YEAR");
    return matching[0];
  }
  async function report(name, values = {}) {
    if (!Object.hasOwn(REPORTS, name)) throw fail(400, "Unsupported ERPNext report.");
    options(values, ["from", "to", "basis"]);
    const { from, to, basis = "Accrual" } = values;
    range(from, to, true);
    if (basis !== "Accrual") throw fail(400, "ERPNext reports support Accrual basis only.");
    await access();
    const header = { ReportName: name, StartPeriod: from, EndPeriod: to, ReportBasis: basis, Currency: "CAD" };
    const incomplete = (status, message) => ({ Header: header, Columns: { Column: [] }, Rows: { Row: [] }, status, partial: true, message });
    const filters = { company, presentation_currency: "CAD", docstatus: 1, show_cancelled_entries: 0, include_default_book_entries: 1 };
    if (["ProfitAndLoss", "BalanceSheet", "CashFlow"].includes(name)) Object.assign(filters, { filter_based_on: "Date Range", period_start_date: from, period_end_date: to, periodicity: "Monthly", accumulated_values: name === "BalanceSheet" ? 1 : 0 });
    else if (name.endsWith("AgingSummary")) Object.assign(filters, { report_date: to, age_as_on: "Report Date", ageing_based_on: "Due Date", range: "30, 60, 90, 120", show_future_payments: 0 });
    else Object.assign(filters, { from_date: from, to_date: to });
    if (name === "TrialBalance") filters.fiscal_year = await fiscalYear(from, to);
    const parameters = new URLSearchParams({ report_name: REPORTS[name], filters: JSON.stringify(filters), ignore_prepared_report: "1", are_default_filters: "0" });
    let body;
    try { body = await request(`/api/method/frappe.desk.query_report.run?${parameters}`); }
    catch (error) {
      if (error.code === "ERPNEXT_NOT_FOUND") return incomplete("unavailable", "This ERPNext report is unavailable. Review report access and setup.");
      throw error;
    }
    const data = body.message;
    if (!object(data)) throw invalid();
    if (data.prepared_report && (!data.doc || data.doc.status !== "Completed")) {
      if (data.doc && ["Error", "Failed", "Cancelled"].includes(data.doc.status)) return incomplete("unavailable", "The prepared ERPNext report is unavailable. Run it again in ERPNext.");
      return incomplete("pending", "ERPNext has not completed this report. Try again later.");
    }
    if (!Array.isArray(data.columns) || data.columns.length > 100 || !Array.isArray(data.result) || data.result.length && !data.columns.length) throw invalid();
    const columnNames = new Set();
    const columns = data.columns.map(column => {
      if (!object(column) || typeof column.fieldname !== "string" || !/^[A-Za-z_][A-Za-z_0-9]{0,139}$/.test(column.fieldname) || columnNames.has(column.fieldname) || typeof column.label !== "string" || !column.label || column.label.length > 500 || /[\p{Cc}]/u.test(column.label) || column.fieldtype !== undefined && typeof column.fieldtype !== "string") throw invalid();
      columnNames.add(column.fieldname);
      return { ColTitle: column.label, ColType: column.fieldtype || "Data" };
    });
    const rows = data.result.slice(0, 1000).map(row => {
      if (!object(row) && !Array.isArray(row) || Array.isArray(row) && row.length > columns.length || object(row) && (row.company !== undefined && row.company !== company || row.currency !== undefined && row.currency !== "CAD" || row.docstatus !== undefined && row.docstatus !== 1)) throw invalid();
      return { type: "Data", ColData: data.columns.map((column, index) => {
        const value = Array.isArray(row) ? row[index] : row[column.fieldname];
        if (value != null && !["string", "number", "boolean"].includes(typeof value) || typeof value === "number" && !Number.isFinite(value) || typeof value === "string" && value.length > 10000) throw invalid();
        return { value: String(value ?? "") };
      }) };
    });
    const partial = Boolean(data.partial || data.truncated || data.result.length > 1000);
    return { Header: header, Columns: { Column: columns }, Rows: { Row: rows }, status: partial ? "partial" : rows.length ? "complete" : "empty", partial, ...(partial ? { message: "This ERPNext report is partial. Run a shorter period or open the full report in ERPNext." } : {}) };
  }

  function postingIdentity(entity, payload, requestId, expected) {
    const reject = message => { throw Object.assign(fail(422,message,"ERPNEXT_UNSAFE_POSTING"),{uncertain:false}); };
    if (!["Journal Entry","Purchase Invoice","Sales Invoice"].includes(entity) || !object(payload)
      || payload.doctype !== entity || payload.company !== company || payload.docstatus !== 0
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(requestId)
      || !object(expected) || expected.realmId !== realmId || expected.environment !== environment) reject("The approved ERPNext company, posting identity or environment differs.");
    date(payload.posting_date);
    const journal=entity==="Journal Entry";
    const allowed=journal ? ["docstatus","company","posting_date","doctype","voucher_type","user_remark","multi_currency","accounts"]
      : ["docstatus","company","posting_date","doctype","currency","conversion_rate","update_stock","disable_rounded_total","supplier","credit_to","is_paid","customer","debit_to","is_pos","items","taxes"];
    if(Object.keys(payload).some(key=>!allowed.includes(key)) || JSON.stringify(payload).length>131072) reject("Only the reviewed native financial payload is supported; stock and payment execution are forbidden.");
    const cents=value=> typeof value==='number' && Number.isFinite(value) && value>=0 && value<=1000000
      && Math.abs(value*100-Math.round(value*100))<0.000001;
    if(journal) {
      if(payload.multi_currency!==0 || payload.voucher_type!=="Journal Entry" || !Array.isArray(payload.accounts) || payload.accounts.length<2 || payload.accounts.length>100) reject("Use a balanced CAD journal.");
      let debit=0,credit=0;
      for(const row of payload.accounts) {
        if(!object(row) || Object.keys(row).some(key=>!["account","account_currency","exchange_rate","debit_in_account_currency","credit_in_account_currency","user_remark","cost_center"].includes(key))
          || !nativeName(row.account) || row.account_currency!=="CAD" || row.exchange_rate!==1 || !cents(row.debit_in_account_currency) || !cents(row.credit_in_account_currency)
          || (row.debit_in_account_currency>0)===(row.credit_in_account_currency>0)) reject("Use valid one-sided CAD journal rows.");
        debit+=Math.round(row.debit_in_account_currency*100);credit+=Math.round(row.credit_in_account_currency*100);
      }
      if(!debit || debit!==credit || debit>100000000) reject("The journal must balance in exact cents.");
    } else {
      if(payload.currency!=="CAD" || payload.conversion_rate!==1 || payload.update_stock!==0 || payload.disable_rounded_total!==1
        || !Array.isArray(payload.items) || !payload.items.length || payload.items.length>100 || !Array.isArray(payload.taxes) || payload.taxes.length>30
        || (entity==="Sales Invoice" ? payload.is_pos!==0 || !nativeName(payload.customer) : payload.is_paid!==0 || !nativeName(payload.supplier))) reject("Use a non-stock, unpaid CAD invoice.");
      for(const row of payload.items) if(!object(row) || Object.keys(row).some(key=>!["item_code","item_name","uom","stock_uom","conversion_factor","qty","rate","description","income_account","expense_account","cost_center"].includes(key))
        || !nativeName(row.item_code) || row.qty!==1 || row.conversion_factor!==1 || !cents(row.rate)) reject("Use the reviewed non-stock invoice lines.");
      for(const row of payload.taxes) if(!object(row) || Object.keys(row).some(key=>!["charge_type","account_head","description","tax_amount","category","add_deduct_tax"].includes(key))
        || row.charge_type!=="Actual" || !nativeName(row.account_head) || !cents(row.tax_amount)) reject("Use exact reviewed tax rows.");
    }
    return {key:'opentin:'+hash(JSON.stringify([externalUrl,company,requestId])),digest:hash(JSON.stringify(payload))};
  }
  const postingMismatch=()=>Object.assign(fail(409,"The ERPNext posting identity, approved amounts or native document no longer match. Reconcile before retrying.","ERPNEXT_POSTING_CONFLICT"),{uncertain:true});
  async function postingSchema(entity) {
    const body=await request('/api/method/frappe.desk.form.load.getdoctype?'+new URLSearchParams({doctype:entity}));
    const fields=Array.isArray(body.docs) ? body.docs.find(row=>row.name===entity)?.fields : null;
    if(!Array.isArray(fields))throw Object.assign(fail(422,"ERPNext posting schema metadata is unavailable.","ERPNEXT_POSTING_SCHEMA"),{uncertain:false});
    const key=fields?.find(row=>row.fieldname==='custom_opentin_posting_key');
    const digest=fields?.find(row=>row.fieldname==='custom_opentin_payload_hash');
    if(!key || !digest || key.fieldtype!=='Data' || Number(key.unique)!==1 || Number(key.set_only_once)!==1 || Number(key.no_copy)!==1
      || digest.fieldtype!=='Data' || Number(digest.set_only_once)!==1 || Number(digest.no_copy)!==1)
      throw Object.assign(fail(422,"Install the unique OpenTin posting fields in ERPNext before enabling posting.","ERPNEXT_POSTING_SCHEMA"),{uncertain:false});
  }
  function verifyPosting(row, entity, payload, identity) {
    function matches(expected, actual) {
      if(Array.isArray(expected))return Array.isArray(actual)&&actual.length===expected.length&&expected.every((value,index)=>matches(value,actual[index]));
      if(object(expected))return object(actual)&&Object.entries(expected).every(([key,value])=>key==='docstatus'||matches(value,actual[key]));
      return expected===actual;
    }
    if(!object(row) || !nativeName(row.name) || row.doctype!==entity || ![0,1].includes(row.docstatus)
      || row.custom_opentin_posting_key!==identity.key || row.custom_opentin_payload_hash!==identity.digest || !matches(payload,row)
      || row.is_return===1)throw postingMismatch();
    const total=entity==='Journal Entry' ? payload.accounts.reduce((sum,line)=>sum+Math.round(line.debit_in_account_currency*100),0)
      : payload.items.reduce((sum,line)=>sum+Math.round(line.rate*100),0)+payload.taxes.reduce((sum,line)=>sum+Math.round(line.tax_amount*100),0);
    const actual=entity==='Journal Entry'?row.total_debit:row.grand_total;
    if(typeof actual!=='number' || !Number.isFinite(actual) || Math.abs(actual*100-total)>0.000001
      || entity==='Journal Entry' && row.total_credit!==row.total_debit)throw postingMismatch();
    return {id:row.name,entity,record:{Id:row.name,DocNumber:row.name,TxnDate:row.posting_date,TotalAmt:total/100,CurrencyRef:{value:'CAD'},Native:{doctype:entity}}};
  }
  async function findPosting(entity,identity) {
    const rows=await list(entity,['name'],[['company','=',company],['custom_opentin_posting_key','=',identity.key]],0,2);
    if(rows.length>1 || rows.some(row=>!nativeName(row.name)))throw postingMismatch();
    return rows.length ? (await request(`/api/resource/${encodeURIComponent(entity)}/${encodeURIComponent(rows[0].name)}`)).data : null;
  }
  async function reconcile(entity,payload,requestId,expected) {
    const identity=postingIdentity(entity,payload,requestId,expected);await access();
    const row=await findPosting(entity,identity);
    if(!row)return null;
    const result=verifyPosting(row,entity,payload,identity);
    return row.docstatus===1 ? result : null;
  }
  async function create(entity,payload,requestId,expected) {
    if(!financialWritesEnabled)throw fail(423,"Financial posting is disabled. Enable it explicitly on the server after setup.","ERPNEXT_FINANCIAL_WRITES_DISABLED");
    let attemptedWrite=false;
    try {
      const identity=postingIdentity(entity,payload,requestId,expected);await access();await postingSchema(entity);
      let row=await findPosting(entity,identity);
      if(!row) {
        await access();attemptedWrite=true;
        row=(await request(`/api/resource/${encodeURIComponent(entity)}`,{method:'POST',body:{...payload,
          custom_opentin_posting_key:identity.key,custom_opentin_payload_hash:identity.digest}})).data;
      }
      const result=verifyPosting(row,entity,payload,identity);
      if(row.docstatus===1)return result;
      // Native submit enforces permissions, validation, ledger posting and modified-version checks.
      const doc={...payload,name:row.name,custom_opentin_posting_key:identity.key,custom_opentin_payload_hash:identity.digest,
        ...(row.modified ? {modified:row.modified} : {})};
      await access();attemptedWrite=true;
      const submitted=(await request('/api/method/frappe.client.submit',{method:'POST',body:{doc}})).message;
      const posted=verifyPosting(submitted,entity,payload,identity);
      if(submitted.docstatus!==1)throw postingMismatch();
      return posted;
    } catch(error) {error.uncertain=error.uncertain===true || attemptedWrite;throw error;}
  }

  return {
    provider: "erpnext", label: "ERPNext", externalUrl,
    status,
    async start(userId) {
      enabled();
      if (typeof userId !== "string" || !userId || userId.length > 200 || /[\p{Cc}]/u.test(userId)) throw fail(400, "A signed-in owner is required.");
      let observed;
      try { return await database.transaction(async () => {
        observed = await load();
        const user = await request("/api/method/frappe.auth.get_logged_user");
        if (typeof user.message !== "string" || !user.message || user.message.trim() !== user.message || /[\p{Cc}]/u.test(user.message) || user.message.toLowerCase() === "guest" || user.message.length > 200) throw fail(409, "ERPNext did not verify a signed-in server user.", "ERPNEXT_RECONNECT");
        const body = await request(`/api/resource/Company/${encodeURIComponent(company)}`);
        if (!object(body.data) || body.data.name !== company) throw fail(502, "ERPNext returned invalid company details.", "ERPNEXT_INVALID_RESPONSE");
        if (body.data.default_currency !== "CAD") throw fail(422, "The ERPNext company must use CAD.", "ERPNEXT_CURRENCY");
        const defaults = {};
        for (const key of COMPANY_FIELDS) {
          const value = body.data[key];
          if (value != null && value !== "" && !nativeName(value)) throw fail(502, "ERPNext returned invalid company defaults.", "ERPNEXT_INVALID_RESPONSE");
          defaults[key] = value || null;
        }
        const previous = Date.parse(observed?.connected_at || "");
        const connectedAt = new Date(Math.max(Date.now(), Number.isFinite(previous) ? previous + 1 : 0)).toISOString();
        await database.prepare("INSERT INTO erpnext_connection (id, fingerprint, company_name, company_currency, company_defaults, connected_at, needs_reconnect) VALUES ('erpnext', ?, ?, 'CAD', ?, ?, 0) ON CONFLICT (id) DO UPDATE SET fingerprint = excluded.fingerprint, company_name = excluded.company_name, company_currency = excluded.company_currency, company_defaults = excluded.company_defaults, connected_at = excluded.connected_at, needs_reconnect = 0").run(fingerprint, company, JSON.stringify(defaults), connectedAt);
        return { connected: true };
      }); } catch (error) {
        // Verification rollback must invalidate the old authority without revoking a newer verification.
        if (observed) await database.transaction(async () => {
          const current = await load();
          if (current?.fingerprint === observed.fingerprint && current.connected_at === observed.connected_at) await database.prepare("UPDATE erpnext_connection SET needs_reconnect=1 WHERE id='erpnext'").run();
        });
        throw error;
      }
    },
    read, query, report, create, reconcile,
    async disconnect() { return database.transaction(async () => { await database.prepare("DELETE FROM erpnext_connection").run(); return status(); }); },
  };
}
