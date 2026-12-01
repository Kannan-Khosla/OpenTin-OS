export const documentKinds = { expense: "Expense", bill: "Supplier bill", invoice: "Customer invoice", sale: "Sales receipt", refund: "Refund receipt", journal: "Journal entry" };
export const referenceEntities = ["Account", "TaxCode", "Vendor", "Customer", "Item"];
export const reportNames = { ProfitAndLoss: "Profit and loss", BalanceSheet: "Balance sheet", TrialBalance: "Trial balance", CashFlow: "Cash flow", GeneralLedger: "General ledger", APAgingSummary: "Bills aging", ARAgingSummary: "Invoices aging" };
export const recordNames = { Purchase: "Expenses", Bill: "Supplier bills", Invoice: "Customer invoices", SalesReceipt: "Sales receipts", RefundReceipt: "Refund receipts", CreditMemo: "Credit notes", JournalEntry: "Journal entries" };

export async function accountingRequest(path, body) {
  const controller = body === undefined ? new AbortController() : null;
  const timeout = controller && setTimeout(() => controller.abort(new DOMException("This request took too long. Check your connection and try again.", "TimeoutError")), 30000);
  try {
    const response = await fetch(`/api/accounting/${path}`, body === undefined
      ? { cache: "no-store", signal: controller.signal }
      : { method: "POST", headers: { "Content-Type": "application/json", "X-Minute-Book": "1" }, body: JSON.stringify(body) });
    const data = await response.json();
    if (response.status === 401) window.dispatchEvent(new Event("minute-book-session-expired"));
    if (!response.ok) throw Object.assign(new Error(data.error || "Accounting could not complete this request. Try again."), { status: response.status });
    return data;
  } finally { if (timeout) clearTimeout(timeout); }
}

export function exactCents(value) {
  const match = /^(\d{1,12})(?:\.(\d{1,2}))?$/.exec(String(value).trim());
  if (!match) throw new Error("Enter a non-negative amount with up to two decimal places.");
  const cents = Number(match[1]) * 100 + Number((match[2] || "").padEnd(2, "0"));
  if (!Number.isSafeInteger(cents)) throw new Error("This amount is too large.");
  return cents;
}

export function decimalAmount(value) {
  if (!Number.isSafeInteger(value) || value < 0) return "";
  return `${Math.floor(value / 100)}.${String(value % 100).padStart(2, "0")}`;
}

export function reportRows(report) {
  const result = { rows: [], columns: [], truncated: false, error: "" };
  if (report == null) return result;
  const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  function unreadable() { throw new Error("The accounting provider returned an unreadable report. Run it again with a shorter period, or open the report in the provider’s workspace."); }
  function scalar(value) {
    if (value != null && !["string", "number", "boolean"].includes(typeof value)) unreadable();
    return String(value ?? "");
  }
  function cells(value) {
    if (!Array.isArray(value)) unreadable();
    return value.map((cell) => { if (!object(cell)) unreadable(); return scalar(cell.value); });
  }
  function add(holder, depth = 0) {
    if (holder === undefined) return;
    if (!object(holder) || (holder.Row !== undefined && !Array.isArray(holder.Row))) unreadable();
    const rows = holder.Row || [];
    if (depth > 8 && rows.length) { result.truncated = true; return; }
    for (const row of rows) {
      if (result.rows.length >= 1000) { result.truncated = true; return; }
      if (!object(row)) unreadable();
      for (const section of ["Header", "Summary"]) if (row[section] !== undefined && !object(row[section])) unreadable();
      function emit(kind, data) {
        if (data === undefined) return;
        const values = cells(data);
        if (result.rows.length >= 1000) { result.truncated = true; return; }
        result.rows.push({ kind, depth, cells: values });
      }
      emit("heading", row.Header?.ColData);
      emit("data", row.ColData);
      add(row.Rows, depth + 1);
      emit("summary", row.Summary?.ColData);
    }
  }
  try {
    if (!object(report)) unreadable();
    if (report.partial !== undefined && typeof report.partial !== "boolean") unreadable();
    if (report.message !== undefined && typeof report.message !== "string") unreadable();
    if (report.status !== undefined) {
      if (!["complete", "empty", "pending", "partial", "unavailable"].includes(report.status)) unreadable();
      result.status = report.status;
    }
    result.truncated = report.partial === true || report.status === "partial";
    if (["pending", "unavailable"].includes(report.status)) return result;
    if (report.Header !== undefined) {
      if (!object(report.Header)) unreadable();
      for (const key of ["ReportName", "StartPeriod", "EndPeriod", "ReportBasis", "Currency", "Time"]) scalar(report.Header[key]);
    }
    if (report.Columns !== undefined) {
      if (!object(report.Columns) || (report.Columns.Column !== undefined && !Array.isArray(report.Columns.Column))) unreadable();
      result.columns = (report.Columns.Column || []).map((column) => { if (!object(column)) unreadable(); return { ColTitle: scalar(column.ColTitle) }; });
    }
    add(report.Rows);
  } catch (error) {
    result.rows = []; result.columns = []; result.error = error.message;
  }
  return result;
}

export function safeQuickBooksConnectUrl(value) {
  try {
    const url = new URL(value);
    return url.origin === "https://appcenter.intuit.com" && url.pathname === "/connect/oauth2" && !url.username && !url.password ? url.toString() : null;
  } catch { return null; }
}

export function safeAccountingExternalUrl(value, environment) {
  if (typeof value !== "string" || /[\\\s]/.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password || (value !== url.origin && value !== `${url.origin}/`)) return null;
    if (url.protocol === "https:") return url.toString();
    return environment === "sandbox" && /^http:\/\/(127\.0\.0\.1|\[::1\])(?::\d+)?\/?$/.test(value) ? url.toString() : null;
  } catch { return null; }
}
