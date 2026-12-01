# Minute Book — operating release scope

13 October 2026. Continue Delivery. Version 0.3.0 extends the operating release with Heroku persistence. The owner authorized deployment exclusively to the client-owned `opentin-os`. Live Woo credentials, real charges, inventory mutations and changes to other Heroku apps/accounts remain outside this deployment.

The release is a single-business, CAD operations book with separate demonstration and store workspaces. WooCommerce remains the product/order authority, WooPayments handles card details and settlement, and the existing inventory controller remains the only physical stock writer.

## Build acceptance

| Work | User outcome | Required evidence |
| --- | --- | --- |
| MB-017 Access | First owner setup, sign-in/out, owner/staff roles, account revocation, password changes, audit history. No default password. | Cookie, login throttling, role, setup and revocation checks. |
| MB-018 Expense records | Private receipt files and append-only corrections with an explanation; original entries stay visible. | File bounds/type checks, authorized download, reversal idempotency and report reconciliation. |
| MB-019 Cash book | Opening float, money added/removed, counted close, expected balance and discrepancy history. | One open session, double-submit protection and exact cent arithmetic across expenses/sales/refunds. |
| MB-020 History and reports | Whole-book totals, date ranges, paged search, tender/category breakdown and CSV. | Totals beyond the latest 1,000 entries; refund and reversal offsets; formula-safe CSV. |
| MB-021 Refund reconciliation | Native Woo refunds reflected as separate offsetting records with their date/reason. Open the original Woo order for processor refunds and follow the inventory application's return procedure. | Contract validation, duplicate-proof mirroring and bounded historical reconciliation. A monetary refund must not silently restock goods. |
| MB-023 Heroku | Durable Postgres records, encrypted Woo settings, safe overlapping releases, private setup, PORT binding and a release migration command. | Actual Postgres concurrency/restart checks, encrypted restore, production build and hosted smoke evidence. |
| MB-022 Operations | Encrypted backup download, restore command that requires a new directory, installable phone shell, production static server and HTTPS deployment package. | Backup round trip, corrupt/wrong-password rejection, protected data paths, production build and isolated server checks. |

No new CRM, payroll, accounting certification, automatic offline charge queue or new payment processor is introduced. The browser now presents a QR and shareable link to the same WooCommerce order's hosted checkout, with server verification and explicit stock handoff. Native phone NFC collection is outside this slice. The UI identifies pending payment, unresolved inventory, sample data, lost network and partial failures.

23 October 2026: WI-025 adds local QR generation, copy/share with manual fallback, visible-dialog payment checks, stricter same-store checkout URL validation and a sales-only paginated unfinished-order queue. No schema change. All real store/merchant/phone acceptance remains deferred; exact local evidence is in `../artifacts/payment-checkout/VERIFICATION.md`.

## Integration contracts

All APIs require an authenticated session, except health, session discovery and first-owner setup/sign-in. Mutation requests retain exact-origin/Host checking, JSON content type and `X-Minute-Book: 1`. Owner-only operations include connection credentials, team changes, corrections, cash close, exports, backup and audit. Staff can record sales/expenses, attach receipts and inspect the book. Authentication stores opaque session hashes and salted password hashes; secrets never enter frontend persistence.

`GET /api/history` accepts `from`, `to`, `search`, `type`, `method`, `page`, `pageSize`. `GET /api/report` uses explicit date boundaries. Books expose equivalent local/store interfaces for history, reports, transaction detail, expense reversals and cash sessions. Store refunds are immutable offset entries keyed by Woo refund identity. Uploads are private database blobs linked to existing expenses, never publicly served files.

Schema changes are additive. Backups include both books, authentication/audit records, receipts and connection settings inside an authenticated encrypted package. Restoring never overwrites the running data directory. Existing operations are stopped before switching to a restored directory.

## Configuration after implementation

1. A server and HTTPS hostname for phone/multi-device access; the deployment package configures a single durable instance.
2. First-owner credentials and staff accounts; business display name and chosen operating timezone.
3. Woo store URL and dedicated Read/Write consumer key/secret; install/update the packaged bridge and verify the existing inventory/WooPayments configuration.
4. Opening cash count and backup destination/retention responsibility. Keep the backup passphrase separately.
5. Merchant country, supported phone and WooPayments live/test mode, followed by staged payment, refund, inventory and recovery acceptance.

Local automated safety checks run during construction. Merchant onboarding and live/store/device acceptance remain deferred as requested. Heroku deployment is now explicitly authorized for the client app; its actual status is recorded in `artifacts/HEROKU_RELEASE.md`. A local green build is not evidence of live payment or inventory readiness.
