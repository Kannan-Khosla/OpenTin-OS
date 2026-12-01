> Current production paths and explicit posting/cutover opt-ins are documented in [PRODUCTION_CONNECTORS.md](PRODUCTION_CONNECTORS.md). The review-only/staging instructions below describe the earlier baseline; writes remain disabled by default.

> The connected workspace uses packaged bridge 0.2.0, supporting explicit legacy-bucket or Inventory OS location selection. Sign in as an owner before changing Connections. Live connections remain disabled during the local build.

# Connect OpenTin to WooCommerce and WooPayments

The selected payment provider is **WooPayments**. Minute Book uses your existing WooCommerce order and payment page; it does not create a separate Stripe account, collect card numbers, or use private WooPayments internals.

## Credentials to provide

Enter these in **Connections → WooCommerce + WooPayments** in the local app:

| Field | What to enter |
| --- | --- |
| Store address | The exact HTTPS store URL. The form defaults to `https://opentin.ca`; use the isolated staging URL for first acceptance. |
| Consumer key | A new WooCommerce REST API key beginning `ck_`. |
| Consumer secret | Its matching secret beginning `cs_`. |
| Permissions when generating the pair | **Read/Write**, tied to a dedicated **Minute Book operator** user. |

Generate the pair in **WooCommerce → Settings → Advanced → REST API → Add key**. Name it **Minute Book** and select the dedicated user. The bridge adds that user's narrow role; it does not create a user or key automatically. Keep your personal WordPress password private. No separate WooPayments/Stripe API key is needed. WooPayments does not expose its Stripe API keys. [WooCommerce key guide](https://woocommerce.com/document/woocommerce-rest-api/), [WooPayments account/API explanation](https://woocommerce.com/document/woopayments/compatibility/woopayments-vs-stripe-plugin-comparison/).

Use the password fields in the local app rather than chat. The backend stores keys in a private local settings file and returns only configured flags. Do not put them in source code, browser storage, a `VITE_` variable, or a screenshot. Changing the store URL requires a new complete key pair to prevent credentials being silently sent elsewhere. Once the store book contains an expense or sale intent, it stays bound to that store; use a separate app data directory for a different store.

## Install and check

1. Download `artifacts/opentin-minute-book-bridge.zip` using the Connections page. Install it on an isolated staging copy with the current legacy inventory plugin and WooCommerce. Keep staging outbound email and real payments disabled. Set WordPress `WP_ENVIRONMENT_TYPE` to `staging` on that isolated copy; test-card creation/handoff is refused on production. The bridge freezes test/live mode on each order and refuses a mode change during payment.
2. Create a WordPress user with the **Minute Book operator** role, then generate the **Read/Write** WooCommerce key pair for that user.
3. Save the staging URL and pair in Connections. Select **Test connection**, then **Refresh products & orders**. Check the reported WooPayments mode, inventory authority and stock freshness.
4. Switch the header to **WooCommerce store**. This uses a separate empty book; fictional demo sales are never replayed into the store.
5. Exercise cash, confirmed transfer and WooPayments test orders. Select the correct Real/Fake inventory bucket, review the store's price/tax quote, and create the order.
6. For card payment, show the order's QR code to the customer or use **Copy link / Share link**. The customer opens the same order's WooCommerce payment page on their phone and pays through WooPayments. **Open checkout on this device** is available when appropriate. The book checks the server while the payment dialog is visible; it never treats scanning, opening or returning from checkout as payment proof.
7. After handing over the goods, choose **Complete sale & update stock**. The bridge rechecks the order and uses the existing allocate → pick → complete workflow. It does not set Woo stock quantities directly.

