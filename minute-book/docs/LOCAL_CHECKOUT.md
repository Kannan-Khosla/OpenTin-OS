# Local counter checkout

The 30 November 2026 scope is finite: the two attachment fixes, counter payment-to-Inventory flow, screen checks and a running local build. Earlier multi-stage review roadmaps are superseded. No deployment or real payment activation is included.

`server/inventory-checkout.mjs` composes the existing StoreLedger with signed private Inventory reservation, attachment and handoff commands. Commands are saved before delivery; retries reuse the same sale, actor, body and payment receipt. Tender is admitted after attachment. Canonical Inventory picking deducts physical stock once; fulfillment and the Books posting retain the same identities. Unpaid, mismatched, refunded and unverified payments cannot authorize handoff. Unknown results retain the reservation for recovery.

The explicit test runtime uses invented products, synthetic 5% tax and simulated receipts. It calls the actual FastAPI stock services and databases. Its merchant simulator never makes network requests. All external integration switches remain disabled. Test payment routes cannot be enabled in a hosted or production runtime.

Build with Node 24 and the existing installed dependencies:

```sh
cd minute-book
node node_modules/vite/bin/vite.js build
cd '../Opentin Inventory/frontend'
VITE_OPENTIN_OS_MODE=true node node_modules/vite/bin/vite.js build --base /inventory/
cd ../../minute-book
OPENTIN_PYTHON=/path/to/installed/python3.12 node development/run-local-checkout.mjs
```

The launcher prints the loopback URL and a private `LOCAL_TEST_LOGIN.txt` path. Keep the generated data directory to resume those same invented records. `OPENTIN_LOCAL_CHECKOUT_DIR` selects that existing directory; `OPENTIN_LOCAL_PORT` selects the gateway port. The gateway and private API bind only to 127.0.0.1. The normal local workspace and its accounts are untouched. The temporary databases do not contain client documents.

To verify the running fixture:

```sh
OPENTIN_LOCAL_CHECKOUT_DIR=/private/tmp/opentin-checkout-... node development/test-local-checkout.mjs
```

The browser test covers login, checkout at 320/375/768/1280 pixels, QR generation and customer test checkout, unpaid refusal, cash change, recorded transfer, handoff, repeat completion, one ledger posting and shared Inventory sign-in. Screenshots and results stay inside the fixture directory. The test blocks requests outside the local origin and closes its isolated browser even on failure. For local GST PDF/OCR checks, use the installed GST Python via `OPENTIN_GST_PYTHON` and `TMPDIR=/private/tmp`; macOS native OCR cannot reliably open its input through the `/tmp` alias in the restricted test runner.

The native Woo commerce v2 connector and independent WooPayments capture reader are implemented and tested locally with WooCommerce 11.3.1 / WooPayments 11.3.0, real WordPress REST/SDK code, and PostgreSQL. The native fixture runs the normal private checkout composition; only provider HTTP responses and the customer payment action are invented. Its receiver rejects the earlier `local_test_capture` shortcut. See [the connector notes](../wordpress/opentin-minute-book-bridge/README.md).

The current native PostgreSQL build is at http://127.0.0.1:4371/#checkout. Its private fixture is `/private/tmp/opentin-wcpay-pg-8wLgFG`; login credentials are in `gateway/LOCAL_TEST_LOGIN.txt`. With the fixture's socket-only MySQL and loopback PHP server running, the gateway can be resumed using `OPENTIN_LOCAL_NATIVE_FIXTURE_DIR` for that root and `OPENTIN_LOCAL_CHECKOUT_DIR` for its `gateway` subdirectory. `development/test-native-checkout.mjs` records native acceptance results in `native-results.json` and screenshots under `screens`.

The real merchant remains disconnected and real transactions remain disabled. Merchant onboarding, credentials, physical-phone HTTPS checkout and provider sandbox acceptance were not performed. No new website fulfillment or cancellation/release workflow is included. No confidential documents, cloud configuration, filings, real payments or deployment were used.
