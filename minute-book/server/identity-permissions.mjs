export const inventoryCapabilitiesVersion = 1;
export const inventoryCapabilityKeys = Object.freeze(["inventoryRead", "inventoryCatalogWrite", "inventoryStockWrite", "inventoryExport", "inventoryAdmin", "inventoryFinanceRead"]);
const all = { financeRead: true, financeWrite: true, sales: true, cash: true, inventory: true, administration: true, export: true, corrections: true, accounting: true, analyticsRead: true, analyticsManage: true, crmRead: true, crmWrite: true, crmAdmin: true, ...Object.fromEntries(inventoryCapabilityKeys.map(key => [key, true])) };
const none = Object.fromEntries(Object.keys(all).map((key) => [key, false]));
const roles = {
  owner: all,
  staff: { ...none, financeRead: true, financeWrite: true, sales: true, cash: true, inventory: true, inventoryRead: true, inventoryCatalogWrite: true, inventoryStockWrite: true, inventoryExport: true, inventoryFinanceRead: true, analyticsRead: true, crmRead: true, crmWrite: true },
  cashier: { ...none, financeWrite: true, sales: true, cash: true, inventory: true, inventoryRead: true },
  warehouse: { ...none, inventory: true, inventoryRead: true, inventoryStockWrite: true },
  bookkeeper: { ...none, financeRead: true, financeWrite: true, inventory: true, export: true, accounting: true, inventoryRead: true, inventoryExport: true, inventoryFinanceRead: true, analyticsRead: true, crmRead: true },
};

export function roleCapabilities(role) { return { ...(roles[role] || none) }; }

export function requireCapability(user, capability) {
  if (!user || user.disabled || !roleCapabilities(user.role)[capability])
    throw Object.assign(new Error("Your staff account does not have access to this operation."), { status: 403, code: "CAPABILITY_REQUIRED" });
  return user;
}
