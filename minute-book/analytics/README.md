# OpenTin Workspace (Pathworks Task 4)

A private workspace for opentin.ca: live reporting (GA4, Search Console, Resend, the catalogue) and an
email workspace (campaigns, automations, email designs, audience, results) on top of Resend. It runs on this
computer only (127.0.0.1) and never writes to the live site.

## Run it
In PyCharm pick the run configuration **OpenTin Dashboard** and click Run, or double-click
`start-dashboard.bat`. It opens http://127.0.0.1:8050. Stop it with the Stop button or Ctrl+C.

Tests: `.\.venv\Scripts\python.exe -m pytest -q` (310). Rebuild docs: `.\.venv\Scripts\python.exe scripts\export_docs.py`.

## Presenting and Setup views
A switch in the top bar. **Presenting** (the default) shows only live data: no empty tiles, setup steps or
"not connected" notes, and store pages with no real sales yet are left out of the menu. Nothing is faked;
gaps are simply not shown. **Setup** shows every gap with what's wrong and how to fix it. The choice is
remembered in a cookie.

## v2 (2026-10-15): the redesign and the email workspace
- **No synthetic data on screen.** The demo switch and `?mode=demo` are gone (that URL now returns 400).
  `dashboard/fixtures.py` stays for the tests only.
- **New look:** ink icon rail, ink top bar with breadcrumb, search (Ctrl+K) and a Create menu, a page head
  with a one-sentence plain summary of the page's real numbers, KPI tiles whose missing figures keep the same
  shape and say why, daily column charts, ranked lists with share, light and dark themes, works at 375 px.
