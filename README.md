# OpenTin OS

OpenTin's combined business workspace: **Minute Book & Ledger, Inventory, Accounting/GST, Analytics and CRM**, with one staff sign-in and the Pathworks dark design system.

This is a source-only development handoff. It includes the current application, migrations, tests and setup documentation. Local databases, credentials, client receipts/documents, real exports, recordings and previous Git history are excluded. Live connections and real transactions remain disabled. No Heroku deployment is performed by cloning or running this repository.

## Project map

| Path | Purpose |
| --- | --- |
| `minute-book/server` | Node gateway, shared accounts, ledger, payments, accounting and GST services |
| `minute-book/src` | React Minute Book, Checkout, Accounting/GST and shared shell |
| `minute-book/src/os/PathworksTheme.css` | Canonical dark theme, synchronized by the build |
| `Opentin Inventory/backend` | FastAPI inventory/operations API, workers and Alembic migrations |
| `Opentin Inventory/frontend` | React Inventory interface and frontend/browser tests |
| `minute-book/analytics` | Integrated Analytics Dashboard and reporting/email draft tools |
| `minute-book/crm` | Integrated contact, pipeline, template, segment and automation draft tools |
| `minute-book/wordpress` | Store-side bridge source; external writes remain gated |
| `minute-book/development` | Isolated checkout fixtures and developer diagnostics |

The original development layout is preserved so relative imports and test fixtures keep working. `minute-book/scripts/stage-heroku-release.py` produces the separate flat, source-only **single Heroku app** package; see deployment notes below.

## Local setup

Use **Node 24**, **Python 3.12** and npm. PHP is needed for the bridge tests; OCR/extraction tests may also need their system tools. Start in the repository root in a fresh shell. Do not reuse a shell configured with a live database or provider credentials.

```bash
python3.12 -m venv .venv
.venv/bin/python -m pip install \
  -r "Opentin Inventory/backend/requirements.txt" \
  -r minute-book/server/gst-intake-requirements.txt \
  -r minute-book/analytics/requirements.txt
npm --prefix minute-book ci
npm --prefix "Opentin Inventory/frontend" ci
```

Configure a new local workspace. The generated settings key must be retained for subsequent starts of that workspace; do not regenerate it over an existing database.

```bash
unset DATABASE_URL DYNO MINUTE_BOOK_PUBLIC_ORIGIN
export OPENTIN_PYTHON="$PWD/.venv/bin/python"
export OPENTIN_GST_PYTHON="$OPENTIN_PYTHON"
export MINUTE_BOOK_DATA_DIR="$PWD/.local-data"
export PORT=4383
export MINUTE_BOOK_SETTINGS_KEY="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64"))')"
export MINUTE_BOOK_SETUP_TOKEN="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64url"))')"
export MINUTE_BOOK_INTEGRATIONS=disabled
export OPENTIN_OS_INTEGRATIONS=disabled
export MINUTE_BOOK_ACCOUNTING_CONNECTIONS=disabled
export MINUTE_BOOK_ACCOUNTING_PROVIDER=erpnext
export MINUTE_BOOK_ERPNEXT_POSTING=disabled
export OPENTIN_ANALYTICS_CONNECTIONS=disabled
mkdir -p "$MINUTE_BOOK_DATA_DIR"
```

Apply Inventory's migrations to the isolated local SQLite database using the same configuration as the combined supervisor:

```bash
node --input-type=module -e '
import {spawnSync} from "node:child_process";
import {backend,inventoryEnvironment} from "./minute-book/scripts/os-environment.mjs";
const result=spawnSync(process.env.OPENTIN_PYTHON,["-m","alembic","upgrade","head"],{
  cwd:backend,env:inventoryEnvironment(),stdio:"inherit"
});
if(result.error)throw result.error;
process.exit(result.status ?? 1);
'
npm --prefix minute-book run build
npm --prefix minute-book start
```

Open **http://127.0.0.1:4383/** and create your own local owner account. The first-owner setup token is the `MINUTE_BOOK_SETUP_TOKEN` generated in your shell. There are no shared passwords in this repository. Analytics and CRM initialize their separate local SQL stores during startup. All modules use that one owner/staff account.

