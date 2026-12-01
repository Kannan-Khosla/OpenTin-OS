# OpenTin OS: standalone Inventory and Minute Book

The0.5.0 Accounting candidate adds a native `/#accounting` workspace and optional QuickBooks Online connection. Financial posting is blocked in the application and connector, regardless of browser requests or stale environment flags. Connection details, capabilities, four additive auth-schema tables, restore behavior and pending client/accountant acceptance are documented in [ACCOUNTING_SETUP.md](ACCOUNTING_SETUP.md). This candidate's build evidence is separate from the last verified live release.

Version0.4.0 runs the standalone React/FastAPI Inventory beside Minute Book on **opentin-os only**, at https://os.opentin.ca/. Inventory is not served by WordPress. Existing OpenTin accounts sign in once at `/`; `/inventory/` opens Inventory and `/inventory/api/*` reaches its private backend. Owner and staff accounts have Inventory access. Specialized ledger roles are denied until Inventory permissions can enforce those roles without granting unrestricted access.

The Node gateway validates the existing database-backed session on every Inventory request, requires exact same-origin intent headers for browser writes, and sends a15-second method/path-bound HMAC assertion to a loopback-only FastAPI process. Inventory maps the immutable OS account ID to a separate audit actor; passwords and browser session cookies are never forwarded. A narrowly exact Woo order webhook instead retains its backend signature verification. Shared-mode session cookies use HttpOnly, Secure and SameSite=Lax to support top-level provider callbacks; Origin and request-header checks remain mandatory for writes.

For the GST intake release on the existing Cedar `heroku-24` app, buildpacks must be ordered `heroku-community/apt`, `heroku/python`, then `heroku/nodejs`. Root `Aptfile` installs `tesseract-ocr`, `tesseract-ocr-eng`, `poppler-utils` and `libvips-tools` for local OCR, PDF rasterization/text extraction and bounded large-image preprocessing. Root `.python-version` selects Python3.12; root `requirements.txt` includes both `inventory/backend/requirements.txt` and `server/gst-intake-requirements.txt`; Node remains24.x. The GST include pins pypdf6.21.3, openpyxl3.1.5 and Pillow13.0.0; Inventory retains reportlab4.4.9. `npm run build` builds both frontends with Inventory base `/inventory/`. The release command initializes existing Books schemas and upgrades only new schema `opentin_inventory` (57tables at revision20261023_0041). The web supervisor starts Node plus private Python API and job-worker children, stops all on a child failure, and handles bounded graceful shutdown. The existing Basic web dyno has0.5GB memory; this package does not change paid resources.

Persistent records share this app's existing Postgres add-on but use independent schemas. Inventory pool is capped at4connections per process with no overflow; Books uses at most6 across its pools. API plus worker therefore fit within20connections. All hosted Postgres connections require verified TLS. Existing accounts, money, receipts and stock in other deployments are preserved. This release initializes an empty Inventory workspace; it does not import another app's database, local production data or WordPress stock.

`MINUTE_BOOK_PUBLIC_ORIGIN=https://os.opentin.ca` and the existing persistent `MINUTE_BOOK_SETTINGS_KEY` are required. Inventory's configuration-encryption key is domain-separated from that persistent key; the gateway assertion secret is generated in memory per boot. Do not rotate the Books settings key without re-encrypting saved connections. `MINUTE_BOOK_INVENTORY_URL` should be https://os.opentin.ca/inventory/; the combined supervisor always chooses that canonical local workspace.

Live connections remain disabled: `MINUTE_BOOK_INTEGRATIONS=disabled`, `OPENTIN_OS_INTEGRATIONS=disabled`. The latter enforces a backend Woo read/write/webhook kill switch even if saved credentials or read-write settings exist. Real Woo keys, webhook setup, stock-authority cutover and merchant/device acceptance remain separate steps. No live stock writer is activated by deployment. Queued local reports and metrics still run through the supervised worker.

Back up DATABASE_URL on **opentin-os** immediately before release. Heroku PGBackups cover all four schemas; the existing application `.otmb` backup covers Books only, so use PGBackups for OS recovery. Rollback to the preceding code release leaves the additive Inventory schema intact and preserves Books; never drop a schema or restore over a live database as a code rollback. Verify root health, shared login, both switches, unauthorizedAPI denial, CSRF denial, worker report completion and memory before customer handoff. Connected-commerce `/ready` may correctly remain not-ready while Woo configuration is deferred.

