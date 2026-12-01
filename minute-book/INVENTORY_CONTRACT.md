# Inventory bridge handoff

Bridge plugin 0.2.0, contract version 2, updated 23 October 2026. This build is local and disconnected. The deployed WordPress application remains in service; no production keys, stock migration or live connection are enabled by this work.

## Existing authority

The inspected deployment identifies legacy `Opentin Inventory WP` 0.6.2 as the current stock authority; the newer `OpenTin Inventory OS WP` 1.3.4 is not its replacement yet. Version 2 can operate against either engine after explicit configuration, but refuses conflicting authorities or an uninitialized newer engine. Installing the bridge does not transfer stock ownership.

The maintained legacy source is `../Opentin Inventory WP/includes/class-opentin-inventory-stock-controller.php`. Its current-line checks reject added, removed, replaced or quantity-edited order lines before picking and completion, including the locked reload. Native line stock adjustment and incompatible completion are fenced. Cancellation retry retains the reservation identity and rechecks current order status before releasing anything.

Namespace: `/wp-json/opentin-inventory-preview/v1`.

| Existing call | Meaning |
| --- | --- |
| `GET /woocommerce-snapshot` | Limited product and open-order snapshot, no price/tax quote |
| `GET /products/lookup?code=...` | Lookup stable product/stock identity |
| `POST /orders/{orderId}/allocate` | Reserve stock against existing Woo order lines |
| `POST /orders/{orderId}/pick` | Deduct physical inventory |
| `POST /orders/{orderId}/complete` | Change Woo order status, no second deduction |

Auth requires a WordPress-authenticated user with `manage_options`; cookie requests need a REST nonce. Application Password use is not proven and would retain broad admin access. A narrow bridge capability is preferable to placing an admin credential in the companion. Product payloads omit price and tax. Snapshot caps at 500 products/50 open orders and is not a complete reconciliation feed.

## Allocation example

```json
{
  "idempotencyKey": "minute-book:SALE_UUID:allocate",
  "reason": "Minute Book sale SALE_UUID",
  "expectedStatus": "processing",
  "allocations": [{"itemId": 123, "realQuantity": 2, "fakeQuantity": 0}],
  "expectedProducts": [{
    "productId": 456,
    "bucketInitialized": true,
    "stockQuantity": 20,
    "realQuantity": 20,
    "fakeQuantity": 0,
    "realReservedQuantity": 0,
    "fakeReservedQuantity": 0
  }]
}
```

`itemId` is the Woo **order-line** ID. `productId` is the stock owner and can differ from the sold variation. Opening counts are mandatory. Pick uses `picks` and a fresh stock expectation after allocation. Complete needs its own key, reason and expected status. Reasons are 3–500 characters; operation keys are 16–100 characters matching `[A-Za-z0-9._:-]`. The bridge must follow existing bucket choices; it must not infer Real/Fake allocation from the new UI.

The legacy implementation uses advisory locks and compensating recovery, not proven crash-atomic transactions across Woo and stock. Applied duplicate keys replay; conflicting or pending/failed keys return 409 and need reconciliation. Never create a replacement order merely because a response timed out.

## Implemented companion bridge — local verification, not deployed

The plugin in `wordpress/opentin-minute-book-bridge/` registers `/wp-json/wc/v3/minute-book`. Woo's standard REST authentication validates a dedicated Read/Write Consumer key/secret; the bridge requires its `opentin_minute_book` capability. Its operator role does not receive general store administration capabilities.

| Method | Route suffix | Contract |
| --- | --- | --- |
| GET | `/status` | `contractVersion:2`, currency/country, WooPayments mode, authority/readiness, selection mode and capabilities |
| GET | `/catalogue?page=1&per_page=100` | Products/variations, price, stock owner, explicit bucket or location availability and support state |
| POST | `/quote` | `{items:[{productId,quantity,bucket}]}` for legacy or `{items:[{productId,quantity,locationId}]}` for newer OS → five-minute fingerprint and store-base tax totals |
| POST | `/sales` | Immutable sale UUID, quoted items/tender; reserve before exposing checkout |
| GET | `/sales/:saleId` | Separate payment and fulfillment state for a bridge-owned order |
| POST | `/sales/:saleId/complete` | Verify paid state and immutable order, pick then complete with stable stage IDs |
| GET | `/records/receiving/:id` | Posted, unreversed receiving reference from Inventory OS, with a cost suggestion only when every stored line cost is known |
| GET | `/financial-events?after=0&per_page=100` | Opt-in immutable payment/refund feed with monotonic cursor; disabled without a valid accounting start date |

