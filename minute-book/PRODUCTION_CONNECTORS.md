**Production connectors — implementation and later activation**

This build adds production WooPayments verification, shared website/counter stock reservation and owner-confirmed ERPNext posting. Acceptance uses local records and controlled provider responses. No deployment, real charge, live configuration change or client-document upload is authorized by this document.

**Safe defaults and production configuration**

The ordinary local build keeps `MINUTE_BOOK_INTEGRATIONS=disabled`, `OPENTIN_OS_INTEGRATIONS=disabled`, `OPENTIN_CHECKOUT_ENABLED=false`, `OPENTIN_WEBSITE_CHECKOUT_ENABLED=false`, `MINUTE_BOOK_ACCOUNTING_CONNECTIONS=disabled` and `MINUTE_BOOK_ERPNEXT_POSTING=disabled`. Engineering fixtures explicitly inject offline providers. Final accounts and connection values must belong to the production store and ERPNext company; adding credentials alone does not enable writes.

The WooPayments adapter currently supports **WooPayments 11.3.0 / WooCommerce 11.3.1**. Unknown versions fail closed. Check the actual client versions before activation. Card collection stays on native Woo checkout; OpenTin reads the native SDK's capture evidence. Order/intent/merchant identity, CAD amount, effective mode, one fully captured charge and absence of refunds must agree.

WordPress option `opentin_mb_external_checkout` binds `enabled`, `authority`, `commerceInstanceId`, `environment`, `paymentMode` and `accountId`. Live mode requires `environment=production`, `paymentMode=prod`, WordPress's production environment and the matching native live merchant. Explicit non-production test configurations remain available for engineering checks only.

**Counter cancellation and recovery**

Before native provider HTTP, a counter payment attempt is journaled under the sale's database mutex. An attached card sale created with this guard can be explicitly cancelled only if no payment attempt may exist. The merchant closes payment first; the backend then releases the exact canonical reservation. A late native attempt encounters the cancellation tombstone and is rejected before provider HTTP. Release retries reuse the durable command and proof.

Paid sales, legacy sales without guard provenance, and attempted/uncertain payments retain stock for reconciliation. There is no blind expiry, automatic refund or provider void. Closing a payment dialog alone does not cancel a sale. Native Woo cancellation proof cannot itself modify physical stock.

**Website and counter inventory**

Both channels reserve the same canonical location rows under the same Inventory stock mutex. Website orders retain the ordinary Woo import, webhook and fulfillment workflow; counter orders retain their private checkout association. Website payment does not automatically pick or fulfill goods. Staff finish the Inventory workflow.

The WordPress bridge synchronously admits classic checkout, Store API checkout and order-pay retries before payment. Requests contain native order/line/product IDs and whole quantities; the backend selects locations and validates availability. Mapped self-managed physical simple products and variations are supported. Unsupported/shared-stock/bundle/virtual products fail admission rather than inventing stock. Native Woo still calculates website shipping, discounts, fees and tax.

At the eventual coordinated cutover:

- Reconcile physical counts, mappings, existing pending/paid/picked orders and the opening allocations. Establish the matching active stock-authority row; code preparation is not permission to change stock ownership.
- Enable `MINUTE_BOOK_INTEGRATIONS`, `OPENTIN_OS_INTEGRATIONS` and `OPENTIN_CHECKOUT_ENABLED` with the matching production authority instance/generation and commerce identity.
- Set `OPENTIN_WEBSITE_CHECKOUT_ENABLED=true`, a dedicated 32–1024-byte `OPENTIN_WEBSITE_BRIDGE_KEY`, and `OPENTIN_CHECKOUT_COMMERCE_INSTANCE_ID`. Internal Inventory service keys remain separate and are derived from the persistent settings key.
- Privately define `OPENTIN_OS_URL=https://os.opentin.ca` and the same `OPENTIN_OS_WEBSITE_KEY` on WordPress; enable boolean option `opentin_os_website_enabled` only at cutover.
- Configure signed order webhooks at `https://os.opentin.ca/inventory/api/integrations/woocommerce/webhooks/orders`, and verify the existing reconciliation/writeback worker. Woo receives canonical sellable availability.
- Retire competing stock writers and review plugins that automatically complete physical orders. Website authority disables native Woo stock reduction/restocking and native checkout holds, preventing a second writer or duplicate hold.

