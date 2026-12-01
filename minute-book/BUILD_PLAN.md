# OpenTin Minute Book — build draft

Current completion scope and implementation: [PRODUCT_COMPLETION.md](PRODUCT_COMPLETION.md), 11 October 2026. The initial draft below is retained as design history; receipt/access/reporting/refund/deployment deferrals have since been implemented locally. Live acceptance remains deferred.

Drafted 7 October 2026. Execution: Full Lifecycle, local implementation authorized; deployment and real payment/inventory writes are outside this run. Cross-product delivery state: `../SDLC_STATE.txt`.

## Product and outcome

An owner-operated companion to OpenTin's website and inventory system: record business expenses, accept and record in-person/off-website sales, reconcile cash, and see whether each sale has reached inventory. “Minute Book” is the working product name for an operations ledger; this scope does not create statutory corporate minutes or replace accounting software.

Known: the project uses WooCommerce/CAD and has a navy/cobalt inventory design system. Woo owns products and orders; one deployed inventory writer must remain authoritative. Root audit dated 3 October reports unresolved order/pick integrity and authenticated integration evidence. The owner selected the existing WooPayments account. Phone capability and live integration credentials are not yet confirmed. The integration quotes in-person tax using the Woo store base address. No customer research or operating metrics are claimed.

Success targets to validate in a pilot: record an expense in under 45 seconds; record a cash sale in under 60 seconds; a retried submission never creates a second ledger entry or stock movement; every completed sale has a visible integration status; financial totals reconcile exactly in cents. Baselines are unknown. Owner reviews after the first week of actual use.

## Minimum coherent product

1. Overview: period totals, money in/out, cash movement, activity, expense categories, and pending integration work.
2. Expense book: merchant, category, amount, date, method, and note; persistent storage and CSV export. Receipt attachment is a later slice with private storage and access checks.
3. New sale: search products, cart quantities, authoritative prices, cash received/change, and recorded external e-transfer reference. Do not interpret starting checkout as money received.
4. Transactions: searchable sales and expenses, details, tender, timestamps, and separate payment/inventory states.
5. Inventory connection: transactionally enqueue one inventory event for each settled sale. Failed delivery remains visible and retryable with the same event ID. Never write Woo stock quantities directly from the companion.
6. Mobile payments: integrate the selected merchant-approved processor. True contactless Tap to Pay requires a supported provider/device SDK or provider app handoff; an installed web app alone cannot read contactless cards. Hosted checkout/QR is a distinct fallback, not Tap to Pay.

Local first release uses a clearly labelled demo workspace with fictional data and a local SQLite database. Demo card collection and inventory delivery are explicitly simulations. It is a working software slice, not a live processor integration. The following integration slice adds an isolated store workspace, a narrow WordPress bridge and WooPayments order checkout; live acceptance awaits credentials and an isolated WordPress environment.

## Journeys and requirements

| ID | Requirement and acceptance |
| --- | --- |
| MB-REQ-01 | Owner saves an expense with positive integer cents, supported method/category, valid nonfuture date and bounded text. Reload shows the same record; invalid entries have actionable errors. |
| MB-REQ-02 | Cash sale prices come from server catalogue; quantities are positive integers and available stock is checked. One transaction saves sale, lines, local stock movement and integration outbox. Cash received must cover total; correct change is displayed. |
| MB-REQ-03 | Repeated identical idempotency keys return the original record; changed payloads using the same key conflict. Multi-line failure rolls back the complete sale. |
| MB-REQ-04 | Electronic payment remains pending until a verified provider event. WooPayments owns provider event verification; the companion verifies the resulting store payment evidence and immutable amount/currency/order. The local outcome simulator is labelled, deduplicates and cannot downgrade settled state; it does not prove provider event verification. No PAN, CVV or raw card data enter this app. |
| MB-REQ-05 | Integration status is separate from payment. A delivery failure does not erase payment or imply inventory is current. Retry uses stable event IDs; original order mapping and stock ownership are prerequisites for live writes. |
| MB-REQ-06 | Period totals, transaction filters and CSV exports are computed from stored records. CSV cells cannot execute spreadsheet formulas. Cash movement is cash sales less cash expenses; it is not an asserted bank balance or profit. |
| MB-REQ-07 | At 375/768/1024/1440px the app has no document overflow, touch controls are at least 44px, labels and focus are visible, dialogs trap/restore focus, and reduced motion is respected. |
| MB-REQ-08 | Demo server binds to loopback, rejects unexpected hosts/origins and requires a same-origin request header for mutations. A hosted release requires staff authentication/authorization, TLS, backups and acceptance of the existing WooPayments event-to-order flow. Local demo is not suitable for public hosting. |

## Design contract

Use `../OpenTin Inventory OS WP/DESIGN.md`: ink #09182b, navy #052a44, cobalt #154fea, surface #f2f6fa, line #d5deeb, Inter/system sans. Preserve the existing OpenTin logo. Desktop: navy navigation, restrained white workspace, a strong financial summary, readable transaction rows, and a compact right-hand activity panel. Mobile: top brand bar, bottom navigation, stacked summaries, full-width forms and sale cart. Primary actions are Record sale and Add expense. No decorative graphs implying unrecorded growth; chart values come from the ledger.

