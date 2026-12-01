import { fail } from "./ledger.mjs";

export function workspaceUrl(value, { isolated = true } = {}) {
  if (!value) return null;
  let url;
  try { url = new URL(value); } catch { fail("Workspace addresses must be complete URLs."); }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash || !["http:", "https:"].includes(url.protocol) ||
      (isolated && !local) || (!local && url.protocol !== "https:")) {
    fail(isolated ? "Development workspace links must stay on this computer." : "Workspace addresses require HTTPS and cannot contain credentials, queries or fragments.");
  }
  return url.href;
}

export function createWorkspace({ integrationsEnabled = false, salesReportingEnabled = false, inventoryUrl = "", booksUrl = "", hosted = false, sharedSession = false, analyticsEnabled = false, crmEnabled = false } = {}) {
  const isolated = !integrationsEnabled && !hosted;
  const urls = {
    inventory: workspaceUrl(inventoryUrl, { isolated }),
    books: workspaceUrl(booksUrl, { isolated }),
  };
  return ({ capabilities, sso = { enabled: false }, connected = false, role = "owner" }) => ({
    sharedSession,
    mode: isolated ? "isolated" : connected ? "connected" : "disconnected",
    current: "books",
    modules: [
      { id: "books", name: "Minute Book & Ledger", url: urls.books || "/", available: true },
      { id: "inventory", name: "Inventory", url: (sharedSession ? capabilities.inventoryRead === true : capabilities.inventory) ? urls.inventory : null, available: Boolean((sharedSession ? capabilities.inventoryRead === true : capabilities.inventory) && urls.inventory) },
      { id: "accounting", name: "Accounting", url: capabilities.accounting ? `${urls.books || "/"}#accounting` : null, available: Boolean(capabilities.accounting) },
      { id: "crm", name: "CRM", url: crmEnabled && capabilities.crmRead === true ? "/crm/" : null, available: crmEnabled && capabilities.crmRead === true },
      { id: "analytics", name: "Analytics", url: analyticsEnabled && capabilities.analyticsRead === true ? "/analytics/" : null, available: analyticsEnabled && capabilities.analyticsRead === true },
    ],
    integrations: {
      enabled: integrationsEnabled,
      salesReportingEnabled,
      label: connected ? "Connected" : "Not connected",
      reason: integrationsEnabled ? "" : sharedSession ? "WooCommerce syncing and payment collection are disabled. Local Inventory and Minute Book are available." : "Development workspace. Live store connections are disabled.",
    },
    capabilities,
    sso: { enabled: Boolean(sso.enabled), loginUrl: sso.startUrl || "/api/auth/oidc/start" },
  });
}
