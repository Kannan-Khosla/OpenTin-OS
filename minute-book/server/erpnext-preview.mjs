const expenseTypes = new Set(["Expense", "Other Expense", "Cost of Goods Sold", "Other Current Asset", "Fixed Asset", "Other Asset"]);
const incomeTypes = new Set(["Income", "Other Income"]);
const journalTypes = new Set([...expenseTypes, ...incomeTypes, "Bank", "Credit Card", "Other Current Liability", "Long Term Liability", "Equity"]);
const money = cents => cents / 100;

function rateTax(cents, value) {
  const match = /^(\d{1,3})(?:\.(\d{1,6}))?$/.exec(String(value));
  if (!match || Number(value) > 100) return null;
  const scale = 10n ** BigInt((match[2] || "").length);
  const numerator = BigInt(cents) * BigInt(match[1] + (match[2] || ""));
  const divisor = 100n * scale;
  return Number((numerator + divisor / 2n) / divisor);
}

// Plans contain draft ERPNext documents only; this module has no write transport.
export async function buildERPNextPreview({ document, mappings, connection, read }) {
  const issues = [], warnings = [];
  const company = connection.companyName || "";
  const defaults = connection.companyDefaults || {};
  const cached = new Map();
  async function reference(entity, id, label) {
    if (!id) { issues.push(`${label} is required.`); return null; }
    if (!connection.connected) return null;
    const key = `${entity}:${id}`;
    if (!cached.has(key)) cached.set(key, await read(entity, id));
    const ref = cached.get(key);
    if (!ref || ref.Active === false || ref.CurrencyRef?.value && ref.CurrencyRef.value !== "CAD" || ref.Native?.company && ref.Native.company !== company) {
      issues.push(`${label} must be an active compatible reference in the configured CAD company.`); return null;
    }
    return ref;
  }
  async function account(id, label, types) {
    const ref = await reference("Account", id, label);
    if (ref && (ref.Native?.is_group || types && !types.has(ref.AccountType))) { issues.push(`${label} must be an active leaf account of the correct type.`); return null; }
    return ref;
  }
  async function nonStock(id, purchase) {
    const ref = await reference("Item", id, purchase ? "Non-stock purchase item" : "Non-stock sales item");
    if (ref && (!["Service", "NonInventory"].includes(ref.Type) || Number(ref.Native?.is_stock_item) !== 0 || !ref.Native?.stock_uom || Number(ref.Native[purchase ? "is_purchase_item" : "is_sales_item"]) !== 1)) {
      issues.push("Use an enabled non-stock item with a unit of measure and the correct purchase/sales permission."); return null;
    }
    return ref;
  }
  function costCenter(ref) {
    if (ref && (["Income", "Other Income", "Expense", "Other Expense", "Cost of Goods Sold"].includes(ref.AccountType)) && !defaults.cost_center) issues.push("Configure the company cost center before reviewing income or expense entries.");
    return defaults.cost_center ? { cost_center: defaults.cost_center } : {};
  }
  const paidExpense = document.kind === "expense", purchase = paidExpense || document.kind === "bill";
  const cashSale = document.kind === "sale" || document.kind === "refund";
  const invoice = ["bill", "invoice"].includes(document.kind);
  const base = { docstatus: 0, company, posting_date: document.date };
  if (!company) issues.push("Verify the configured ERPNext company before approval.");
  if (!Number.isSafeInteger(document.netCents) || !Number.isSafeInteger(document.taxCents)) return { entity: "Journal Entry", payload: null, issues: [...issues, "Review exact net and tax amounts before building the ERPNext plan."], warnings };
  const lines = document.lines?.length ? document.lines : [{ accountId: mappings.expenseAccountId, itemId: mappings.salesItemId, amountCents: document.netCents, description: document.description }];
  const taxes = [];
  if (document.kind !== "journal") {
    const tax = await reference("TaxCode", document.taxCodeId || mappings.taxCodeId, "Reviewed tax template");
    const native = tax?.Native;
    const expected = purchase ? "Purchase Taxes and Charges Template" : "Sales Taxes and Charges Template";
    if (tax && (native?.doctype !== expected || native.company !== company || !Array.isArray(native.taxes))) issues.push(`Choose a ${purchase ? "purchase" : "sales"} tax template from the configured company.`);
    else if (native) {
      if (native.taxes.length > 30) issues.push("Review this complex tax template in ERPNext; at most 30 tax rows are supported here.");
      let total = 0;
      for (const [index, row] of native.taxes.slice(0, 30).entries()) {
        if (!row || typeof row !== "object") { issues.push("The tax template contains an invalid row."); continue; }
        if (Number(row.included_in_print_rate || 0) !== 0 || Number(row.included_in_paid_amount || 0) !== 0) issues.push("Tax-inclusive templates require review in ERPNext; OpenTin amounts are tax-exclusive.");
        if (row.add_deduct_tax && row.add_deduct_tax !== "Add" || row.category && row.category !== "Total") issues.push("Tax deduction or inventory valuation rules require review in ERPNext.");
        let amount;
        if (row.charge_type === "Actual" && native.taxes.length === 1) amount = document.taxCents;
        else if (row.charge_type === "On Net Total") amount = rateTax(document.netCents, row.rate);
        else if (["On Previous Row Amount", "On Previous Row Total"].includes(row.charge_type)) {
          const previous = Number(row.row_id);
          if (Number.isInteger(previous) && previous > 0 && previous <= index) amount = rateTax(row.charge_type === "On Previous Row Amount" ? taxes[previous - 1]?.cents : document.netCents + taxes.slice(0, previous).reduce((sum, taxRow) => sum + taxRow.cents, 0), row.rate);
        }
        if (!Number.isSafeInteger(amount) || amount < 0) { issues.push("This tax rule cannot be reproduced safely. Review it in ERPNext."); amount = 0; }
        const ref = await account(row.account_head, "Tax account", new Set(["Other Current Asset", "Other Asset", "Other Current Liability", "Long Term Liability"]));
        taxes.push({ cents: amount, account: row.account_head, description: row.description || "Reviewed tax", ref });
        total += amount;
      }
      if (total !== document.taxCents) issues.push("The reviewed tax amount must match the selected ERPNext tax template, rounded to exact cents.");
    }
    const party = document.partyId || mappings[purchase ? "vendorId" : "customerId"];
    if (party || invoice) await reference(purchase ? "Vendor" : "Customer", party, purchase ? "Supplier" : "Customer");
  }
  let payload, entity;
  if (invoice) {
    const bill = document.kind === "bill";
    const item = bill ? await nonStock(mappings.purchaseItemId, true) : null;
    const party = document.partyId || mappings[bill ? "vendorId" : "customerId"];
    const control = defaults[bill ? "default_payable_account" : "default_receivable_account"];
    await account(control, bill ? "Company payable account" : "Company receivable account", new Set([bill ? "Accounts Payable" : "Accounts Receivable"]));
    entity = bill ? "Purchase Invoice" : "Sales Invoice";
    payload = { ...base, doctype: entity, currency: "CAD", conversion_rate: 1, update_stock: 0, disable_rounded_total: 1,
      ...(bill ? { supplier: party, credit_to: control, is_paid: 0 } : { customer: party, debit_to: control, is_pos: 0 }),
      items: [], taxes: taxes.map(row => ({ charge_type: "Actual", account_head: row.account, description: row.description, tax_amount: money(row.cents), ...(bill ? { category: "Total", add_deduct_tax: "Add" } : {}) })) };
    for (const line of lines) {
      const selected = bill ? item : await nonStock(line.itemId || mappings.salesItemId, false);
      const ownDefaults = selected?.Native?.item_defaults?.find(row => row.company === company) || {};
      const accountId = bill ? line.accountId || mappings.expenseAccountId || ownDefaults.expense_account || defaults.default_expense_account : ownDefaults.income_account || defaults.default_income_account;
      const ref = await account(accountId, bill ? "Expense or asset account" : "Sales income account", bill ? expenseTypes : incomeTypes);
      payload.items.push({ item_code: selected?.Id || "", item_name: selected?.Name || selected?.Id || "", uom: selected?.Native?.stock_uom || "", stock_uom: selected?.Native?.stock_uom || "", conversion_factor: 1, qty: 1, rate: money(line.amountCents), description: line.description || document.description, [bill ? "expense_account" : "income_account"]: accountId, ...costCenter(ref) });
    }
  } else {
    entity = "Journal Entry";
    payload = { ...base, doctype: entity, voucher_type: "Journal Entry", user_remark: document.description, multi_currency: 0, accounts: [] };
    function leg(ref, cents, debit, description) {
      if (!Number.isSafeInteger(cents) || cents <= 0) return;
      payload.accounts.push({ account: ref?.Id || "", account_currency: "CAD", exchange_rate: 1, debit_in_account_currency: debit ? money(cents) : 0, credit_in_account_currency: debit ? 0 : money(cents), user_remark: description || document.description, ...costCenter(ref) });
    }
    if (document.kind === "journal") {
      for (const line of lines) leg(await account(line.accountId, "Journal account", journalTypes), line.amountCents, line.side === "debit", line.description);
    } else {
      for (const line of lines) {
        let ref;
        if (paidExpense) ref = await account(line.accountId || mappings.expenseAccountId, "Expense or asset account", expenseTypes);
        else {
          const selected = await nonStock(line.itemId || mappings.salesItemId, false);
          const ownDefaults = selected?.Native?.item_defaults?.find(row => row.company === company) || {};
          ref = await account(ownDefaults.income_account || defaults.default_income_account, "Sales income account", incomeTypes);
        }
        leg(ref, line.amountCents, paidExpense || document.kind === "refund", line.description);
      }
      for (const row of taxes) leg(row.ref, row.cents, paidExpense || document.kind === "refund", row.description);
      leg(await account(document.paymentAccountId || mappings.paymentAccountId, "Payment account", new Set(["Bank", "Credit Card"])), document.amountCents, document.kind === "sale");
      if (cashSale) warnings.push("This financial journal does not apply payment to an ERPNext invoice or restock inventory. Reconcile any related invoice separately.");
    }
    const balance = payload.accounts.reduce((sum, row) => sum + Math.round(row.debit_in_account_currency * 100) - Math.round(row.credit_in_account_currency * 100), 0);
    if (balance !== 0 || payload.accounts.length < 2) issues.push("The ERPNext journal must balance exactly before approval.");
  }
  return { entity, payload, issues: [...new Set(issues)], warnings };
}