UI/UX Pro Max design-system search was run. Its generic OLED/wellness typography suggestion conflicts with the supplied brand; use the existing brand, while applying its contrast, keyboard, touch-target and motion checks. Agent Skills incremental implementation and frontend workflows govern verification.

## Architecture and data ownership

Separate `minute-book/` app; React/Vite/lucide already used in the inventory frontend. Node's HTTP server and built-in SQLite keep the local vertical slice dependency-light. Integer cents; server-calculated prices; relational transactions, line items, expense metadata, idempotency records and outbox. Persistent database is ignored by version control. Demo seed is explicit at startup and labelled in the interface.

Source of truth: Woo product/price/identity; inventory application for physical stock; processor for payment settlement/refunds; companion for expense and cash ledger. Demo catalogue/stock are isolated stand-ins. A successful payment never silently rewrites the cash ledger, and financial records must eventually use reversal entries, not deletion. Tax settings cannot be inferred; demo uses zero tax and visibly identifies totals as excluding configured sales tax. Production tax calculation must come from Woo/order contracts.

The trusted backend owns secret-bearing integrations. WooPayments continues to own its provider webhooks; the companion reads the resulting Woo order state. Outbound order events have stable IDs, bounded retry and reconciliation. Phone collection uses the official Woo app on supported devices.

## Delivery slices

| Work | Outcome | Exit evidence | Dependency |
| --- | --- | --- | --- |
| WI-011 | Draft, brand and API/data contract | This draft; code and brand evidence | None |
| WI-012 | Expense and cash-sale ledger, overview, export | SQLite/API negative-case and idempotency tests; browser save/reload | WI-011 |
| WI-013 | Demo payment state and inventory outbox | Pending/settled/duplicate/failure tests; explicit simulation labels | WI-012 |
| WI-014 | Real inventory staging adapter | Authenticated isolated WP contract, retry/concurrency proof; no double stock reduction | Inventory investigation, known audit gaps |
| WI-015 | WooPayments collection | Existing WooPayments payment proof, cancel/refund tests and supported-device acceptance | Owner's Woo account and phone |
| WI-016 | Controlled release | Staff auth, tax/refunds, backup restore, private receipts, observability, staged smoke tests | WI-014/05 and explicit production authorization |

Local core: one initial build iteration, then acceptance fixes. Integration: roughly 3–8 engineering days after sandbox access and contracts are known; native Tap to Pay and provider onboarding can add 1–3 weeks elapsed time. These are low-confidence planning ranges, not commitments. Provider approval and inventory acceptance are the critical path.

## Risks and operations

MB-RISK-01 — Duplicate orders or two stock writers can oversell. Use existing order lifecycle and stable events; verify authoritative implementation before enabling writes. Backend/inventory owner.

MB-RISK-02 — Successful UI checkout does not prove settlement. Verify processor event/amount/currency and preserve separate states. Payments owner; WooPayments selected, account/device acceptance pending. Use the existing WooPayments account and verify its supported phone flow.

MB-RISK-03 — Unsynced sales may cause stale stock. Outbox is durable and visible; fail closed for live card sales requiring a reservation, reconcile ambiguous delivery by event ID before retry. Inventory owner.

MB-RISK-04 — Local demo has no multi-user production security/backup. Keep loopback-only; introduce staff identity and encrypted transport/storage operations before hosting. Release owner.

MB-RISK-05 — Existing root audit FE-027 and DB-013 describe pick/completion defects. Do not silently fix or route new real transactions through unverified code; isolated contract rehearsal is prerequisite. Inventory owner.

Rollout: local demo → isolated WordPress and payment sandbox → owner on-device acceptance → approved limited rollout. Rollback: stop companion writes, retain append-only ledger/outbox and reconcile pending events; never roll back external settlements by deleting records. Back up SQLite using the backup API/CLI under a consistent snapshot before local migration. Migration v1 is additive and local only.

## Open decisions and next action

Owner: phone OS/model and WooPayments account country. WooPayments is selected; the connection requires a dedicated WooCommerce Read/Write Consumer key and secret after installing the bridge. The implemented quote uses store-base in-person tax; shipped/destination-tax orders are outside this checkout. Do not send credentials in chat. Engineering can build the local ledger and adapters' contracts independently.

Sources: existing design and root SDLC/audit documents; [WooPayments phone support](https://woocommerce.com/document/getting-started-with-in-person-payments-woopayments/), [Woo order payment flows](https://woocommerce.com/document/managing-orders/paying-for-orders/).

## Implementation checkpoint — 7 October 2026

WI-011 through WI-013 are implemented as a local demo. Expenses, cash and confirmed-transfer recording, reporting, export, sample stock, pending card simulation and retryable inventory events run against persistent SQLite. Browser acceptance and the runnable API/reporting regression suite are recorded in `artifacts/VERIFICATION.md` and the root SDLC state.

The WooCommerce/WooPayments follow-up implements WI-014/15 locally: credential settings, separate store data, paged products, authoritative tax quote, durable sale intent, reserved Woo orders, verified store payment state and explicit inventory completion. The bridge uses the existing legacy stock controller and contains immutable-order violations for its own orders. Isolated WordPress/MySQL, WooPayments sandbox and physical-device acceptance remain outstanding; WI-016 release is not complete. See `WOO_SETUP.md` and the verification record for the exact evidence. No live store or payment is connected yet.