The bridge durably claims a sale UUID and tags its Woo order. Repeated identical requests recover that order; changed bodies conflict. Legacy sales keep the existing bucket-based manifest and controller calls. Newer OS sales use the adapter in `class-opentin-mb-os-inventory.php`, which delegates to the existing allocation, pick and fulfillment services. It never writes stock totals directly. Both adapters require matching current quantities and completed audit proof before reporting successful stages. A missing, pending, failed or contradictory audit requires reconciliation and does not trigger another physical deduction. Payment links use the existing Woo order-pay page; the companion never marks a card payment paid.

The status authority values are `opentin-inventory-preview`, `opentin-inventory-os`, `conflict` and `unavailable`. The corresponding selection mode is `bucket` or `location`. A newer OS catalogue product exposes `locations:[{id:string,name:string,warehouse:string,available:integer}]`, currently limited to its configured retail pool. Legacy `realAvailable`/`fakeAvailable` fields remain for existing clients; they are zero for the newer engine. Supplying both selectors, using a bucket against the newer engine, or changing a sealed sale's selector is rejected. Older clients must not infer a newer location from the compatibility fields.

Real/Fake has no implicit wholesale/retail mapping. Inventory's administrator-only migration preview requires an explicit `{real:locationId,fake:locationId}` mapping, reports conserved physical/reserved/sellable totals, retail sellable delta, blocking orders/reservations and a fingerprint. It is read-only and returns `canActivate:false`. The legacy-bucket bootstrap path is fenced until a separately approved migration executor exists.

The Node connector validates response DTOs, verifies the allowed origin, blocks redirects and unsafe destinations, and keeps credentials on the server. Local integration remains disabled until explicitly configured. Stale catalogue data blocks new quotes/sales.
Payment and stock status remain separate. Cash confirmation or a verified provider settlement can record money received without falsely reporting stock sync. The bridge checks WooPayments payment evidence and immutable amount/currency/order details. Refund or ambiguous state requires review; this slice does not implement general reversal/restocking. Customer PII is omitted.

Receiving returns `{reference:{id,number,supplier,currency:"CAD",receivedAt,amountCents?}}`. `amountCents` is a stored inventory valuation suggestion, never proof that an expense was paid. Unknown costs are omitted. Linking a receipt to an expense does not create a payment or adjust stock.

## Financial event feed

`class-opentin-mb-financial-events.php` installs a versioned event table with an auto-increment cursor, unique event ID, immutable JSON/hash, UTC timestamps and an integrity diagnostic. Include all three plugin PHP files in packaging. The feature is disabled unless `OPENTIN_MB_FINANCIAL_START_AT` contains an exact, valid UTC value such as `2026-10-23T00:00:00Z`. The first active use pins this start date; changing it later blocks polling until scope is reconciled. Each feed request also scans at most 100 Woo order IDs for eligible observations lost before journal or retry persistence. The durable `opentin_mb_financial_catch_up_page` option advances only after the batch is recorded; interruption repeats the batch safely. The separate `opentin_mb_financial_catch_up_pending` flag is saved before reading a batch, including the first batch of a repeat sweep, and clears only after a completed sweep is durably saved. Readiness, order-load and refund-read failures stop the batch before progress advances; an order deleted after discovery without a read error is intentionally skipped. Completed scans restart at page one to discover later refunds or payments on older orders. Scanning uses Woo's order API and the existing financial lock, never payment, order-save or stock commands. Only verified events at or after the pinned cutoff can enter the journal.

The existing bridge capability and HTTPS authentication protect the feed. It returns:

```json
{
  "events": [{
    "cursor": 1,
    "eventId": "wc:123:paid",
    "kind": "payment",
    "orderId": "123",
    "orderNumber": "123",
    "channel": "website",
    "sourceSaleId": null,
    "amountCents": 1250,
    "currency": "CAD",
    "method": "card",
    "paymentVerified": true,
    "occurredAt": "2026-10-23T12:00:00Z",
    "parentEventId": null
  }],
  "nextCursor": 1,
  "hasMore": false,
  "startAt": "2026-10-23T00:00:00Z"
}
```

Website payments require a paid timestamp and matching successful WooPayments intent, transaction, CAD currency and production-mode evidence. Order status alone is insufficient; test-mode charges are excluded. Minute Book cash/e-transfer/card source identity must match its sealed journal, not merely an order metadata tag. Such events carry `channel:"minute_book"` and the trusted sale UUID. Before acknowledging them, the local consumer requires an existing posted sale or refund with the same amount, method and Woo order; refunds also require the matching original sale and remote refund ID. Missing or mismatched local entries reject the whole page and preserve the cursor. No customer name, email, address, card or gateway token is included.