Local rehearsal: point DATABASE_URL at an isolated Postgres database, set MINUTE_BOOK_SETUP_TOKEN and MINUTE_BOOK_SETTINGS_KEY privately, and set OPENTIN_PYTHON to the Inventory virtualenv Python. `npm run db:migrate`, `npm run build`, then `npm start`. An optional OPENTIN_INVENTORY_ROOT selects the maintained Inventory source when running outside the staged release. Never copy `.env`, databases, customer files or either source repository's `.git` into the release; use the allowlisted staging script.

## GST native runtime and release checks

The [apt buildpack instructions](https://elements.heroku.com/buildpacks/heroku/heroku-buildpack-apt) require its buildpack before the language buildpacks. Its [runtime profile](https://github.com/heroku/heroku-buildpack-apt/blob/main/bin/compile) adds the installed binaries and shared libraries to `PATH` and `LD_LIBRARY_PATH`, but does not set `TESSDATA_PREFIX`. Configure `TESSDATA_PREFIX=/app/.apt/usr/share/tesseract-ocr/5/tessdata` on **opentin-os only** so the Heroku24 Tesseract5 binary finds the packaged English language data. `libvips-tools` in the root Aptfile additionally supplies `vips` and `vipsthumbnail` for bounded local large-image preprocessing. Do not change the global Heroku login or another app's configuration. Buildpack ordering and this config must be in place before deploying the staged source.

Images above the eight-megapixel OCR budget use explicitly selected PNG/JPEG loaders in sequential strict-failure mode, a private bounded uncompressed128px-tiled TIFF disk intermediate, then a nonrotating stripped PNG thumbnail. The worker uses one libvips thread, no operation cache, a four-MiB cache limit and one-MiB disk threshold, with owner-only scratch files. PNG/JPEG source acceptance remains 25 megapixels; source bytes, digests and aliases do not change. Above-budget progressive/interlaced/animated sources receive explicit partial-extraction warnings before pixel decoding. Baseline JPEGs with data after a valid end marker pass only through strict sanitization and receive a review warning; truncated/corrupt JPEGs fail visibly. Missing/failing native preprocessing never falls back to full-resolution Pillow allocation. `VIPS_BLOCK_UNTRUSTED=1` remains enabled for both decoding and thumbnailing. The generated TIFF loader is compatible with that guard; native `.v` input is deliberately blocked and is a real-runtime negative control. The intermediate byte cap includes edge-tile padding: `ceil(width/128)*128 * ceil(height/128)*128 *8 +1MiB`. The original-retention and manual review requirements remain in [GST_SETUP.md](GST_SETUP.md).

Before publication, run `node --test tests/heroku-runtime.test.mjs` with Node24 and an available Python3 interpreter (`OPENTIN_GST_PYTHON` can select it). The packaging acceptance test runs the actual staging script, verifies `Aptfile`, both Python requirement includes and pinned libraries, and checks the public CRA template against its bundled manifest. It removes its own temporary stage directory. The database runtime test additionally requires an isolated `MINUTE_BOOK_TEST_DATABASE_URL`.

For the final staged source, verify `server/forms/cra-gst-working-copy.pdf` and `server/forms/cra-gst-working-copy.json` remain together and match the manifest's size and SHA256. These are public CRA source assets. Do not substitute a generated client return or upload audit evidence in their place. Review the release tree before any Git initialization, push or upload: it must contain only the allowlisted application sources and public assets. Exclude all databases, non-example environment files, customer documents, backups, extracted text, private audit reports and temporary renders. The script omits the root data directory and rejects source symlinks; it is not a content classifier for files placed inside an allowed source folder.

After deployment, use app-scoped commands to check the actual slug runtime:

```sh
heroku buildpacks --app opentin-os
heroku config:get TESSDATA_PREFIX --app opentin-os
heroku run 'tesseract --version' --app opentin-os
heroku run 'tesseract --list-langs' --app opentin-os
heroku run 'pdftoppm -v' --app opentin-os
heroku run 'pdftotext -v' --app opentin-os
heroku run 'vips --version' --app opentin-os
heroku run 'vipsthumbnail --version' --app opentin-os
heroku run 'python -c "import pypdf, openpyxl, PIL, reportlab"' --app opentin-os
```

Confirm the ordered three buildpacks, the exact tessdata prefix, an `eng` entry in the language list, and successful native/Python commands. Then exercise synthetic scanned PDF and image intake plus the CRA working-copy download through authenticated routes. Measure the combined gateway, Inventory API, worker, rasterizer and OCR memory on the existing0.5GB Basic dyno under the supported intake limits; local packaging success does not approve the live memory budget. Verify health, authorization denials, both integration kill switches and schema-compatible code rollback before release acceptance. Keep client audit acceptance and its evidence in the separately approved private location.

For capacity acceptance, include maximum-size RGB/RGBA PNG and RGB/CMYK JPEG inputs plus a scanned PDF, the supported retained-result reservation, and hosted database workers. Sample anonymous memory plus swap at high frequency with a 480-MiB acceptance ceiling and compare matching Heroku runtime metrics and memory-warning logs. A sum of per-process RSS double-counts shared libraries and is not a platform quota measurement; record it separately. When cgroup counters are hidden, document that limit and retain the platform comparison. Functional synthetic CLI tests alone do not approve capacity. No paid-resource change is included in this package.

After verifying a local release copy, delete only the temporary directory created for that run. Clean up temporary OCR/raster files from the same run and confirm none entered the release tree or build logs. Preserve customer originals, operational databases and unrelated audit directories. Record source checksums and sanitized test results separately from private audit material; no cloud upload follows from running the staging test.

---

# Deployment and final configuration

Version 0.3.0 supports Heroku Postgres for all durable application state and retains SQLite for local use or a persistent-volume Docker host. The client deployment target is **opentin-os**, owned by the client. WooCommerce remains disconnected until the store configuration and acceptance checks are completed. Heroku deployment results are recorded separately in `artifacts/HEROKU_RELEASE.md`.

## Heroku: client-owned opentin-os

Use collaborator access to this app. Do not switch the global Heroku login, transfer ownership, or configure any other app. Every Heroku command must include `--app opentin-os`. The source workspace belongs to an unrelated Desktop Git repository, so publish only the isolated release created by `python3 scripts/stage-heroku-release.py`; do not push the parent repository.

The owner provisions **Heroku Postgres Essential-0** in this app's Resources tab. Heroku attaches its `DATABASE_URL` automatically. One **Basic web dyno** runs the app and its read-only reconciliation loop. Current listed monthly costs are US$5 for Essential-0 and US$7 for Basic, before taxes and optional services; monitor the 1 GB database limit, particularly receipt storage. No Redis, separate worker or external object store is required at this scale.

Required application config:

| Name | Value / handling |
| --- | --- |
| `DATABASE_URL` | Set by this app's Postgres add-on; never copy another app's database |
| `MINUTE_BOOK_PUBLIC_ORIGIN` | `https://os.opentin.ca` |
| `MINUTE_BOOK_SETUP_TOKEN` | Cryptographically generated private first-owner bootstrap token, at least 32 bytes |
| `MINUTE_BOOK_SETTINGS_KEY` | Cryptographically random 32 bytes encoded as base64; keep with operator recovery records |
| `MINUTE_BOOK_NAMESPACE` | `minute_book`; change only when selecting an explicitly restored new namespace |
| `NODE_ENV` | `production` |
| `TESSDATA_PREFIX` | `/app/.apt/usr/share/tesseract-ocr/5/tessdata` on opentin-os for packaged English OCR |

`PORT` is assigned by Heroku. The process listens on `0.0.0.0`, redirects HTTP to the exact HTTPS origin, and refuses a Heroku startup without a database and secure public origin. Node is pinned to the supported `24.x` release line. The Procfile release command initializes/migrates the database before the web process starts. Only the demo schema is seeded; the store book starts empty. Existing local files are not imported automatically.

All users, sessions, business settings, audit events, ledger entries, cash sessions, receipts, idempotency records, catalogue state and Woo recovery intents live in Postgres. Woo secrets are encrypted with AES-256-GCM before storage. Never rotate `MINUTE_BOOK_SETTINGS_KEY` without reconnecting/re-encrypting the stored connection. Postgres TLS verifies the server certificate using Heroku's CA bundle. Three small pools use up to six connections per web process; one web dyno is the supported initial deployment.

After source and checks are ready, configure and push the isolated release with the app's explicit remote `https://git.heroku.com/opentin-os.git`, targeting `HEAD:master`. The application bootstrap token is read privately from this app's Config Vars and entered in the first-owner form. Never include it in build logs or commit it. After owner setup, remove that config var from this app; the database bootstrap proof is already deleted. Create staff accounts and the real opening cash count only when the owner is ready.

Configure a daily Heroku PGBackup for this app, for example `heroku pg:backups:schedule DATABASE_URL --at '02:00 America/Edmonton' --app opentin-os`. Retain an off-platform encrypted application backup as well. A Postgres backup includes encrypted Woo credentials but does not include the Heroku settings key, which must be retained separately. Browser backups include recovery key material only inside the passphrase-encrypted archive. Verify a restore before relying on either backup route.

For deployment recovery, inspect this app's release output and logs. Roll back code only to a schema-compatible release; a Heroku code rollback does not roll back Postgres. Do not reset/drop the database to fix a boot error. The daily backup and namespace restore path must preserve records and external Woo effects.

### Restore a Heroku application backup

Use an operator machine with Node 24, the scoped app's `DATABASE_URL`, its destination `MINUTE_BOOK_SETTINGS_KEY`, and a trusted database CA configured through `MINUTE_BOOK_DATABASE_CA_FILE` when required. Read those values privately; never paste them into shell history, logs or chat. Keep the `.otmb` archive and a mode-0600 passphrase file private.

```sh
npm run restore -- /private/book.otmb --postgres recovered_20261013 /private/passphrase-file
```

The v2 restore reserves three new schemas before trusted schema initialization, refuses existing destinations, validates table/column definitions, restores records and receipt bytes, and re-encrypts Woo credentials with the destination key. Existing schemas are left intact. Restored sessions, login attempts, bootstrap proof, quote cache and in-flight leases are excluded; users sign in again and connection/catalogue checks must be refreshed. A restore never replays a payment or completes an order.

Stop new writes and the app before selecting the restored namespace with `MINUTE_BOOK_NAMESPACE=recovered_20261013` on **opentin-os only**. Start one web dyno, verify the owner can sign in and compare totals/receipt counts. Reconcile every Woo operation after the backup before resuming sales. Keep the old namespace and archive until recovery is accepted; do not delete the original data as part of switching.

For a lost owner password, run `heroku run 'node scripts/account-recovery.mjs existing-username' --app opentin-os` and enter the new password through the hidden prompt. It promotes an existing account to owner and invalidates sessions; it never creates an unknown account. Do not pass a password as an argument.

## Persistent-volume Docker alternative

The remainder of this guide describes the SQLite deployment on durable disk. Do not use SQLite files on a Heroku dyno.

## What remains for the owner/operator

| Configuration | Where | Needed now to keep building? |
| --- | --- | --- |
| Server with at least 2 GB memory, durable local disk, HTTPS hostname | Hosting/DNS and `deploy/.env` | No; deployment package is built |
| Domain, matching HTTPS origin, certificate contact email | `MINUTE_BOOK_DOMAIN`, `MINUTE_BOOK_PUBLIC_ORIGIN`, `ACME_EMAIL` | At deployment |
| First owner name, username, password; staff accounts | First-run form, then Workspace | At initial use |
| Business name/timezone and physical opening cash count | Workspace / Cash book | At initial use |
| Store URL, Read/Write `ck_` and `cs_` key pair | Connections | Last, after bridge installation |
| Existing WooPayments test/live mode and inventory initialization | WordPress/WooCommerce | Before store acceptance |
| Backup destination, passphrase and retention responsibility | Owner/hosting operations | Before real records |
| Phone model/account country and supported collection flow | Woo mobile account/device | Before payment acceptance |

There is no separate WooPayments Stripe secret to enter here. Native phone NFC is handled by the supported Woo mobile app; the browser app opens the store's hosted payment page for the same order.

## Prepare a server

The files in `deploy/` define a nonroot Node 24 app, durable data volume and Caddy HTTPS proxy. Only Caddy exposes network ports. The app filesystem is read-only, capabilities are dropped, and the build context excludes private books, environment files and backups. Use Docker/Compose on a host with local durable disk.

1. Copy `deploy/.env.example` to `deploy/.env` on that server. Set the domain, exact HTTPS origin without a trailing slash, and certificate email. Keep domain and origin identical. Do not put Woo keys into this file.
2. Arrange DNS to point that hostname to the selected host; ports 80/443 must reach Caddy for certificates. Check existing services before claiming those ports.
3. Build and start on the chosen server when deployment is authorized:

```sh
docker compose --env-file deploy/.env -f deploy/compose.yaml build
docker compose --env-file deploy/.env -f deploy/compose.yaml up -d
```

4. Read the one-time bootstrap token through the private container console from `/data/accounts.sqlite.setup-token`; do not paste it into logs or chat. Open the HTTPS app and enter it while creating the first owner. The generated file is removed after setup. Alternatively supply an operator-generated 32-byte-or-longer `MINUTE_BOOK_SETUP_TOKEN` before startup.
5. Create staff accounts and set the business timezone. In the browser, use **Add to Home Screen / Install** for phone access.
6. Install bridge 0.1.1 and complete [WOO_SETUP.md](WOO_SETUP.md). Use an isolated staging Woo environment for final acceptance before production.

The app requires authentication regardless of workspace. Remote listening without an exact HTTPS origin is refused. The `authEnabled:false` constructor option is only an injected test fixture; it has no environment flag and is refused with a hosted origin.

## Operations

- `GET /api/health` is a minimal liveness check. Workspace shows connection status and the last background store refresh.
- In hosted mode the server refreshes the store every 30 seconds, even when no browser is open. The loop only reads remote catalogue/orders; it does not complete a handoff or initiate a charge. Each cycle checks up to 20 unresolved orders plus 10 historical terminal orders using a persistent cursor. Large books take multiple cycles to revisit all old orders; opening an order allows immediate refresh.
- Products older than 60 seconds are considered stale; refresh before a new sale. Disconnected or ambiguous sales remain visible and retry with their existing intent.
- Download an encrypted backup after a working day and before every upgrade. The owner must select an off-server destination and retention policy. No third-party backup service or email alert was configured without an account/destination.
- Review cash discrepancies, pending payments and connection warnings daily. The activity trail shows the latest 100 events; events remain in the database/backup.
- Browser receipts are attachment downloads, never publicly hosted. Service worker storage contains no business data or credentials. No offline write queue exists; reconnect before recording money.
- Use host full-disk encryption and restricted operator access. The app's encrypted archive protects exported backups; running databases and the private Woo settings file are not encrypted by the app.

## Recovery and upgrades

Stop the application before switching data directories or copying a complete data volume. Keep the old directory intact. Restore an encrypted archive to a new directory using `npm run restore -- archive.otmb /new/data /private/passphrase-file`; the passphrase file must be mode 0600. Restore verifies SQLite integrity and clears sessions. Select the restored directory with `MINUTE_BOOK_DATA_DIR` or import it into a separate Docker data volume, then restart. Reconcile Woo orders created after the backup before enabling sales; restoring a local file does not undo external charges, refunds or stock movements.

If the owner loses access, an operator with server filesystem access can run:

```sh
node scripts/account-recovery.mjs /data/accounts.sqlite existing-username
```

Enter a new password through the hidden terminal prompt. This restores an existing account as an owner and revokes every session. It does not create an unknown user. Never pass a password as a command-line argument or put it in shell history.

Before upgrading, back up and stop the app, rebuild the image, then recreate the app container while retaining its data volume. Schema changes through 0.3.0 preserve local SQLite data; historical financial dates/postings are preserved. The new bridge includes refund evidence required by the client, so update the WordPress bridge before connecting the new app. Keep Woo/inventory as the one source of stock truth.

Rollback means stop new companion writes, preserve its data, and reconcile pending intents. Never restore an old database over a working volume or delete an order to reverse a payment. Existing root inventory issues, including DB-013 for arbitrary edited legacy orders, remain outside this companion patch.

## Launch evidence still required

After keys and hosting are supplied: verify actual WordPress role/auth, tax and gateway routing; last-unit concurrency; interrupted create recovery; paid handoff; cancellation; partial/full refund bookkeeping and actual funds/physical returns; supported phone collection; HTTPS/device sign-in; and a staged restore on the intended host. These require the real configured environment and were deliberately deferred. Local fixture checks do not certify live merchant settlement or production inventory correctness.
