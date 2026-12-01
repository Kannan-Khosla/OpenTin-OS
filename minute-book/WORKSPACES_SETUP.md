# OpenTin OS workspaces

Minute Book, Inventory, Accounting, Analytics and CRM share one OpenTin staff account, one public Node entry point and one Heroku app. Analytics is at `/analytics/`; CRM is at `/crm/`. The existing Books/Inventory routes remain available. No WordPress login is required.

`npm start` supervises Inventory and the private Analytics/CRM Python service on loopback ports. `npm run build` builds Books/Inventory and synchronizes the shared shell CSS. `npm run db:migrate` runs the existing migrations and adds isolated `opentin_analytics` and `opentin_crm` schemas. These use the same PostgreSQL attachment by default. Local development can use separate SQLite files in `MINUTE_BOOK_DATA_DIR`.

## Shared presentation

The supplied Pathworks Dashboard dark theme is now the design authority for every workspace and staff sign-in. `src/os/PathworksTheme.css` owns the shared palette, Inter font, surfaces, focus states and responsive refinements. The build synchronizes it to Analytics and CRM; both React apps import it last. Original component colors use semantic tokens. Customer email/document previews and printed reports retain paper colors.

## Access and data

Owners manage all workspace drafts and CRM settings. Staff can read Analytics and edit CRM. Bookkeepers can read both. Cashier/warehouse roles cannot access either new workspace. Accounts, passwords, sign-in and sign-out are managed by OpenTin OS; the standalone CRM setup/login/user-management routes are unavailable.

Analytics stores designs, campaign/automation drafts, sender settings and its redacted action log in SQL. CRM stores contacts, consent evidence, tags, notes/events, deals, templates, segments, inactive automation drafts and audit records in its own schema. Request failures roll back CRM database changes. No sample contacts or original local exports are seeded by migrations.

The two imported apps retain their existing domain boundaries. Analytics email drafts and CRM templates are separate tools; this migration does not automatically turn Analytics drafts into CRM automations or import WooCommerce customers. Analytics' sales feed was not implemented in the supplied app: it stays unavailable, with no fabricated revenue. Its Google and email reporting readers are available after connection setup.

## Connections and disabled operations

Keep `MINUTE_BOOK_INTEGRATIONS`, `OPENTIN_OS_INTEGRATIONS`, `MINUTE_BOOK_ERPNEXT_POSTING` and `OPENTIN_ANALYTICS_CONNECTIONS` disabled during local acceptance. Analytics/CRM do not receive payment or stock credentials. CRM has no live email/SMS provider configured and cannot send messages, process external webhooks, enroll contacts or execute/enable automations. Its drafts and contact/pipeline editing remain usable. Analytics' external publishing/sending is blocked at the server even if a browser request is crafted manually.

Analytics read-only reporting uses dedicated **server environment** values, never browser settings or bundled keys:

- `OPENTIN_ANALYTICS_CONNECTIONS=enabled` explicitly enables the configured readers.
- `OPENTIN_ANALYTICS_GA4_PROPERTY_ID`: numeric GA4 property ID.
- `OPENTIN_ANALYTICS_GSC_SITE`: exact Search Console property (`sc-domain:...` or URL-prefix property).
- `OPENTIN_ANALYTICS_GOOGLE_CREDENTIALS_JSON`: service-account JSON, kept in server environment; alternatively use a private `OPENTIN_ANALYTICS_GOOGLE_KEY_FILE`. Grant that account read access to the two properties.
- `OPENTIN_ANALYTICS_RESEND_API_KEY`: backend reporting key, only when email reporting is wanted. Publishing/sending remains disabled.

`DATABASE_URL` and a persistent `MINUTE_BOOK_SETTINGS_KEY` are reused. Optional `OPENTIN_ANALYTICS_DATABASE_URL` and `OPENTIN_CRM_DATABASE_URL` select separate PostgreSQL databases; normally leave them unset. Set `MINUTE_BOOK_PUBLIC_ORIGIN` to the exact public HTTPS origin for hosted use. Hosted databases require verified TLS; optional `OPENTIN_ANALYTICS_DATABASE_CA_FILE` / `OPENTIN_CRM_DATABASE_CA_FILE` override the system CA bundle. Do not weaken TLS to use a non-TLS development database in production.

## Release boundary

`python3 scripts/stage-heroku-release.py` assembles a source-only release in a new temporary directory. It includes the new runtime code, assets and migrations, and excludes Analytics local data/imports/exports and CRM snapshot fixtures/demo databases/accounts. `.slugignore` excludes the local tests/fixtures from the Heroku slug. Keep all local acceptance data and credentials outside the staged release.

This integration was developed and tested locally. No deployment, live provider connection, real transaction, email or SMS send is implied by a successful local check. Heroku rollout and real source verification remain separate acceptance steps.
