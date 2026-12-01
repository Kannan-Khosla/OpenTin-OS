> Current production paths and explicit posting/cutover opt-ins are documented in [PRODUCTION_CONNECTORS.md](PRODUCTION_CONNECTORS.md). The review-only/staging instructions below describe the earlier baseline; writes remain disabled by default.

# ERPNext accounting for OpenTin

OpenTin keeps its existing interface, staff login, Inventory and Minute Book. A server-configured ERPNext connection supplies accounting references, submitted records and reports. Local drafts and approvals remain review records. Every financial posting endpoint is locked; the ERPNext connector has no enabled create/submit/cancel/payment transport.

## Hosting and ownership

ERPNext is a separate service. An OpenTin Heroku dyno and its PostgreSQL database do not themselves install ERPNext. Use a client-owned ERPNext site, whether independently self-hosted or managed. Follow [Frappe's official Docker installation](https://github.com/frappe/frappe_docker) for self-hosting; provision persistence, HTTPS, backups, workers and upgrades as that deployment requires. Software licensing does not eliminate hosting or administration costs. Do not run an evaluation instance with real business records or use example administrator passwords in production.

This build does not create a paid service or change another Heroku app. Only `opentin-os` is the intended OpenTin release target. The ERPNext site must be provisioned before live acceptance. The construction tests use isolated synthetic provider data and temporary databases, never a client's accounting company.

## Client site preparation

1. In a separate test ERPNext site, create/select the intended Company. Set its home currency to CAD. A `sandbox` setting in OpenTin identifies that operator-selected test site; it does not turn a production ERPNext company into a sandbox.
2. Configure the Canadian chart of accounts, fiscal year, cost center and company default income, expense, receivable and payable accounts. Canada is available as a regional chart, but this is not proof of correct GST/HST/PST/QST filing or a payroll integration. The accountant must validate actual business tax treatment.
3. Create a dedicated integration user. Give it a custom read/report role for Company, Account, Item, Customer, Supplier, Sales Invoice, Purchase Invoice, Journal Entry, both sales/purchase tax templates, Fiscal Year and Cost Center. Configure permission to run the seven supported reports. Restrict Company access to the intended company. Do not grant create, write, submit, cancel, delete, email or payment execution permission for this review release. Avoid using an Administrator token.
4. Generate an API key/secret for that user. Credentials stay in the server's private environment; no browser credential form is provided. Client staff continue using their OpenTin accounts. Direct ERPNext administration is a separate administrator workflow.
5. Prepare active CAD leaf accounts, an enabled non-stock sales item and non-stock purchase item with a unit of measure and the appropriate sale/purchase flags. Set company-specific item accounts where necessary. Physical stock stays with OpenTin Inventory.
6. Prepare separate purchase and sales tax templates. Tax-exclusive additive percentage rules, supported compound rules and a single explicitly reviewed Actual tax row can be previewed. Inclusive, deduction, valuation or unrecognized tax rules block approval. Do not replace an unsupported tax treatment with a guessed zero.

## Private server configuration

Use `.env.erpnext.example` as an unfilled template. Keep the existing OpenTin database settings and `MINUTE_BOOK_SETTINGS_KEY` unchanged.

| Setting | Required value |
| --- | --- |
| `MINUTE_BOOK_ACCOUNTING_PROVIDER` | `erpnext` |
| `MINUTE_BOOK_ACCOUNTING_CONNECTIONS` | `disabled` during construction; `enabled` to permit owner verification and provider reads |
| `MINUTE_BOOK_ERPNEXT_ENVIRONMENT` | `sandbox` for the isolated test site; `production` only for the explicitly selected live site |
| `MINUTE_BOOK_ERPNEXT_URL` | Exact HTTPS site origin, without a path, query, fragment or embedded credentials |
| `MINUTE_BOOK_ERPNEXT_COMPANY` | Exact ERPNext Company name |
| `MINUTE_BOOK_ERPNEXT_API_KEY` | Dedicated read/report user's API key |
| `MINUTE_BOOK_ERPNEXT_API_SECRET` | Corresponding secret, server only |

Literal-loopback HTTP is accepted only with `sandbox` for local development. No arbitrary browser-supplied host is accepted. Partial credentials fail validation instead of establishing an ambiguous connection. Without details, the Accounting workspace opens in a disconnected state with no invented financial figures.

The default provider remains `quickbooks` for existing deployments. Explicitly selecting ERPNext preserves all QuickBooks drafts/mappings and authorization metadata in their own tables; it does not migrate or duplicate them into ERPNext. Only one runtime provider is active at a time.

## Owner workflow

1. Sign into OpenTin as an owner and open Accounting → Connection & mappings.
2. Choose **Verify ERPNext connection**. OpenTin verifies the configured API user and CAD company using read requests. No provider transaction is created and there is no OAuth/browser redirect.
3. Select default accounts, non-stock sales/purchase items, customer/supplier and the relevant tax template. Purchase and sales template names are explicitly distinguished. Save mappings.
4. Prepare an expense, supplier bill, customer invoice, cash sale, financial refund or balanced journal. Source-linked drafts retain their original snapshot. Review classification and exact tax amounts, then preview.
5. Review the native document type and warnings before approving the local preview. Editing a draft revokes approval. Changed sources, mappings, company or references require renewed review. Approval creates no official entry.
6. Read submitted company records and accrual financial reports. Provider data belongs to the connected company even when sample OpenTin drafts are selected. Pending/unavailable/partial reports must never be treated as complete statements.
7. Disconnect removes local read authority; configured credentials remain in the private server environment. An owner must verify again. Changing site/company/credentials invalidates saved authority.

Cash expenses, cash sales and financial refunds preview balanced ERPNext Journal Entry drafts. Supplier bills preview Purchase Invoice drafts; customer invoices preview Sales Invoice drafts. Cash-sale/refund journals do not apply payments to existing invoices, and refunds do not restock goods. Inventory cost and cost of goods are not inferred. Company defaults, localizations and custom mandatory fields may require additional ERPNext-side setup before any future posting implementation.

## Reports and limits

Supported report names are Profit and Loss Statement, Balance Sheet, Trial Balance, Cash Flow, General Ledger, Accounts Payable Summary and Accounts Receivable Summary. The integration requests accrual reports with a maximum 186-day range. Some reports need a configured fiscal year; a cross-fiscal-year window may need separate requests. A provider permission failure or unavailable report is shown as such. The UI marks bounded/partial results explicitly and provides the configured ERPNext link for the full report.

## Backup, rollback and acceptance

ERPNext authority is stored without API credentials in `erpnext_connection`; review data lives in `erpnext_mappings` and `erpnext_documents`. Additive initialization supports existing databases. Encrypted backups include durable review data; restore clears connection authority and requires a fresh owner verification. Never restore or rotate API secrets through a business-data archive.

Code rollback must preserve new tables. To return to QuickBooks, select `MINUTE_BOOK_ACCOUNTING_PROVIDER=quickbooks` and its existing configuration; do not delete or reinterpret ERPNext drafts. Do not drop tables or rotate the existing settings key as part of switching providers.

Before client use: verify the real test site's credentials and report permissions, compare every supported report with ERPNext at matching dates/currency, validate company isolation and the client's tax templates with the accountant, exercise reconnect/restore, and reconcile historical costs/opening balances. The local synthetic tests are not evidence of real provider acceptance. Financial posting remains unavailable after connection; enabling it would require a separate implementation and acceptance scope.

References: [REST API/authentication](https://docs.frappe.io/framework/user/en/api/rest), [Accounting reports](https://docs.frappe.io/erpnext/accounting-reports), [Regional chart of accounts](https://docs.frappe.io/erpnext/regional-chart-of-accounts), [Official ERPNext source](https://github.com/frappe/erpnext).
