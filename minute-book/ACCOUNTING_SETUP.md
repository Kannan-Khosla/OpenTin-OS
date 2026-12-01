# OpenTin Accounting — connection and operating guide

ERPNext is also supported as a server-selected accounting provider. See [ERPNEXT_SETUP.md](ERPNEXT_SETUP.md) for hosting, private configuration, permissions, native previews and acceptance. The QuickBooks setup below remains valid for existing deployments. Both providers retain the unconditional financial posting lock and keep their draft/mapping data separate.

Version 0.5.0 adds a native Accounting workspace at `/#accounting` for owner and bookkeeper accounts. It uses the existing OpenTin login and client-owned QuickBooks Online company. Inventory stays independent and remains the physical stock writer.

## This release is review only

The server always supplies `financialWritesEnabled: false` and rejects every public accounting posting request with HTTP423 before any document change or provider call. There is no browser setting or environment flag that enables financial posting in this release. Local drafts and approvals do not create official financial entries. Automated posting, bank transfers, payment collection, customer email and stock changes are not performed by Accounting.

The connector includes a guarded create operation with synthetic test coverage for a future separately authorized activation. Building that code does not authorize running it. Production provider acceptance, accounting policy review, historical cost support and safe cutover are required before any future financial activation.

## What can be used

- Overview: connection state, local draft counts, explicit limitations and source-workspace selection.
- Draft review: expenses, bills, invoices, sales, refunds and balanced journals; source-linked preparation; exact-cent amounts; tax/classification review; previews; owner approval; optimistic revisions. Drafts are stored durably, independently of the existing financial books.
- Provider records: paginated read-only QuickBooks purchases, bills, invoices, sales/refund receipts, credit memos and journal entries.
- Reports: profit/loss, balance sheet, trial balance, cash flow, general ledger and receivable/payable aging, rendered with their reported dates, currency and applicable basis. Requests use at most 186 days; aging is requested as of the selected end date. Rendering above 1,000 rows or eight nesting levels is explicitly marked partial and links to QuickBooks for the full report. Malformed responses show an error and retry.
- Connection: owner-only authorization/disconnection and account/reference mapping. Bookkeepers can read and prepare drafts but cannot connect, map, approve or post.

There are no invented live balances when disconnected. Source amounts do not establish tax treatment. Current Inventory item costs do not establish historical cost of goods. Receiving-linked spending requires explicit asset-versus-expense classification. A financial refund does not restock goods. Bank matching, tax filing, payroll and official period closing remain in QuickBooks where this integration does not expose a supported equivalent.

## Client-owned setup, after construction

The client owns the QuickBooks company/subscription and authorizes a client-controlled Intuit application. Verify the selected Canadian company's plan, home currencyCAD, required API capabilities and production application eligibility with the client/accountant. Register the exact callback for the deployment:

`https://os.opentin.ca/api/accounting/oauth/callback`

Use separate sandbox and production credentials. Preserve the existing persistent `MINUTE_BOOK_SETTINGS_KEY`; do not rotate it to add Accounting. Register these values privately on **opentin-os only** when connection testing is authorized:

| Setting | Value |
| --- | --- |
| `MINUTE_BOOK_QBO_CLIENT_ID` | Intuit app ClientID for the selected environment |
| `MINUTE_BOOK_QBO_CLIENT_SECRET` | Corresponding private ClientSecret; backend only |
| `MINUTE_BOOK_QBO_ENVIRONMENT` | `sandbox` initially; `production` only for a separately authorized company connection |
| `MINUTE_BOOK_ACCOUNTING_CONNECTIONS` | `disabled` during construction; `enabled` permits owner OAuth authorization and provider reads |
| `MINUTE_BOOK_PUBLIC_ORIGIN` | Existing exact `https://os.opentin.ca` |
| `MINUTE_BOOK_SETTINGS_KEY` | Existing private persistent32-byte base64 key; unchanged |

An optional `MINUTE_BOOK_ACCOUNTING_ORIGIN` supports an exact local sandbox loopback HTTP origin during development. Hosted callbacks must use the canonical HTTPS origin. Client secrets/tokens must never be pasted into browser forms, source control, reports or chat.

After configuration, an owner opens Accounting → Connection and chooses Connect QuickBooks, signs in at Intuit, and grants access to the intended company. The accounting OAuth scope grants provider access; OpenTin's stricter no-financial-write policy still applies. State is single-use, expiry-limited and bound to the initiating owner, callback and environment. Tokens are encrypted at rest; refresh rotation is serialized and persistent. Disabled/expired connections show reconnect guidance rather than implying synchronization succeeded.

Select active account, tax-code, customer/vendor and non-stock sales-item mappings from that company. Only Service/NonInventory sales items are accepted so the connector cannot become a second stock writer. Company/environment changes invalidate existing approval/mapping bindings. Every imported source stays unapproved until its amounts and classification have been reviewed.

## Data and recovery

Four additive tables use the existing auth database/pool: accounting_connection, accounting_oauth_flows, accounting_mappings, accounting_documents. No existing book entries, stock rows or opening balances are rewritten. Older backups remain supported. New encrypted backups include durable draft/mapping metadata. Restore clears accounting connection tokens and pending OAuth flows; an owner must authorize again. The archive/settings key remains protected by the existing recovery process. An uncertain future posting outcome is retained for manual reconciliation and cannot be blindly retried.

For Heroku, stage the allowlisted source using `scripts/stage-heroku-release.py`, verify the candidate in isolation, capture this app's backup and use the normal additive release migration. No additional dyno/database/provider subscription is created by this build. Code rollback must preserve the new tables and persistent key; do not drop schemas as a rollback. No live release or financial activation is implied by a local successful build.

## Acceptance still required with client access

1. Authorize a real client-owned sandbox company and verify scopes, callback, rotation, reauthorization and disconnect.
2. Confirm Canadian tax behavior and exact payload support with the accountant. A validated local preview is not evidence of provider acceptance.
3. Compare supported provider records and reports with QuickBooks itself, including dates, currency, accounting basis, pagination and empty reports.
4. Reconcile approved opening balances, historic stock costs, refunds, payout fees and single-writer ownership before any proposed financial cutover.
5. Prepare a separate reviewed activation scope if official financial posting is later requested. This release deliberately cannot execute it.

Official references: [Intuit authorization](https://developer.intuit.com/app/developer/qbo/docs/develop/authentication-and-authorization), [expense API](https://developer.intuit.com/app/developer/qbo/docs/api/accounting/all-entities/purchase), [reports](https://developer.intuit.com/app/developer/qbo/docs/workflows/run-reports), [webhook/catch-up guidance](https://developer.intuit.com/app/developer/qbo/docs/develop/webhooks/best-practices).
