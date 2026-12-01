# OpenTin Minute Book

OpenTin's private, mobile-friendly operating book for off-website sales, expenses, cash reconciliation and WooCommerce inventory handoff. Version 0.3.0 adds restart-safe Heroku Postgres persistence to the operating features in [PRODUCT_COMPLETION.md](PRODUCT_COMPLETION.md). The authorized deployment target is the client-owned `opentin-os`; see [deployment instructions](DEPLOYMENT.md) and `artifacts/HEROKU_RELEASE.md` for its actual release status. Woo credentials and live payment acceptance remain pending.

## What is built

- Owner setup, owner/staff accounts, sign-in/out, password changes, immediate account revocation and an activity trail.
- Expenses with private JPEG/PNG/PDF receipts, reasoned append-only reversals and searchable history.
- Cash opening float, deposits/withdrawals, counted closing, expected balance and preserved differences. Each action is bound to a particular drawer session.
- Whole-book SQL reports, date ranges, payment/category breakdown, paginated history and formula-safe CSV exports. The overview uses full totals, even when its activity preview only loads 1,000 rows.
- Isolated demo and store workspaces; stable sale intents, native Woo quotes/tax, hosted WooPayments checkout, payment verification, reservation and explicit inventory handoff.
- Read-only Woo refund reconciliation, including older completed orders. Original sales remain; refunds are separate offsetting entries.
- Encrypted backup download and a restore command that refuses to overwrite existing data. Installable phone shell, offline explanation and a single-server HTTPS deployment package.

This is an operating ledger for one CAD business. It does not import website revenue, replace accounting software, or create statutory corporate minutes. An expense marked “Business card” records money already spent; it does not initiate a payment.

## Local start

Use the supported Node 24.x release line with `node:sqlite`. Heroku installs the latest supported patch from that line.

```sh
npm ci
npm run dev
```

