// Invented prices, tax and capture receipts for the explicit loopback test runtime only.
import { createHash } from 'node:crypto';
import { fail } from '../server/ledger.mjs';
import { validateQuote, validateSale, wooError } from '../server/woocommerce.mjs';

const stable = value => JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const digest = value => createHash('sha256').update(value).digest('hex');
const commerceHash = commerce => digest('opentin.checkout-commerce:v2\n' + stable(commerce));
const prices = { '101': 2000, '102': 3500 };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const selector = item => item.productId + ':' + item.locationId;
const intent = items => items.map(({ productId, quantity, locationId }) => ({ productId, quantity, locationId }));
const decimal = cents => `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}0000`;

export async function createLocalTestCommerce({ database: db, stockCatalogue, origin }) {
  const address = new URL(origin);
  if (!['http:', 'https:'].includes(address.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(address.hostname)
      || address.username || address.password || address.pathname !== '/' || address.search || address.hash
      || typeof stockCatalogue !== 'function' || !db?.transaction) fail('Local test commerce requires a loopback origin and a Ledger database.');
  origin = address.origin;
  await db.exec(`CREATE TABLE IF NOT EXISTS local_test_commerce_quotes (
    fingerprint TEXT PRIMARY KEY, quote_json TEXT NOT NULL
  ); CREATE TABLE IF NOT EXISTS local_test_commerce_orders (
    sale_id TEXT PRIMARY KEY, order_id INTEGER NOT NULL UNIQUE, payload_json TEXT NOT NULL
  );`);

  async function read(saleId) {
    const row = await db.prepare('SELECT payload_json FROM local_test_commerce_orders WHERE sale_id=?').get(saleId);
    if (!row) throw wooError('Local test sale not found.', { status: 404, code: 'not_found', remoteStatus: 404 });
    return JSON.parse(row.payload_json);
  }
  async function update(saleId, operation) {
    return db.transaction(async () => {
      const saved = await read(saleId);
      const result = await operation(saved);
      await db.prepare('UPDATE local_test_commerce_orders SET payload_json=? WHERE sale_id=?').run(JSON.stringify(saved), saleId);
      return structuredClone(result);
    });
  }
  const getSettings = async () => ({ configured: true, connected: true, localTest: true, testOnly: true,
    storeUrl: origin, settingsRevision: 'local-test-commerce-v1', integrationsEnabled: true,
    consumerKeyConfigured: false, consumerSecretConfigured: false, bridgeVersion: '0.2.0', contractVersion: 2,
    currency: 'CAD', storeCountry: 'CA', taxBasis: 'store_base_address', lastError: '',
    wooPayments: { enabled: true, testMode: true },
    inventory: { authority: 'opentin-inventory-os', ready: true, selectionMode: 'location', mappingRequired: true },
    capabilities: { catalogue: true, quote: true, createSales: true, completeSales: true, financialEvents: false, receivingReferences: false } });
  async function catalogue() {
    const source = await stockCatalogue();
    if (!Array.isArray(source?.products)) fail('The local Inventory catalogue is unavailable.', 503);
    const products = source.products.filter(item => Object.hasOwn(prices, item.productId)).map(item => ({
      id: item.productId, name: item.name, sku: item.sku, priceCents: prices[item.productId], stock: item.available,
      category: 'Local test products', stockOwnerId: item.wooStockOwnerId, bucketInitialized: true,
      type: item.wooVariationId ? 'variation' : 'simple', realAvailable: item.available, fakeAvailable: 0,
      supported: true, disabledReason: '', selectionMode: 'location',
      locations: item.locations.map(location => ({ ...location, warehouse: 'Local test inventory' }))
    }));
    const now = new Date().toISOString();
    return { products, total: products.length, currency: 'CAD', asOf: now, lastRefreshedAt: now };
  }
  async function quote(body) {
    if (!Array.isArray(body?.items) || body.items.length < 1 || body.items.length > 100) fail('Choose local test products.');
    const products = (await catalogue()).products;
    const items = body.items.map(item => {
      if (!item || Object.keys(item).some(key => !['productId','quantity','locationId'].includes(key))
          || typeof item.productId !== 'string' || typeof item.locationId !== 'string'
          || !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 1000) fail('Choose a valid product, location and whole quantity.');
      const product = products.find(product => product.id === item.productId);
      const location = product?.locations.find(location => location.id === item.locationId);
      if (!location || !Number.isSafeInteger(location.available) || location.available < item.quantity) fail('Local test stock is insufficient.', 409);
      const net = product.priceCents * item.quantity;
      const tax = Math.round(net * 5 / 100);
      return { productId: product.id, stockOwnerId: product.stockOwnerId, name: product.name, sku: product.sku,
        quantity: item.quantity, locationId: location.id, locationName: location.name, unitPriceCents: product.priceCents,
        lineSubtotalCents: net, lineTaxCents: tax, lineTotalCents: net + tax };
    }).sort((a,b) => selector(a) < selector(b) ? -1 : selector(a) > selector(b) ? 1 : 0);
    if (new Set(items.map(selector)).size !== items.length) fail('Combine duplicate local product/location lines.');
    const subtotalCents = items.reduce((sum,item) => sum + item.lineSubtotalCents, 0);
    const taxCents = items.reduce((sum,item) => sum + item.lineTaxCents, 0);
    const now = Date.now();
    const result = validateQuote({ currency: 'CAD', subtotalCents, taxCents, totalCents: subtotalCents + taxCents,
      roundingAdjustmentCents: 0, items, quoteFingerprint: digest(stable({ testOnly: true, items })),
      asOf: new Date(now).toISOString(), expiresAt: new Date(now + 300000).toISOString(), taxBasis: 'store_base_address' });
    await db.prepare('INSERT INTO local_test_commerce_quotes(fingerprint,quote_json) VALUES(?,?) ON CONFLICT(fingerprint) DO UPDATE SET quote_json=excluded.quote_json')
      .run(result.quoteFingerprint, JSON.stringify(result));
    return result;
  }
  async function prepareSale(request, reservation) {
    if (!uuid.test(request?.saleId) || !['cash','etransfer','card'].includes(request.method)
        || reservation?.contract !== 'opentin.checkout-reservation' || reservation.version !== 2
        || reservation.state !== 'reserved' || reservation.origin !== 'counter' || reservation.environment !== 'local_test'
        || reservation.saleId !== request.saleId || reservation.proofId !== `checkout:${request.saleId}:reserve`)
      fail('An exact local-test v2 counter reservation is required.', 409);
    const identity = stable({ request, reservation });
    return db.transaction(async () => {
      const existing = await db.prepare('SELECT payload_json FROM local_test_commerce_orders WHERE sale_id=?').get(request.saleId);
      if (existing) {
        const saved = JSON.parse(existing.payload_json);
        if (saved.identity !== identity) fail('This local sale already has different request or reservation details.', 409);
        return structuredClone({ sale: saved.sale, commerce: saved.commerce });
      }
      const cached = await db.prepare('SELECT quote_json FROM local_test_commerce_quotes WHERE fingerprint=?').get(request.quoteFingerprint);
      const quoted = cached && JSON.parse(cached.quote_json);
      if (!quoted || Date.parse(quoted.expiresAt) <= Date.now() || stable(intent(quoted.items)) !== stable(request.items))
        fail('Prepare a current quote for these exact local test products and locations.', 409);
      if (request.method === 'cash' && (!Number.isSafeInteger(request.cashReceivedCents)
          || request.cashReceivedCents < quoted.totalCents || request.cashReceivedCents > 100000000)) fail('Cash received must cover this test sale.');
      if (request.method === 'etransfer' && (typeof request.reference !== 'string' || !request.reference.trim())) fail('Record a test transfer reference.');
      const next = await db.prepare('SELECT COALESCE(MAX(order_id),910000)+1 AS id FROM local_test_commerce_orders').get();
      const orderId = String(next.id);
      if (!Number.isSafeInteger(next.id) || next.id * 1000 + 101 > 2147483647) fail('Local test identity range is exhausted.', 409);
      const sale = validateSale({ ...quoted, saleId: request.saleId, orderId, orderNumber: `TEST-${orderId}`, method: request.method,
        paymentStatus: 'pending', paymentVerified: false, refundedCents: 0, refunds: [], fulfillmentStatus: 'reserved',
        createdAt: new Date().toISOString(), reference: request.reference || '', paymentUrl: null, orderAdminUrl: null, lastError: '' }, origin);
      const remaining = [...quoted.items];
      if (!Array.isArray(reservation.lines) || reservation.lines.length !== remaining.length) fail('Reservation lines do not match the quote.', 409);
      const lines = reservation.lines.map((binding, index) => {
        const matches = remaining.filter(item => item.productId === (binding.wooVariationId || binding.wooProductId)
          && item.stockOwnerId === binding.wooStockOwnerId && item.quantity === binding.quantity
          && binding.segments?.some(segment => segment.inventoryItemLocationId === item.locationId)
          && binding.segments.reduce((sum,segment) => sum + segment.quantity, 0) === item.quantity);
        if (matches.length !== 1) fail('Reservation selectors and native quote lines do not match.', 409);
        const item = matches[0]; remaining.splice(remaining.indexOf(item),1);
        const rates = [{ rateId: '1', amount: decimal(item.lineTaxCents) }];
        return { saleLineId: binding.saleLineId, localOrderItemId: binding.localOrderItemId,
          wooOrderItemId: String(next.id * 1000 + index + 1), wooProductId: binding.wooProductId,
          wooVariationId: binding.wooVariationId, wooStockOwnerId: binding.wooStockOwnerId, quantity: binding.quantity,
          taxClass: '', subtotalCents: item.lineSubtotalCents, totalCents: item.lineSubtotalCents,
          subtotalTaxCents: item.lineTaxCents, taxCents: item.lineTaxCents, taxes: { subtotal: rates, total: rates } };
      }).sort((a,b) => a.saleLineId < b.saleLineId ? -1 : a.saleLineId > b.saleLineId ? 1 : 0);
      const jurisdiction = { country: 'CA', state: 'AB', postcode: '', city: 'Local test' };
      const commerce = { contract: 'opentin.checkout-commerce', version: 2, stockMode: 'external_fastapi', origin: 'counter',
        ...Object.fromEntries(['saleId','authority','commerceInstanceId','environment','stockManifestHash','localOrderId'].map(key => [key,reservation[key]])),
        reservationProofId: reservation.proofId, wooOrderId: orderId, createdVia: 'opentin-minute-book',
        tenderMethod: request.method, paymentMethod: { card: 'woocommerce_payments', cash: 'opentin_mb_cash', etransfer: 'opentin_mb_etransfer' }[request.method],
        paymentMode: 'test', currency: 'CAD', quoteFingerprint: quoted.quoteFingerprint,
        totals: { subtotalCents: quoted.subtotalCents, discountCents: 0, discountTaxCents: 0, shippingCents: 0,
          shippingTaxCents: 0, cartTaxCents: quoted.taxCents, taxCents: quoted.taxCents, feeCents: 0,
          totalCents: quoted.totalCents, roundingAdjustmentCents: 0 },
        taxContext: { basis: 'store_base_address', pricesIncludeTax: false, roundAtSubtotal: false,
          taxableLocation: jurisdiction, billingJurisdiction: jurisdiction, shippingJurisdiction: jurisdiction },
        lines, taxLines: [{ wooOrderItemId: String(next.id * 1000 + 101), rateId: '1', tax: decimal(quoted.taxCents), shippingTax: '0.000000' }],
        shippingLines: [], feeLines: [], couponLines: [] };
      await db.prepare('INSERT INTO local_test_commerce_orders(sale_id,order_id,payload_json) VALUES(?,?,?)')
        .run(request.saleId,next.id,JSON.stringify({ identity, sale, commerce, attachment: null, paidAt: null, handoff: null }));
      return structuredClone({ sale, commerce });
    });
  }
  function settle(saved) {
    if (!saved.attachment) fail('An admitted attachment is required before test payment.', 409);
    saved.paidAt ||= new Date().toISOString();
    Object.assign(saved.sale, { paymentStatus: 'paid', paymentVerified: true, paymentUrl: null });
    return saved.sale;
  }
  const receipt = saved => {
    if (!saved.attachment || !saved.paidAt || !saved.sale.paymentVerified) fail('This local test sale is not admitted and settled/paid.', 409);
    return { kind: 'local_test_capture', receiptId: `local-test:${saved.sale.saleId}:paid`, wooOrderId: saved.sale.orderId,
      currency: 'CAD', amountCents: saved.sale.totalCents, paidAt: saved.paidAt, paymentStatus: 'paid',
      paymentVerified: true, refundedCents: 0, refunds: [] };
  };
  return {
    getSettings, testConnection: getSettings, catalogue, quote, prepareSale,
    createSale: async () => fail('The v2 Inventory checkout adapter is required for local test sales.', 503),
    getSale: async saleId => (await read(saleId)).sale,
    completeSale: async saleId => {
      const saved = await read(saleId);
      if (!saved.handoff) fail('The v2 Inventory handoff adapter is required for completion.', 503);
      return saved.sale;
    },
    financialEvents: async (after = 0) => ({ events: [], nextCursor: after, hasMore: false, startAt: '2026-01-01T00:00:00.000Z' }),
    admitSale: (saleId, attachment) => update(saleId, saved => {
      const seal = saved.commerce;
      if (attachment?.contract !== 'opentin.checkout-attachment' || attachment.version !== 2 || attachment.state !== 'attached_reserved'
          || attachment.proofId !== `checkout:${saleId}:attach` || attachment.commerceManifestHash !== commerceHash(seal)
          || ['saleId','origin','authority','commerceInstanceId','environment','stockManifestHash','reservationProofId','localOrderId','wooOrderId']
            .some(key => stable(attachment[key]) !== stable(seal[key]))
          || stable(attachment.lines) !== stable(seal.lines.map(({saleLineId,localOrderItemId,wooOrderItemId}) => ({saleLineId,localOrderItemId,wooOrderItemId})))
          || saved.attachment && stable(saved.attachment) !== stable(attachment)) fail('The attachment does not match this local test order.', 409);
      saved.attachment = attachment;
      if (saved.sale.method !== 'card') return settle(saved);
      if (!saved.paidAt) saved.sale.paymentUrl = `${origin}/_local-checkout/${saleId}`;
      return saved.sale;
    }),
    paymentEvidence: async saleId => receipt(await read(saleId)),
    settleTestPayment: saleId => update(saleId, settle),
    completeCommerce: (saleId, handoff) => update(saleId, saved => {
      const evidence = receipt(saved);
      if (handoff?.contract !== 'opentin.checkout-handoff' || handoff.version !== 1 || handoff.state !== 'completed'
          || handoff.proofId !== `checkout:${saleId}:handoff` || handoff.saleId !== saleId
          || handoff.wooOrderId !== saved.sale.orderId || handoff.localOrderId !== saved.commerce.localOrderId
          || handoff.commerceManifestHash !== commerceHash(saved.commerce) || handoff.paymentReceiptId !== evidence.receiptId
          || !handoff.pickId || !handoff.fulfillmentId || saved.handoff && stable(saved.handoff) !== stable(handoff)) fail('An exact completed Inventory handoff proof is required.', 409);
      saved.handoff = handoff; saved.sale.fulfillmentStatus = 'completed';
      return saved.sale;
    })
  };
}
