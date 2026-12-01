const loopback = new Set(["localhost", "127.0.0.1", "[::1]"]);

function safeReturnTo(value,prefix) {
  if (typeof value !== "string" || value.length > 2048 || !value.startsWith(prefix) || /[\\\u0000-\u001f\u007f]/.test(value)) return null;
  try {
    const url = new URL(value, "https://opentin.invalid");
    if (url.origin !== "https://opentin.invalid" || !url.pathname.startsWith(prefix) || /[\\\u0000-\u001f\u007f]/.test(decodeURIComponent(url.pathname))) return null;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return null;
  }
}

export const safeInventoryReturnTo = value => safeReturnTo(value,'/inventory/');
export const safeWorkspaceReturnTo = value => safeReturnTo(value,'/inventory/') || safeReturnTo(value,'/analytics/') || safeReturnTo(value,'/crm/');

export function safeModuleUrl(value) {
  if (typeof value !== "string" || !value) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password) return null;
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback.has(url.hostname))) return null;
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

export function safeSignOutUrl(value, origin) {
  if (typeof value !== "string" || !value) return null;
  try {
    const url = new URL(value, origin);
    if (url.username || url.password || (url.protocol !== "https:" && !(url.protocol === "http:" && loopback.has(url.hostname)))) return null;
    return url.toString();
  } catch {
    return null;
  }
}

export function recordId(value) {
  const text = String(value ?? "");
  return /^[1-9]\d*$/.test(text) && Number.isSafeInteger(Number(text)) ? text : null;
}

export function moduleLink(workspace, id, record) {
  const module = workspace?.modules?.find((item) => item.id === id);
  if (!module?.available) return null;
  if (id === "inventory" && !workspace.capabilities?.inventory) return null;
  if (id === "accounting" && !workspace.capabilities?.accounting) return null;
  if (id === "crm") return !record && workspace.capabilities?.crmRead === true && module.url === "/crm/" ? "/crm/" : null;
  if (id === "analytics") return !record && workspace.capabilities?.analyticsRead === true && module.url === '/analytics/' ? '/analytics/' : null;
  if (id === "accounting" && module.url === "/#accounting") return record ? null : "/#accounting";
  const relativeBooks = id === "books" && module.url === "/";
  const base = safeModuleUrl(relativeBooks ? "https://opentin.invalid/" : module.url);
  if (!base) return null;
  const url = new URL(base);
  if (id === "accounting") {
    if (record) return null;
    url.hash = "accounting";
  }
  if (!record) return relativeBooks ? "/" : url.toString();
  const value = recordId(record.id);
  if (!value) return null;
  const routes = id === "inventory"
    ? { order: ["/orders/open", "woo_order_id"], product: ["/items", "woo_product_id"], receiving: ["/receiving/history", "receiving_id"] }
    : { order: ["transactions", "woo_order_id"], receiving: ["expenses", "receiving_id"] };
  const route = routes[record.kind];
  if (!route) return null;
  const query = new URLSearchParams({ [route[1]]: value });
  if (record.kind === "product" && record.variationId) {
    const variation = recordId(record.variationId);
    if (!variation) return null;
    query.set("woo_variation_id", variation);
  }
  if (id === "books" && record.kind === "receiving" && record.draft) query.set("action", "add");
  url.hash = `${route[0]}?${query}`;
  return relativeBooks ? `${url.pathname}${url.hash}` : url.toString();
}

export function bookRoute(hash = "") {
  const [page = "overview", search = ""] = hash.replace(/^#\/?/, "").split("?");
  const params = new URLSearchParams(search);
  const kind = params.has("woo_order_id") ? "order" : params.has("receiving_id") ? "receiving" : null;
  const value = kind === "order" ? params.get("woo_order_id") : params.get("receiving_id");
  return {
    page: page || "overview",
    record: kind ? { kind, id: recordId(value), invalid: !recordId(value), draft: kind === "receiving" && params.get("action") === "add" } : null,
  };
}

export function canOpenPage(capabilities, page) {
  if (!capabilities) return false;
  if (page === "overview" || page === "settings") return true;
  if (page === "accounting") return Boolean(capabilities.accounting);
  if (page === "checkout") return Boolean(capabilities.sales);
  if (page === "cash") return Boolean(capabilities.cash);
  if (page === "connections") return Boolean(capabilities.administration);
  return Boolean(capabilities.financeRead);
}