Open [Minute Book](http://127.0.0.1:4317). The UI uses port 4317 and API port 4318 on loopback. Create the first owner account; there is no default password. The demo workspace contains fictional stationery products and simulated payments. Store keys can be added later.

For a single server serving the built UI:

```sh
npm run build
npm start
```

Open port 4318. `npm run preview` needs the API running separately. For phone access and hosting, use [DEPLOYMENT.md](DEPLOYMENT.md).

## Daily use

1. Open **Cash book**, count the opening float, and start a session.
2. **Record a sale** for cash, confirmed e-transfer, or WooPayments. A pending card checkout is not money received. Hand over goods only after payment is verified and complete the inventory step.
3. **Add expense**, then open its detail to attach up to five private receipts, 4 MB each. Files are downloaded only after sign-in.
4. If an expense is wrong, an owner selects **Correct this expense**, gives a reason and records the reversal. Add a new expense with the correct details. Neither record is deleted.
5. Use the original Woo order for a refund, then refresh the sale. A manual Woo refund is an accounting record and does not prove a processor transfer. Physical returns require the existing inventory workflow; Minute Book does not issue restock writes.
6. Count cash at the end of the shift and close the session. The difference from expected cash is preserved. Unresolved store cash transactions block closing until reconciled.
7. Use **Reports** and **Transactions** for date ranges, full history and CSV. Owners create an encrypted backup from **Workspace** and save it outside the server.

The ledger uses integer cents. Refunds and corrections offset gross amounts without erasing history. Cash drawer transfers are separate from sales/expenses. Net movement is not profit; cash movement is not a bank balance. The selected operating timezone applies to new records; existing dated records are preserved.

## Permissions

| Action | Staff | Owner |
| --- | --- | --- |
| Read history, reports, receipts and cash status | Yes | Yes |
| Record expenses/sales, attach receipts, open/add/remove drawer cash | Yes | Yes |
| Reverse expenses, close cash, export CSV | No | Yes |
| Manage Woo credentials, team, business profile, backups and audit trail | No | Yes |

Passwords use salted scrypt hashes. Sessions use opaque, server-stored hashes and expire after 12 hours; cookies are HttpOnly/SameSiteStrict and Secure when hosted. Login attempts are bounded and throttled. Account changes revoke sessions. Mutations require exact Host/Origin checks and the application request header. No card numbers enter Minute Book.

## Data and recovery

When `DATABASE_URL` is set, all durable records use Postgres schemas (`minute_book_demo`, `minute_book_store`, `minute_book_auth`); Woo credentials are encrypted with the separately configured `MINUTE_BOOK_SETTINGS_KEY`. No financial record depends on Heroku's ephemeral disk. See the Heroku recovery instructions in [DEPLOYMENT.md](DEPLOYMENT.md).

Without `DATABASE_URL`, the default private directory is `data/`; `MINUTE_BOOK_DATA_DIR` selects a different directory. It contains:

- `minute-book.sqlite`: isolated demo ledger, receipts and cash sessions.
- `store.sqlite`: actual operating book, saved Woo intents, read models, refunds, receipts and cash sessions.
- `accounts.sqlite`: accounts, hashed sessions, business settings and audit events.
- `woocommerce.json`: private backend connection settings. Never place it in `public/` or frontend environment variables.

Use **Workspace → Create backup** for an AES-256-GCM encrypted `.otmb` file. A separate 15–128 character passphrase is required and cannot be recovered. Browser backups support 128 MB of database snapshots. For larger books, stop the application and take a private copy/snapshot of the complete data volume, including credentials; encrypt and retain that copy through the host's backup system.

Restore into a new directory, using a protected passphrase file with mode 0600:

```sh
npm run restore -- /path/backup.otmb /new/private/data /private/passphrase-file
```

The command verifies decryption and SQLite integrity, restores only known file names, and revokes restored sessions. Stop the app before selecting the restored directory, then sign in again. Never delete records to reverse payments or roll back inventory. Owner account recovery is an operator-only command described in [DEPLOYMENT.md](DEPLOYMENT.md).

Schema additions run automatically when the app opens existing databases. Financial postings are protected against SQL UPDATE/DELETE; original dates and previously recorded money are retained. Back up before upgrading. Run one application instance per data volume; do not share SQLite over network storage or run multiple replicas.

## APIs and checks

All APIs require a session except health, session discovery, setup and sign-in. Add `workspace=demo|store` explicitly when integrating. Writes retain stable idempotency keys; changed payloads must use new keys. Never retry an ambiguous sale under a new key.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/state` | Recent preview, products and connection state |
| GET | `/api/history`, `/api/report`, `/api/export` | Full filtered history, aggregates, CSV |
| GET | `/api/transactions/:id` | Detail from the entire history |
| POST | `/api/expenses`, `/api/expenses/:id/reverse` | Expense and append-only correction |
| GET/POST | `/api/expenses/:id/receipts` | Private receipt metadata/upload |
| GET | `/api/receipts/:id` | Authorized attachment download |
| GET | `/api/cash` | Active session and closing history |
| POST | `/api/cash/open`, `/api/cash/move`, `/api/cash/close` | Drawer actions; move/close require captured `sessionId` |
| POST | `/api/quote`, `/api/sales` | Authoritative quote and stable sale intent |
| POST | `/api/payments/:id/refresh`, `/api/sales/:id/complete` | Recover/refresh and explicit handoff |
| POST | `/api/backup` | Owner-only encrypted download |

History supports `from`, `to`, `search`, `type`, `method`, `status`, `page` and `pageSize` (maximum 200). Reports support date ranges. Type `expenses` groups expenses and corrections. CSV has a 32 MiB response bound; use narrower date ranges for larger exports.

```sh
npm test
npm run build
npm run test:bridge      # PHP required
npm run package:bridge   # Python 3 required; deterministic ZIP
```

See [WOO_SETUP.md](WOO_SETUP.md) for the bridge and exact credentials. Deployment and merchant/device acceptance are still required. Current evidence is in [artifacts/VERIFICATION.md](artifacts/VERIFICATION.md); cross-product delivery state is `../SDLC_STATE.txt`.

### Unified OpenTin OS interface

Books, Accounting and hosted Inventory share the brand, workspace navigation and session-loading UI in `src/os/`. Inventory's Vite alias resolves that source in the development sibling layout. The combined build supplies `OPENTIN_OS_UI_ROOT` automatically for the isolated Heroku layout; use `npm run build` for the complete OS build. Native standalone Inventory keeps its original access flow. Session checks and connection failures never render the sign-in form before the server confirms the user is signed out.