Refund IDs are `wc:REFUND_ID:refund` with `parentEventId:"wc:ORDER_ID:paid"`. They require a verified original payment, valid Woo refund totals and `get_refunded_payment()` evidence. A manually entered refund without that evidence requires review; ordinary manual cash/e-transfer refunds are not automatically imported. A refund after the cutoff can refer to a payment before it, leaving a deliberately missing parent for consumer review. The feed never requests a refund or restocks goods.

Duplicate identical observations replay without a new event. Changed event bodies preserve the original and block polling with an integrity error. Operational failures are recorded and get up to five scheduled retries; unavailable proof on retry does not clear an unresolved failure. Observation and diagnostic updates share the same advisory lock, and cached diagnostic options are invalidated before each locked read. Recovery clears only that order's failure. If the lock cannot be obtained and retries are exhausted or cannot be scheduled, the sticky `opentin_mb_financial_observation_blocked` option blocks the feed until an operator reconciles the observations and explicitly clears it. Polling is bounded to 100 events, validates stored hashes and rejects unsafe cursors. A successful empty page retains the requested cursor. `hasMore` describes only the journal page. Recovery progresses by one order batch per poll; incomplete batches return the retryable `financial_catch_up_pending` error instead of a successful page. Bridge status exposes `catchUpPending` and sets `needsAttention` until a sweep finishes. Query or progress-persistence failure also blocks the poll. Recovery latency depends on continued polling and the order count; the sweep repeats because concurrent order changes or deletions can shift offset pages. No separate history backfill command is enabled.

The scan uses the documented [`wc_get_orders` pagination and ordering parameters](https://developer.woocommerce.com/docs/features/orders/wc-get-orders/): `type`, registered `status` values, `return:ids`, `orderby:ID`, `order:ASC`, `limit:100`, and `paged`. It avoids direct order-table queries and HPOS-only filters. Synthetic fixtures validate this query contract; actual WordPress/WooCommerce execution with HPOS enabled and disabled remains a separate acceptance check.

Both recovery options use nonautoloaded storage. Each recovery read, update precondition and post-write verification evicts that option's value cache and the WordPress `notoptions` absence cache before calling `get_option`; bridge status uses the same fresh reads. This handles a process stopping between an option SQL write and cache maintenance, including `update_option` unchanged-value and zero-row returns. An option read error blocks recovery before progress changes. The tests separate durable option values from cached values and absence markers according to the official [`get_option`](https://developer.wordpress.org/reference/functions/get_option/), [`update_option`](https://developer.wordpress.org/reference/functions/update_option/) and [`add_option`](https://developer.wordpress.org/reference/functions/add_option/) behavior. They remain synthetic cache contracts, not actual persistent object-cache acceptance.

## Local evidence and release gates

The PHP contract suite passes locally: legacy bridge 92 assertions, newer adapter 26, financial feed 41 plus invalid-cutoff coverage; all 16 newer inventory contract files and the legacy integrity/release fixtures also pass. PHP lint passes for the maintained inventory and bridge sources. Financial fixtures assert that diagnostic writes hold the lock, two failing orders retain separate diagnostics, and recovery of one leaves the other blocked. These assertion suites use synthetic collaborators, not parallel MySQL processes. The coordinating task additionally ran cash reserve/replay → handoff/replay against isolated WordPress 7.1, WooCommerce 11.1.0 and MySQL 8.4; that is local lifecycle evidence, not production gateway or crash/concurrency proof.

The existing BE-018 order-pay channel filter can hide WooPayments if an unrelated cart belongs to the opposite channel. The bridge only narrows already-available gateways and does not bypass verification or restore hidden gateways. Test the actual site's order-pay flow before release.

Release acceptance remains: the deployment's exact WooCommerce version and plugins, genuine WooPayments test-device/order-pay behavior, webhook duplication, simultaneous last-item sales, worker death between lifecycle steps, timeout after external commit, cancelled/refunded payment and retry, and financial journal recovery under concurrent failures. Use an isolated WordPress/MySQL clone with outbound services disabled and synthetic orders first. Mapping approval, migration execution/reconciliation, verified backups/rollback and explicit owner cutover approval remain separate gates. No deployment or production acceptance is implied by these local checks.

Refreshed MCP graphs: `opentin-inventory-wp`, `opentin-inventory-os-wp`, `opentin-minute-book-bridge`, plus a scoped bridge Graphify extraction. Dynamic WordPress callbacks were checked against registration and executable contracts rather than treated as unused code when static call traces were empty.
