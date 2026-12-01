# Pathworks CRM starter (prototype)

A replicable starting base for small-business CRMs: contacts, consent, email + SMS automations with if/else
branches (email sent through [Resend](https://resend.com), SMS through Twilio), abandoned carts, a pipeline board and
data automations, run by staff through an admin app with logins and a drag-and-drop automation builder. It's built for the "Custom CRM" task (brief: research and test
our own product now, implement later).

**Status: version 2, tested locally (153 tests), hosting-ready, not hosted.** Nothing has been sent for real. See
"Not built yet" before using it for a real client. It's plain Python 3.12 using only the standard library, so there's
nothing to install.

## Quick start (PowerShell, from this folder)
```
.\.venv\Scripts\python.exe -m unittest discover -s tests -t .       # 153 tests
.\.venv\Scripts\python.exe demo.py                                  # 4 scenarios, fast-forwarded (run it before run_server)
.\.venv\Scripts\python.exe scripts\make_demo_workspace.py          # a filled demo shop with 3 demo logins
.\.venv\Scripts\python.exe run_server.py --db out\demo-workspace.db # admin app at http://127.0.0.1:8765
.\.venv\Scripts\python.exe live_resend_test.py                      # real Resend check (needs RESEND_API_KEY)
```
Demo logins for `out\demo-workspace.db` are in `scripts\make_demo_workspace.py` (local demo data only). A new
database has no users: the server prints a one-time `/setup?token=...` link to create the owner, or use
`run_server.py --db <file> --create-user you@example.com --role owner`. Hosting: `deploy\DEPLOY.md`.

## The admin app (v2)
- **Logins:** owner (everything), staff (contacts, pipeline, templates, segments, automations), viewer (read-only).
  scrypt password hashes, 7-day sessions (only a hash of the token is stored), 5 wrong passwords = 15-minute lockout,
  CSRF token + same-origin check on every change, strict Content-Security-Policy, audit log of every change.
- **Screens:** Overview · Contacts (search, filters, add, edit, tags, notes, fields, record consent with proof,
  unsubscribe, start an automation, send an email) · CSV import · Pipeline board (drag deals between stages) ·
  Automations (drag-and-drop builder) · Templates (email + SMS, live preview with a sample contact) · Segments (rule
  builder, live member list) · Messages (email + SMS log) · Settings (business details, pipelines) · Users.
- **Automation builder:** drag blocks (send email/SMS, wait, wait until, if/else, goal, tags, fields, score, deal stage,
  team alert) onto any `+`, including inside Yes/No branches; drag steps to move them; click a `+` for a keyboard-
  friendly menu. Saving runs the same validator as snapshots; contacts already in a flow keep the version they started.

## How it works
```
Sources                    CRM                                          Out
WooCommerce webhooks  ─┐   contacts (dedupe by email) + tags + fields   ┌─> Resend (email)
Website forms         ─┼─> events timeline ─> automations ─> steps ─────┼─> team alerts
Booking/scheduler     ─┤   consent + unsubscribe + suppression           └─> pipeline stages
Resend delivery events─┘   (bounces/complaints feed back in)
```
- **One install per client** (its own SQLite file), set up from a **snapshot**: one JSON file holding the client's
  settings, templates, segments and automations. This works like GoHighLevel's "snapshots". Copy
  `snapshots/<type>.json`, fill in every `[REPLACE]` value, and it's validated before it loads.
- Three starters are included: `ecommerce` (WooCommerce store), `services-booking` (inquiry, booking, delivery) and
  `lead-gen` (qualification wizard, then a fit call).
- **Triggers only enroll a contact. A runner (every 30 s) executes the steps**, so automations can't loop, and a
  crash never double-sends (each step has an idempotency key, which Resend also receives).

### Automation JSON
```json
{"key": "welcome_series", "trigger": {"event": "form.submitted", "where": {"field": "data.form", "equals": "newsletter"}},
 "reentry": "never",
 "steps": [{"action": "send_email", "template": "welcome_1"}, {"action": "wait", "days": 3},
           {"action": "exit_if", "condition": {"has_tag": "customer"}}, {"action": "send_email", "template": "welcome_2"}]}
```
- Triggers: `{"event": <type or list>, "where": <condition>}` or `{"segment": <key>}` (checked on every run, for
  time-based rules such as "no order in 90 days").
- Actions: `send_email`, `notify_team`, `add_tag`, `remove_tag`, `set_field`, `add_score`, `set_stage`, `wait`,
  `wait_until` (e.g. 24 h before a booking), `exit_if`.
- Conditions: `has_tag`, `field` + `equals / not_equals / in / contains / gt / gte / lt / lte / exists /
  older_than_days / within_days`, `all / any / not`, and `event_since_enrollment`.
- Re-entry: `"never"`, `"always"` or `{"after_days": N}`.
- Events the CRM creates: `order.paid`, `order.completed` and `order.refunded` (once per order, from WooCommerce),
  `form.submitted`, `tag.added`, `deal.stage_changed`, `contact.unsubscribed`, `email.*` (from Resend), plus any
  `x.y` event a source posts to `/webhooks/event`.

### Data automations built in
Dedupe by email; phone normalised to +1; blank values never overwrite real ones; first-touch and last-touch UTM
attribution; order rollups (`order_count`, `total_spent`, first and last order date) recomputed after refunds;
duplicate-webhook protection; lead scoring; pipeline stages; hard-bounce and complaint suppression; CSV import that
only keeps consent it has proof of.

### Consent (CASL-informed, not legal advice)
- `express`: an explicit opt-in (a form box that is exactly `true`, or a checkout opt-in).
- `implied`: from a purchase (730 days) or an inquiry (183 days), with the expiry stored.
- Consent is checked **at send time**. Unsubscribes and hard bounces always win, and a later purchase never
  re-subscribes someone.
- Transactional emails (booking confirmations, the next step after an inquiry) skip the consent check. They still
  carry the footer.
- Every email gets the sender name, mailing address, a contact method and an unsubscribe link, plus the
  `List-Unsubscribe` and one-click headers (RFC 8058). With a live provider it **refuses to send** while any
  `[REPLACE]` placeholder is left.
- The day values and the transactional classification need a legal/compliance check before go-live (Richard).

## Endpoints
| Route | What | Auth |
|---|---|---|
| `POST /webhooks/woocommerce` | order.* / customer.* webhooks | `X-WC-Webhook-Signature` (secret `CRM_WOO_SECRET`) |
| `POST /webhooks/form` | website forms | `X-CRM-Signature: sha256=<hex HMAC>` (`CRM_INBOUND_SECRET`) |
| `POST /webhooks/event` | booking plugins, other tools | same as forms |
| `POST /webhooks/resend` | Resend delivery events | Svix signature (`RESEND_WEBHOOK_SECRET`) |
| `GET/POST /u/<token>` | unsubscribe page + one-click | signed token |
| `POST /webhooks/twilio` | inbound SMS (STOP/START) | `X-Twilio-Signature` (`TWILIO_AUTH_TOKEN`) |
| `GET /api/stats` | numbers for scripts | staff session, or Basic auth with `CRM_ADMIN_PASSWORD` |
| everything else (`/`, `/contacts`, `/automations`...) | admin app | staff login (`/login`) |

Secrets come **only from environment variables**. Email is a dry run unless `run_server.py --live` is used with
`RESEND_API_KEY` set.

## Not built yet (needed before a real client)
Broadcast scheduling and A/B tests · a reporting/charts page beyond the overview counts · data-deletion/export
requests (PIPEDA) · a WooCommerce catch-up job (failed webhooks don't appear to be resent, and a webhook disables after
more than 5 failures in a row) · Postgres + a real job queue for big clients · automated backups · two-factor login ·
Resend inbound email and the Resend contacts/segments sync. **Built but untested against the real thing:** real Resend
and Twilio sends, the WooCommerce cart plugin (`integrations/`, needs a staging store), the Docker setup (no Docker on
the build machine). Times show in UTC on Windows (no time-zone database installed); a Linux host shows local time.

## Files
`crm/core.py` contacts, consent, events, email + SMS sending, deals · `crm/automations.py` engine (branches compile
to a flat program) · `crm/conditions.py` rule language · `crm/ingest.py` WooCommerce/forms/carts/Resend/Twilio/CSV ·
`crm/signing.py` webhook signatures + unsubscribe tokens · `crm/rendering.py` merge fields + footer ·
`crm/providers.py` Resend, Twilio + dry-run outboxes · `crm/web.py` HTTP routing · `crm/auth.py` logins, roles,
sessions · `crm/admin.py` admin screens · `crm/static/` CSS + the builder script · `crm/snapshot.py` validator/loader ·
`snapshots/` client starters · `integrations/` store cart plugin (untested) · `deploy/` + `Dockerfile` hosting ·
`scripts/make_demo_workspace.py` demo data · `tests/` · `demo.py` · `run_server.py` · `live_resend_test.py` ·
`reports/` research write-up.

## Gotchas (from the 2026-09-28 research, see `research/findings.md`)
- WooCommerce: use a plain letters-and-numbers webhook secret (WooCommerce entity-decodes it before signing). The
  test ping when you save a webhook is unsigned and must get HTTP 200 (handled).
- Resend rejects `@example.com` and `@test.com` recipients (422), so live tests use `delivered@resend.dev` /
  `bounced@resend.dev`. Default rate limit: 10 requests/s per team.
- Resend has native Automations now (event-triggered, max 30-day waits, no tag steps). This engine doesn't use
  them yet; see the report's "Ways to build" section.