- **Email workspace** (`dashboard/workspace.py`, `email_kit/`, `automations.py`, `resend_api.py`, `email_store.py`):
  - *Email designs*: block editor (heading, text, button, products, image, divider, space, offer code),
    desktop/phone preview, OpenTin starters, products picked from the catalogue and linked to their real page.
  - *Checks* on every save: empty subject, broken links, out-of-stock products and the CASL footer. The sender,
    postal address and unsubscribe link (required by Canada's anti-spam law) are added to every email and
    can't be removed. (A wording checker and fixed nicotine/age lines were removed on Abdullah's call, 2026-10-15.)
  - *Campaigns*: subject and preview-text counters, design, Resend segment, date and time (Mountain Time,
    quiet hours 21:00-08:00 blocked), goal, inbox preview, test send, Save to Resend (unsent draft).
  - *Automations*: welcome, abandoned cart, post-purchase and win-back recipes (each creates its designs),
    a block builder (drag Send email, Wait, Wait for an event, If / else, Add to segment or Update contact from
    the palette onto any + in the flow, including inside a branch; if/else branches are drawn side by side),
    "Test a path" (a dry run that lights up the route and sends nothing), lint, Sync to Resend (switched off;
    it publishes the flow's templates first, which Resend requires and which sends nothing).
  - *Audience*: Resend contacts and segments as counts only; create a segment.
  - *Results*: Resend counts, campaigns in Resend, and **visits from email** in GA4 by utm_campaign
    (every opentin.ca link in an email is UTM-tagged), so results work with click tracking off.
  - *Activity*: an audit log of drafts, syncs, tests, approvals and refusals, with no email addresses.
- **Rules the code enforces:** drafts are free; test sends only go to Resend's test inboxes
  (delivered@ / bounced@ / complained@resend.dev) and are never counted as real sends; a real send or
  switching an automation on needs every check green, Abdullah's Approve tick and the typed word SEND, and the
  server re-checks all of it. Every form needs a per-session token and a same-origin request.
- **Before the first real send:** verify updates.opentin.ca (3 DNS records at SiteGround, see
  `docs/resend-dns-records.md`), add OpenTin's postal address under Email home > Sender and footer,
  and connect the store's sign-up (with consent) and its events (cart.abandoned, order.placed...) to Resend.

## What the brief asked for, and where it is
| Brief | Where |
|---|---|
| Metric glossary first | `dashboard/glossary.py` (51 metrics), shown on the Glossary page and exported to `docs/metric-glossary.md` |
| One typed aggregate-data contract for Overview, Revenue, Orders, Customers, Products, Funnel, Retention, Geography, Source Health | `dashboard/contract.py` (pydantic). JSON Schema in `docs/contract.schema.json`; live JSON at `/api/payload.json` |
| Clearly labelled synthetic fixtures | `dashboard/fixtures.py`. A banner on every page, a "Synthetic" chip on every number, generic "Brand A" and "Demo product" names |
| Missing data is unavailable with a reason, never a fake zero | Every metric is `Available` (value + source + date) or `Unavailable` (summary + reason + unblock). The contract refuses anything else, and refuses synthetic values in real mode |
| Website visitors by channel, funnel, SEO KPIs, retention emails | Traffic, Funnel, SEO and Email pages. Traffic and SEO were added to the brief's nine sections because the expected deliverable names them |
| Everything done so far, client-facing | SEO page: before/after product copy, indexing, homepage crawlability, schema coverage and the shipped-work timeline, all read from the opentin-seo evidence |
| Updated live | Every page load re-reads the source files. A new GA4 or Search Console export dropped into `data/imports/` shows on refresh. Live APIs are the next step (below) |
| OpenTin-branded, not Pongo | OpenTin's own site colours (ink `#07111f`, blue `#2f43f5`) and font stack. Nothing from the Pongo dashboard is used |

## v1.1 (2026-10-14): patterns from the Pongo suite, done better
Studied read-only (structure only, nothing copied; notes in `docs/reference/pongo-suite-patterns.md`):
- **Reporting bar** on every page: 7 / 28 / 90-day presets, the window and the comparison window, a status
  chip per source, Refresh. Live sources follow the window; file exports keep their own dates (the bar says so).
- **Change vs the previous period** under every comparable tile, colour-aware (lower search position or fewer
  bounces is good). No baseline means "Not comparable" or "No comparison reported", never a made-up %.
- **Overview:** highlighted first tile, **Highlights** (plain-English findings worked out from the data),
  **Next actions** (what to connect next, ranked by how many metrics it unlocks, with the owner), and
  **Setup progress** worked out from Connections, never ticked by hand.
- **Performance** page: each source as Metric / This period / Previous / Change.
- **Email** page shaped for Resend: sent, delivered, clicked, bounced, complaints, unsubscribes. Rates are held
  back under 50 delivered; open rates are left out (mail apps pre-open emails).
- **Connections** page (was Source health): numbered cards with status, last refresh, owner and next step,
  plus the ground rules. Missing-data boxes say *What's wrong / How to fix / Where it comes from*.
- **Quick search** (Ctrl+K) across pages and metric definitions. Read-only footer on every page.

## Where the numbers come from
**Live (once the key file exists):** GA4 Data API + Search Console API through a read-only service account,
refreshed every 10 minutes (`dashboard/live_google.py`; setup in `docs/CONNECTING-DATA.md`; check with
`scripts/check_google.py` or the PyCharm run configuration "Check Google connection"). If Google fails or
the key is missing, the dashboard falls back to the newest file export and says why on Source health.

Real mode also reads, read-only:
- `opentin-seo/evidence/catalogue/wc-product-export-*.csv`: product counts, brands, stock flag.
- `opentin-seo/out/snapshots/live_*.csv`: description length, meta length, schema and homepage word count.
- `opentin-seo/out/sitemap_urls.csv`: sitemap URL count.
- `data/imports/gsc/*.zip` and `data/imports/ga4/*.csv`: Search Console and GA4 exports (how-to in `data/imports/README.md`).
- `data/manual/observations.csv`: numbers read by hand from a tool's screen, each with a date and a note.
- `data/manual/milestones.csv`: shipped work for the timeline, each with its evidence.

Point it at another copy of the SEO repo with the `OPENTIN_SEO_DIR` environment variable.

As of 2026-09-28, 12 of 51 metrics have real data. The rest are unavailable because:
- GA4 has no API access and no export has been imported;
- the only Search Console export (2026-09-19) was filtered to one page;
- the store isn't taking real payments yet;
- no email platform has been chosen (Task 3).

The Source health page lists each gap and who unblocks it.

## Data rules
- Aggregates only. No customer names, emails, addresses or order rows ever enter the contract.
- Client exports stay on this machine (`.gitignore` excludes them). `docs/` holds only the synthetic sample.
- Hand-recorded numbers carry a "Hand-recorded" chip and a note saying where and when they were read.

## Next (v1.1+)
1. GA4 Data API and Search Console API through a service account (needs Richard's OK), replacing CSV imports.
2. A read-only WooCommerce REST key once payments are live: this fills Revenue, Orders, Customers and the end of the funnel.
3. The middle of the funnel: GTM4WP already sends view_item (verified 2026-09-28). Still needed: confirm add_to_cart
   and begin_checkout fire, and add age-gate events (Kannan).
4. The email platform's reporting API once Task 3 picks one.
5. Marketing data (per the brief, later).
6. Hosting: decide where it lives and put a login in front of it before anything leaves this machine.

## Layout
```
dashboard/contract.py   the typed contract (+ payload-level rules)
dashboard/glossary.py   metric definitions (tests keep it in sync with the contract)
dashboard/fixtures.py   synthetic demo payload (seeded, internally consistent)
dashboard/sources.py    read-only readers for each real source
dashboard/real.py       builds the real payload; every gap gets a reason
dashboard/app.py        Flask routes (GET only), views.py + charts.py render charts as HTML/SVG
tests/                  57 tests: contract rules on known-bad input, fixture arithmetic, parsers, pages
```
