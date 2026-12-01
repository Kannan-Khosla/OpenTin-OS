import { createContext, useContext } from 'react';
import { OS_MODE } from './api';

export const inventoryCapabilityKeys = Object.freeze(['inventoryRead', 'inventoryCatalogWrite', 'inventoryStockWrite', 'inventoryExport', 'inventoryAdmin', 'inventoryFinanceRead']);
const standalone = Object.freeze(Object.fromEntries(inventoryCapabilityKeys.map((key) => [key, true])));
const denied = Object.freeze(Object.fromEntries(inventoryCapabilityKeys.map((key) => [key, false])));

export function validateInventoryCapabilities(body) {
  const capabilities = body?.inventoryCapabilities;
  if (body?.inventoryCapabilitiesVersion !== 1 || !capabilities || Array.isArray(capabilities)
    || Object.keys(capabilities).length !== inventoryCapabilityKeys.length
    || !inventoryCapabilityKeys.every((key) => Object.hasOwn(capabilities, key) && typeof capabilities[key] === 'boolean')) return null;
  return Object.freeze({ ...capabilities });
}

export function workspaceCapabilities(body) {
  return OS_MODE ? validateInventoryCapabilities(body) || denied : standalone;
}

export const InventoryCapabilities = createContext(OS_MODE ? denied : standalone);
export const useInventoryCapabilities = () => useContext(InventoryCapabilities);

export function Capability({ requires, children }) {
  const capabilities = useInventoryCapabilities();
  return requires.every((key) => capabilities[key] === true) ? children : null;
}

export function cataloguePayload(payload, capabilities) {
  const nullableNumbers = ['Recommended Retail Price', 'Sales Price', 'Unit Cost', 'Weight', 'Default Econ Order', 'Default Lead Time Days', 'Par Level'];
  const fields = Object.fromEntries(Object.entries(payload).map(([key, value]) => [key, nullableNumbers.includes(key) && value === '' ? null : value]));
  if (capabilities.inventoryFinanceRead) return fields;
  const { 'Unit Cost': cost, unit_cost: unitCost, ...publicFields } = fields;
  return publicFields;
}
