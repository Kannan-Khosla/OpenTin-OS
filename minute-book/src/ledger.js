export const money = (cents) =>
  new Intl.NumberFormat("en-CA", { style: "currency", currency: "CAD" }).format(
    cents / 100,
  );
let businessTimezone = "America/Edmonton";
export const setTimezone = (timezone) => {
  businessTimezone = timezone || "America/Edmonton";
};
export const today = () =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: businessTimezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
export const dateLabel = (date, options = { month: "short", day: "numeric" }) =>
  new Intl.DateTimeFormat("en-CA", options).format(
    new Date(`${date.slice(0, 10)}T12:00:00`),
  );
export const methodLabel = {
  cash: "Cash",
  etransfer: "E-transfer",
  card: "Card",
};
export const cents = (value) =>
  /^\d+(\.\d{1,2})?$/.test(value) ? Math.round(Number(value) * 100) : NaN;

let currentWorkspace;
export const workspace = () =>
  (currentWorkspace ??=
    localStorage.getItem("minute-book-workspace") === "demo"
      ? "demo"
      : "store");
export function selectWorkspace(value) {
  if (!["demo", "store"].includes(value))
    throw new Error("Choose a workspace.");
  currentWorkspace = value;
  localStorage.setItem("minute-book-workspace", value);
}

export async function api(path, body, selectedWorkspace = workspace()) {
  const options = body === undefined
      ? { cache: "no-store" }
      : {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Minute-Book": "1" },
          body: JSON.stringify(body),
        };
  const controller = body === undefined ? new AbortController() : null;
  const sessionCheck = path === "/auth/session";
  if (controller) options.signal = controller.signal;
  const timeout = controller && setTimeout(() => controller.abort(new DOMException(
    sessionCheck ? "Session check timed out. Reconnect to try again." : "This request took too long. Check your connection and try again.",
    "TimeoutError",
  )), sessionCheck ? 15000 : 30000);
  try {
    const response = await fetch(
      `/api${path}${path.includes("?") ? "&" : "?"}workspace=${selectedWorkspace}`,
      options,
    );
    if (response.status === 401 && !path.startsWith("/auth/"))
      window.dispatchEvent(new Event("minute-book-session-expired"));
    let data;
    try { data = await response.json(); }
    catch {
      if (response.ok) throw Object.assign(
        new Error("The server returned an unreadable response. Refresh the page and try again."),
        { status: response.status },
      );
    }
    if (!response.ok)
      throw Object.assign(
        new Error(typeof data?.error === "string" && data.error || "Something went wrong. Please try again."),
        {
          status: response.status,
          transaction: data?.transaction,
          requiresReconciliation: data?.requiresReconciliation,
        },
      );
    return data;
  } finally { if (timeout) clearTimeout(timeout); }
}

export function inPeriod(transaction, period, now = today()) {
  if (period === "all") return true;
  if (period === "today") return transaction.date === now;
  if (period === "month")
    return transaction.date.slice(0, 7) === now.slice(0, 7);
  const start = new Date(`${now}T12:00:00`);
  start.setDate(start.getDate() - 6);
  return (
    transaction.date >=
      `${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, "0")}-${String(start.getDate()).padStart(2, "0")}` &&
    transaction.date <= now
  );
}

export function totals(records) {
  return records
    .filter((t) => t.status === "completed")
    .reduce(
      (result, t) => {
        if (t.type === "sale") result.sales += t.amountCents;
        if (t.type === "refund") result.sales -= t.amountCents;
        if (t.type === "expense") result.expenses += t.amountCents;
        if (t.type === "expense_reversal") result.expenses -= t.amountCents;
        if (t.method === "cash")
          result.cash +=
            (["sale", "expense_reversal"].includes(t.type) ? 1 : -1) *
            t.amountCents;
        return result;
      },
      { sales: 0, expenses: 0, cash: 0 },
    );
}

export function periodRange(period) {
  const to = today();
  if (period === "all") return {};
  if (period === "today") return { from: to, to };
  if (period === "month") return { from: to.slice(0, 7) + "-01", to };
  const start = new Date(`${to}T12:00:00Z`);
  start.setUTCDate(start.getUTCDate() - 6);
  return { from: start.toISOString().slice(0, 10), to };
}
export const query = (values) =>
  new URLSearchParams(
    Object.entries(values).filter(([, v]) => v !== "" && v != null),
  ).toString();