For UI development, the existing Vite/API scripts are also available in `minute-book/package.json`; use the combined production build above when checking navigation across every workspace.

## Tests

After dependency installation and the combined build, run these from the repository root with `OPENTIN_PYTHON` and `OPENTIN_GST_PYTHON` configured as above. The Books HTTP tests also check the generated static entry page:

```bash
npm --prefix minute-book test
npm --prefix "Opentin Inventory/frontend" test -- --run
(cd "Opentin Inventory/backend" && "$OPENTIN_PYTHON" -m pytest -q --ignore=tests/test_postgres_import_ownership.py --ignore=tests/test_postgres_item_import_lifecycle.py)
(cd minute-book/analytics && "$OPENTIN_PYTHON" -m pytest -q)
(cd minute-book/crm && "$OPENTIN_PYTHON" -m unittest discover -s tests -t .)
```

Tests use invented fixtures. CRM's starter snapshots contain configuration/templates only and are needed by its original tests; they are excluded from Heroku release staging. Optional PostgreSQL/native-provider tests require separately configured disposable local fixtures. Some original Analytics private-evidence cases intentionally skip because their private source exports are not distributed. Do not substitute client records or production credentials into tests.

The two ownership/lifecycle PostgreSQL suites intentionally require `OPENTIN_OWNERSHIP_POSTGRES_URL` to identify a disposable loopback cluster. Run them separately with that opt-in; they create and remove uniquely owned schemas. Standalone concurrency tests use `OPENTIN_TEST_POSTGRES_URL` pointing at a separately migrated local test database. The checkout PostgreSQL cases additionally require `B1_TEST_POSTGRES=1` and an owned `OPENTIN_CHECKOUT_TEST_DATABASE_URL` database whose name begins `opentin_wcpay_local_`. Read the guards in those test modules before configuring these values; never point them at a production database.

For the combined UI acceptance suite, start an isolated local instance, set `OPENTIN_E2E_OS_LOCAL=1`, `OPENTIN_E2E_OS_URL`, `OPENTIN_E2E_OS_USERNAME` and `OPENTIN_E2E_OS_PASSWORD` in your shell, then run:

```bash
cd "Opentin Inventory/frontend"
npx playwright test e2e/os-responsive.spec.js --browser=all
```

This suite accepts localhost only, blocks external browser requests, exercises five viewport sizes and uses synthetic local entries. Browser engines must already be installed for Playwright. It does not deploy or enable provider writes. OpenTin workflow forms use inline panels with normal page scrolling; browser-level discard warnings still protect unsaved work.

## Configuration and deployment

- [Combined workspace setup](minute-book/WORKSPACES_SETUP.md)
- [Current handoff and verification limits](CURRENT_STATE.md)
- [Inventory OS deployment contract](Opentin%20Inventory/backend/OS_DEPLOYMENT.md)
- [Production connectors](minute-book/PRODUCTION_CONNECTORS.md)
- [ERPNext setup](minute-book/ERPNEXT_SETUP.md)
- [GST setup](minute-book/GST_SETUP.md)
- [WooCommerce setup](minute-book/WOO_SETUP.md)
- [AI chat questions in Analytics](minute-book/AI_CHAT.md)
- [Read-only Analytics sales connector](minute-book/ANALYTICS_SALES_SETUP.md)

`npm --prefix minute-book run build` compiles both React apps and synchronizes the shared theme. The single-app release supervisor runs Books, the private Inventory API/worker and private Analytics/CRM service. PostgreSQL uses isolated schemas for the separate domains.

To prepare the deployment source without deploying:

```bash
python3 minute-book/scripts/stage-heroku-release.py
```

That command prints a new temporary flat release directory containing the root `Procfile`, Node/Python dependencies, source and migrations. Review that package before using it for the existing **opentin-os** Heroku app. This development repository intentionally preserves the two original source directories; do not treat its root as the flat Heroku buildpack package. Do not deploy or enable live financial/provider writes as part of development setup.