The normal store refresh runs every 30 seconds while that workspace is open. It reads current products and unresolved Minute Book orders; it never completes or picks an order. Product data older than 60 seconds blocks new sales until refreshed. Website orders remain in WooCommerce and are not imported as Minute Book revenue. Version 0.2.0 also rotates through historical terminal orders and mirrors validated refund records as separate offsets. Hosted mode runs this read-only refresh on the server every 30 seconds even without a browser. Large books need multiple cycles to revisit all old orders; open a sale for immediate refresh.

Do not enable real use solely because a connection test passes. First verify the actual site's role/key authentication, tax configuration, gateway routing, last-unit concurrency, interrupted request recovery, cancellation and refund handling against isolated data. The local contract suite cannot prove WordPress/MySQL crash behavior or a real merchant settlement. No gateway activation or production deployment is included in this setup run.

## QR and payment-link checkout

No mobile application is needed. The QR is generated inside the browser from the server-validated payment URL for this exact WooCommerce order. Card details go to the hosted store checkout. No direct Stripe secret, public QR service or separate payment processor is involved. Available checkout methods depend on the store's WooPayments configuration and customer device. [Woo order payment flows](https://woocommerce.com/document/managing-orders/paying-for-orders/).

Share a link only with the intended customer: it contains an order payment key. The UI shows the checkout host, amount and order number before sharing, with a selectable link when clipboard or native sharing is unavailable. The app does not send email or messages automatically. WooCommerce may require the customer's login or billing-email verification; retain those checkout protections.

**Take a payment → Unfinished sales** resumes pending orders and paid orders awaiting handoff, including for cashier accounts that cannot view financial history. Closing the dialog or reloading does not create another order. Payment checks stop on an error or terminal result; use **Check payment & inventory** after reconnecting. A paid result enables the explicit stock handoff button; nothing automatically picks or completes stock.

Woo failed/cancelled orders do not receive another payment link automatically. Review the original order and inventory allocation before deciding how to proceed. The QR has the same lifecycle as its Woo order; there is no separate expiry timer or fabricated QR expiry.

An isolated walkthrough is available through `node development/payment-preview.mjs` from the repository root. It uses fictional credentials and products, a fake transport and a loopback customer checkout; production/Heroku startup is refused. Run `node development/payment-preview-check.mjs` while that fixture is active. This does not prove merchant settlement. See `../artifacts/payment-checkout/VERIFICATION.md` for exact evidence.

## Recovery and operational boundaries

- The local ledger saves a stable sale ID before sending it. A timeout does not authorize creating a replacement order. Retry the same sale or use **Unfinished sales → Recover this sale**; finance readers can also resume it from Transactions.
- The bridge verifies WooPayments' succeeded intent and matching transaction ID, and requires successful legacy audit events for stock stages. A status edit, uncaptured authorization or incomplete audit cannot authorize handoff.
- The bridge keeps immutable sale/order details and refuses completion when current lines, quantities or totals no longer match. This contains the existing DB-013 hazard for bridge-owned orders; it does not repair arbitrary edited legacy orders.
- Payment and fulfillment are separate. A paid order with a failed stock step remains paid and needs recovery. Repeating completion must reuse the same stage identifiers.
- Unsupported products, missing opening counts, insufficient stock or unsafe channel combinations are unavailable until corrected. The bridge does not guess stock bucket splits.
- Refunds, cancellations and staff edits remain subject to the existing Woo/inventory workflow. Open the original order from the sale dialog to manage a refund in WooCommerce. The book preserves the original inflow and mirrors separate refund records; manual refunds are accounting evidence, not proof of funds returned. No refund automatically proves a physical return. The bridge itself never writes a restock, although the existing inventory plugin may run its native Woo restoration hooks.
- Version 0.2.0 includes owner/staff authentication, encrypted backup/restore and an HTTPS deployment package. Follow DEPLOYMENT.md for phone access. Keep the private data volume and Woo settings together; never delete a sale to undo a financial event.

Source and route contracts live in `wordpress/opentin-minute-book-bridge/` and `server/woocommerce.mjs`. The root `SDLC_STATE.txt` records verification and release status.
