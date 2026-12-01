// Synthetic provider data only. This fixture never connects to an external site.
export function fixtureERPNext() {
  const company = "OpenTin Fixture Inc.", calls = [];
  const companyData = { name: company, default_currency: "CAD", default_receivable_account: "Debtors - OF", default_payable_account: "Creditors - OF", default_income_account: "Sales - OF", default_expense_account: "Office Expense - OF", cost_center: "Main - OF" };
  const account = (name, account_type, root_type) => ({ name, account_name: name, company, account_type, root_type, account_currency: "CAD", disabled: 0, is_group: 0 });
  const resources = {
    Company: [companyData],
    Account: [account("Office Expense - OF", "Expense Account", "Expense"), account("Bank - OF", "Bank", "Asset"), account("GST Paid - OF", "Tax", "Asset"), account("GST Collected - OF", "Tax", "Liability"), account("Sales - OF", "Income Account", "Income"), account("Debtors - OF", "Receivable", "Asset"), account("Creditors - OF", "Payable", "Liability")],
    Item: [{ name: "OpenTin service", item_code: "OpenTin service", item_name: "OpenTin service", stock_uom: "Nos", disabled: 0, is_stock_item: 0, is_sales_item: 1, is_purchase_item: 1, item_defaults: [{ company, income_account: "Sales - OF", expense_account: "Office Expense - OF" }] }],
    Supplier: [{ name: "Fixture Supplier", supplier_name: "Fixture Supplier", disabled: 0, default_currency: "CAD" }],
    Customer: [{ name: "Fixture Customer", customer_name: "Fixture Customer", disabled: 0, default_currency: "CAD" }],
    "Fiscal Year": [{ name: "2026", year_start_date: "2026-01-01", year_end_date: "2026-12-31", disabled: 0, companies: [{ company }] }],
    "Cost Center": [{ name: "Main - OF", company, disabled: 0, is_group: 0 }],
    "Purchase Invoice": [{ name: "PINV-FIXTURE-1", supplier: "Fixture Supplier", supplier_name: "Fixture Supplier", company, docstatus: 1, currency: "CAD", posting_date: "2026-10-28", grand_total: 105, outstanding_amount: 105, is_paid: 0, is_return: 0 }],
    "Sales Invoice": [{ name: "SINV-FIXTURE-1", customer: "Fixture Customer", customer_name: "Fixture Customer", company, docstatus: 1, currency: "CAD", posting_date: "2026-10-28", grand_total: 210, outstanding_amount: 210, is_pos: 0, is_return: 0 }],
    "Journal Entry": [{ name: "JV-FIXTURE-1", company, docstatus: 1, posting_date: "2026-10-28", total_debit: 105, total_credit: 105, user_remark: "Synthetic accounting journal" }],
  };
  for (const purchase of [true, false]) {
    const doctype = purchase ? "Purchase Taxes and Charges Template" : "Sales Taxes and Charges Template";
    resources[doctype] = [{ name: "GST 5% - OF", title: "GST 5% - OF", doctype, company, disabled: 0, taxes: [{ charge_type: "On Net Total", rate: 5, account_head: purchase ? "GST Paid - OF" : "GST Collected - OF", description: "GST", category: "Total", add_deduct_tax: "Add", included_in_print_rate: 0 }] }];
  }
  const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
  const transport = async (input, init = {}) => {
    const url = new URL(input), method = init.method || "GET";
    calls.push({ method, path: decodeURIComponent(url.pathname), search: Object.fromEntries(url.searchParams) });
    if (method !== "GET") throw new Error("Synthetic ERPNext fixture forbids every remote mutation.");
    if (url.pathname === "/api/method/frappe.auth.get_logged_user") return json({ message: "integration@fixture.invalid" });
    if (url.pathname === "/api/method/frappe.desk.query_report.run") {
      return json({ message: { prepared_report: false, columns: [{ fieldname: "account", label: "Account", fieldtype: "Link", options: "Account" }, { fieldname: "amount", label: "Amount", fieldtype: "Currency" }], result: [{ account: "Fixture revenue", amount: 200 }, { account: "Fixture operating expense", amount: 100 }] } });
    }
    const path = url.pathname.match(/^\/api\/resource\/([^/]+)(?:\/(.+))?$/);
    if (!path) return json({ error: "Unsupported synthetic endpoint" }, 404);
    const type = decodeURIComponent(path[1]), name = path[2] && decodeURIComponent(path[2]);
    const records = resources[type];
    if (!records) return json({ error: "Unsupported synthetic resource" }, 404);
    if (name) { const data = records.find(row => row.name === name); return data ? json({ data: structuredClone(data) }) : json({ error: "Synthetic record not found" }, 404); }
    const filters = JSON.parse(url.searchParams.get("filters") || "[]");
    const allowed = records.filter(row => filters.every(filter => {
      const [field, operator, value] = filter.length === 4 ? filter.slice(1) : filter;
      if (row[field] === undefined) return true;
      if (operator === "=") return row[field] === value;
      if (operator === ">=") return row[field] >= value;
      if (operator === "<=") return row[field] <= value;
      return true;
    }));
    const start = Number(url.searchParams.get("limit_start") || 0), limit = Number(url.searchParams.get("limit_page_length") || 100);
    return json({ data: structuredClone(allowed.slice(start, start + limit)) });
  };
  return { company, resources, calls, transport, options: { accountingProvider: "erpnext", accountingConnectionsEnabled: true, erpnextUrl: "https://erpnext.fixture.invalid", erpnextCompany: company, erpnextApiKey: "synthetic-key", erpnextApiSecret: "synthetic-secret", erpnextEnvironment: "sandbox", erpnextTransport: transport } };
}