The public website endpoint is `POST /api/commerce/website/reserve`. Signed exact-byte requests, timestamp bounds and durable nonces protect it; browser origins/cookies, replay, oversized input and redirects are rejected. Private Inventory routes remain loopback-only. Website cancellation/webhook retries release ordinary unpicked holds once. Unknown outcomes keep their original order identity for recovery.

**ERPNext posting setup**

ERPNext must already run as a separate client-owned service. Configure the exact HTTPS site, Company, production environment and dedicated API user's key/secret, with `MINUTE_BOOK_ACCOUNTING_PROVIDER=erpnext`. Connections and posting are independent opt-ins.

A site administrator must install [posting-fields.json](/Users/kannankhosla/Desktop/Codex/opentin/minute-book/integrations/erpnext/posting-fields.json). It contains only field definitions, no credentials or business records. It is the argument object for Frappe's `frappe.custom.doctype.custom_field.custom_field.create_custom_fields`: it adds a unique `custom_opentin_posting_key` and an immutable `custom_opentin_payload_hash` to Journal Entry, Sales Invoice and Purchase Invoice. Both fields are excluded from copy and cannot change after initial assignment. `update=false` deliberately avoids silently rewriting conflicting existing definitions.

For a bench-managed site, an administrator can pass the JSON contents as `--kwargs` to `bench --site <actual-site> execute frappe.custom.doctype.custom_field.custom_field.create_custom_fields`. Verify the site and backup first. No such command was executed against a real ERPNext site in this build. The connector checks native DocType metadata and refuses posting without the expected unique/immutable fields.

The integration user needs company-scoped read/create/write/submit permissions for supported documents and read/report access to references. Schema customization, delete/cancel, bank execution and stock permissions are not required. Native ERPNext validation and submit permissions stay enforced.

After setup, `MINUTE_BOOK_ERPNEXT_POSTING=enabled` permits an owner to post an explicitly approved **store** draft through a separate confirmation showing the company and amount. Sample drafts cannot post. Expenses, cash sales and financial refunds use balanced Journal Entries; bills use Purchase Invoices; customer invoices use Sales Invoices; reviewed journals remain Journal Entries. Invoices use `update_stock=0`. No bank transfer, gateway refund, Payment Entry, automatic invoice settlement or inferred historical cost-of-goods entry is sent.

The native draft and submitted result must match the approved payload. Unique posting keys prevent a second native document for the same request. After a possible write timeout the frozen approval is retained and blind retries are blocked. **Check ERPNext posting** performs provider reads only: it marks the local record posted only after finding the matching submitted native document. Missing, draft or changed records require reconciliation and are never automatically submitted by that check.

**Backups and release boundaries**

Preserve `MINUTE_BOOK_SETTINGS_KEY`; rotation requires planned re-encryption. Durable counter commands are included in encrypted Books archives. Website authentication nonces are excluded and cannot regain authority on restore. Full recovery still needs a database backup covering Inventory, Books, identity and GST plus retained encryption keys. A Books archive does not undo external Woo/ERPNext effects.

Exclude `.env`, fixture databases/credentials, private documents and the confidential 2025 receipt folder from packaging. The only approved eventual destination remains **opentin-os / os.opentin.ca**. Actual merchant acceptance, opening balances and production cutover follow after credentials are supplied.

Primary references: [Woo order-payment flows](https://woocommerce.com/document/managing-orders/paying-for-orders/), [Frappe REST API](https://docs.frappe.io/framework/user/en/api/rest), [native submit](https://github.com/frappe/frappe/blob/version-15/frappe/client.py), [DocType metadata](https://github.com/frappe/frappe/blob/version-15/frappe/desk/form/load.py).
