import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { mkdirSync, chmodSync, readFileSync, writeFileSync, renameSync, lstatSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { fail } from "./ledger.mjs";
export const defaultStoreUrl = "https://opentin.ca";
const prefix = "/wp-json/wc/v3/minute-book";
const maxResponseBytes = 2 * 1024 * 1024;
const privateAddresses = new BlockList();
const privateIPv6 = new BlockList();
for (const [address, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3]]) privateAddresses.addSubnet(address, bits, "ipv4");
for (const [address, bits] of [["::", 128], ["::1", 128], ["::ffff:0:0", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64], ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]]) privateIPv6.addSubnet(address, bits, "ipv6");
const globalIPv6 = new BlockList();
globalIPv6.addSubnet("2000::", 3, "ipv6");
export function validateStoreUrl(value = defaultStoreUrl) {
  let url;
  try {
    url = new URL(value);
  } catch {
    fail("Enter a valid HTTPS store address.");
  }
  if (typeof value !== "string" || value.length > 500 || url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.port && url.port !== "443") fail("Use an HTTPS store address without credentials, query, fragment, or a custom port.");
  const host = url.hostname;
  if (isIP(host.replace(/^\[|\]$/g, "")) || !host.includes(".") || host.endsWith(".") || !/^[a-z0-9.-]+$/i.test(host) || /(^|\.)(localhost|local|internal|test|invalid|onion|example)$/.test(host) || host.split(".").some(part => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part))) fail("Use a public store hostname.");
  if (/%2f|%5c|%00/i.test(url.pathname)) fail("Store address contains an unsupported path.");
  return url.origin + url.pathname.replace(/\/+$/, "");
}
function publicAddress(address) {
  const family = isIP(address);
  return family === 4 ? !privateAddresses.check(address, "ipv4") : family === 6 && globalIPv6.check(address, "ipv6") && !privateIPv6.check(address, "ipv6");
}
const remoteMessages = {
  invalid_request: "WooCommerce rejected these sale details. Review them and try again.",
  unsupported_product: "This product cannot be sold through Minute Book.",
  bucket_required: "Choose an inventory bucket for every product.",
  stock_shortage: "Stock changed. Refresh inventory and prepare a new quote.",
  quote_expired: "This quote expired. Prepare a new quote.",
  quote_changed: "Prices or tax changed. Review a new quote before selling.",
  not_ready: "The store bridge or inventory system is not ready.",
  sale_conflict: "The sale ID already has different details. Reconcile the existing sale.",
  sale_busy: "This sale is still being processed. Retry the same sale.",
  needs_attention: "The store sale needs reconciliation before another attempt.",
  unpaid: "Payment has not been confirmed by WooCommerce.",
  immutable_conflict: "The store order changed. Reconcile it before inventory completion.",
  inventory_failure: "Inventory could not be completed. Reconcile and retry the existing sale."
};
export function wooError(message, {
  status = 502,
  code = "network_failure",
  remoteStatus = 0
} = {}) {
  return Object.assign(new Error(message), {
    status,
    code,
    remoteStatus
  });
}
function responseError(status, body) {
  const code = typeof body?.code === "string" && body.code.startsWith("opentin_mb_") ? body.code.slice(11) : "";
  if (remoteMessages[code]) return wooError(remoteMessages[code], {
    status: status >= 400 && status < 500 ? status : 502,
    code,
    remoteStatus: status
  });
  if (status === 401 || status === 403) return wooError("WooCommerce rejected the connection. Check the saved key and its permissions.", {
    code: "credentials_rejected",
    remoteStatus: status
  });
  if (status === 404) return wooError("The store bridge or sale was not found. Check the installed bridge.", {
    status: 404,
    code: "not_found",
    remoteStatus: 404
  });
  return wooError("WooCommerce could not complete this request. Retry the same action after checking the store.", {
    remoteStatus: status
  });
}
export async function secureWooRequest(settings, {
  path,
  method = "GET",
  body
}, {
  lookup = dnsLookup,
  request = httpsRequest,
  timeoutMs = 10000
} = {}) {
  const storeUrl = validateStoreUrl(settings.storeUrl);
  const reporting = method === 'GET' && /^\/wp-json\/wc\/v3\/orders(?:\/[1-9]\d{0,14}\/refunds)?\?page=[1-9]\d{0,2}&per_page=100&orderby=id&order=asc$/.test(path);
  const route = typeof path === "string" && path.startsWith(prefix + "/") ? path.slice(prefix.length) : "";
  const feed = route.match(/^\/financial-events\?after=(0|[1-9]\d{0,15})&per_page=100$/);
  const checkout = route.startsWith('/commerce-v2/') ? route.slice('/commerce-v2'.length) : '';
  const saleUuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
  const checkoutAllowed = method === 'GET'
    ? /^\/(?:status|catalogue\?page=[1-9]\d{0,2}&per_page=100)$/.test(checkout)
      || new RegExp('^/sales/' + saleUuid + '(?:/payment-evidence)?$').test(checkout)
    : method === 'POST' && (/^\/(?:quote|prepare)$/.test(checkout)
      || new RegExp('^/sales/' + saleUuid + '/(?:admit|complete|cancel)$').test(checkout));
  const allowed = method === "GET"
    ? /^\/(?:status|catalogue\?page=[1-9]\d{0,2}&per_page=100|sales\/[0-9a-f-]{36}|records\/receiving\/[1-9]\d{0,14})$/.test(route)
      || (feed && Number.isSafeInteger(Number(feed[1])))
    : method === "POST" && /^\/(?:quote|sales(?:\/[0-9a-f-]{36}\/complete)?)$/.test(route);
  if (!(allowed || checkoutAllowed || reporting) || route !== route.trim()) fail("Unsupported store request.");
  const url = new URL(storeUrl + path);
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(wooError("The store did not respond in time. Retry the same action.", {
        code: "timeout"
      }));
    }, timeoutMs);
  });
  try {
    const operation = (async () => {
      const addresses = await lookup(url.hostname, {
        all: true,
        verbatim: true
      });
      controller.signal.throwIfAborted();
      if (!addresses.length || addresses.some(entry => !publicAddress(entry.address))) throw wooError("Store address must resolve only to public IP addresses.", {
        status: 400,
        code: "unsafe_address"
      });
      const pinned = addresses[0];
      const encoded = body === undefined ? undefined : JSON.stringify(body);
      if (encoded && Buffer.byteLength(encoded) > 65536) fail("Store request is too large.");
      return new Promise((resolve, reject) => {
        const headers = {
          Accept: "application/json",
          Authorization: "Basic " + Buffer.from(settings.consumerKey + ":" + settings.consumerSecret).toString("base64"),
          "User-Agent": "OpenTin-Minute-Book/0.1"
        };
        if (encoded !== undefined) {
          headers["Content-Type"] = "application/json";
          headers["Content-Length"] = Buffer.byteLength(encoded);
        }
        const req = request(url, {
          method,
          headers,
          signal: controller.signal,
          agent: false,
          lookup: (_hostname, options, callback) => options?.all ? callback(null, [pinned]) : callback(null, pinned.address, pinned.family)
        }, response => {
          const status = response.statusCode;
          if (status >= 300 && status < 400) {
            response.resume();
            reject(wooError("Store redirects are not permitted. Save its canonical HTTPS address.", {
              code: "redirect"
            }));
            return;
          }
          if (!/^application\/(?:json|[a-z0-9.+-]+\+json)(?:;|$)/i.test(response.headers["content-type"] || "") || Number(response.headers["content-length"] || 0) > maxResponseBytes) {
            response.destroy();
            reject(wooError("The store returned an unsupported or oversized response.", {
              code: "invalid_response"
            }));
            return;
          }
          const chunks = [];
          let size = 0;
          response.on("data", chunk => {
            size += chunk.length;
            if (size > maxResponseBytes) {
              response.destroy();
              reject(wooError("The store response exceeded the size limit.", {
                code: "invalid_response"
              }));
            } else chunks.push(chunk);
          });
          response.on("error", () => reject(wooError("The store response was interrupted. Retry the same action.")));
          response.on("end", () => {
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
              if (status < 200 || status >= 300) reject(responseError(status, parsed));
              else if (reporting) {
                const total=response.headers['x-wp-total'],pages=response.headers['x-wp-totalpages'];
                if(!/^\d{1,8}$/.test(total||'')||!/^\d{1,5}$/.test(pages||''))
                  reject(wooError('Sales reporting returned invalid pagination headers.',{code:'invalid_response'}));
                else resolve({items:parsed,total:Number(total),totalPages:Number(pages)});
              } else resolve(parsed);
            } catch {
              reject(wooError("The store returned invalid JSON.", {
                code: "invalid_response"
              }));
            }
          });
        });
        req.on("error", () => reject(wooError("The store connection failed. Check the address and retry the same action.")));
        req.end(encoded);
      });
    })();
    return await Promise.race([operation, timeout]);
  } catch (error) {
    if (error.status && ["unsafe_address", "invalid_response", "redirect", "timeout", "network_failure", "credentials_rejected", "not_found", ...Object.keys(remoteMessages)].includes(error.code)) throw error;
    throw wooError("The store connection failed. Check the address and retry the same action.");
  } finally {
    clearTimeout(timer);
  }
}
function object(value) {
  return value && typeof value === "object" && !Array.isArray(value);
}
function bounded(value, max = 200) {
  return typeof value === "string" && value.length <= max && !/[\u0000-\u0008\u000b-\u001f\u007f]/u.test(value);
}
function integer(value, max = 100000000) {
  return Number.isSafeInteger(value) && value >= 0 && value <= max;
}
function validId(value) {
  return typeof value === "string" && /^[1-9]\d{0,14}$/.test(value);
}
function validTime(value) {
  return bounded(value, 40) && Number.isFinite(Date.parse(value));
}
function refundDate(value) {
  return validTime(value) && /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value) && new Date(value.slice(0, 10) + "T00:00:00Z").toISOString().slice(0, 10) === value.slice(0, 10);
}
function requireShape(condition) {
  if (!condition) throw wooError("The store bridge returned an unsupported response. Check its version before continuing.", {
    code: "invalid_response"
  });
}
const checkoutUuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
const checkoutId = value => validId(value) && Number(value) <= 2147483647;
const exactKeys = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value,key));
const nativeText = (value, maximum) => typeof value === 'string' && Array.from(value).length <= maximum && !/[\uD800-\uDFFF]/u.test(value);
const environment = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(value);
function validateCommerceBridgeStatus(value) {
  requireShape(object(value) && value.version === '0.2.0' && value.checkoutContractVersion === 2 && value.stockMode === 'external_fastapi'
    && value.currency === 'CAD' && /^[A-Z]{2}$/.test(value.storeCountry) && value.taxBasis === 'store_base_address'
    && object(value.wooPayments) && typeof value.wooPayments.enabled === 'boolean' && typeof value.wooPayments.testMode === 'boolean'
    && (value.wooPayments.testMode ? ['test','local_test','development','local','staging'].includes(value.environment) : value.environment === 'production')
    && object(value.inventory) && value.inventory.authority === 'opentin-fastapi' && typeof value.inventory.ready === 'boolean'
    && value.inventory.selectionMode === 'location' && typeof value.inventory.mappingRequired === 'boolean'
    && object(value.capabilities) && ['catalogue','quote','createSales','completeSales'].every(key => typeof value.capabilities[key] === 'boolean')
    && exactKeys(value.authority,['system','instanceId','generation']) && value.authority.system === 'opentin-fastapi'
    && checkoutUuid(value.authority.instanceId) && integer(value.authority.generation,2147483647) && value.authority.generation > 0
    && checkoutUuid(value.commerceInstanceId) && environment(value.environment) && bounded(value.paymentAccountId,120) && value.paymentAccountId.length > 0);
  return { bridgeVersion:value.version, checkoutContractVersion:2, stockMode:value.stockMode, currency:value.currency,
    storeCountry:value.storeCountry,taxBasis:value.taxBasis,wooPayments:{enabled:value.wooPayments.enabled,testMode:value.wooPayments.testMode},
    inventory:{authority:'opentin-fastapi',ready:value.inventory.ready,selectionMode:'location',mappingRequired:value.inventory.mappingRequired},
    capabilities:{...Object.fromEntries(['catalogue','quote','createSales','completeSales','receivingReferences','financialEvents'].map(key=>[key,value.capabilities[key]===true])),...(value.capabilities.cancelSales===true?{cancelSales:true}:{})},
    authority:structuredClone(value.authority),commerceInstanceId:value.commerceInstanceId,environment:value.environment,paymentAccountId:value.paymentAccountId };
}
function validatePreparedCommerce(value, request, reservation, sale, health) {
  const keys = ['contract','version','stockMode','origin','saleId','authority','commerceInstanceId','environment','stockManifestHash',
    'reservationProofId','localOrderId','wooOrderId','createdVia','paymentMethod','paymentMode','currency','totals','taxContext','lines',
    'taxLines','shippingLines','feeLines','couponLines','tenderMethod','quoteFingerprint'];
  requireShape(exactKeys(value,keys) && value.contract === 'opentin.checkout-commerce' && value.version === 2
    && value.stockMode === 'external_fastapi' && value.origin === 'counter' && value.createdVia === 'opentin-minute-book'
    && health.checkoutContractVersion === 2 && value.commerceInstanceId === health.commerceInstanceId && value.environment === health.environment
    && value.paymentMode === (health.wooPayments.testMode ? 'test' : 'prod') && value.currency === 'CAD'
    && ['cash','etransfer','card'].includes(request.method) && value.tenderMethod === request.method && sale.method === request.method
    && value.paymentMethod === {cash:'opentin_mb_cash',etransfer:'opentin_mb_etransfer',card:'woocommerce_payments'}[request.method]
    && value.saleId === request.saleId && value.saleId === sale.saleId && checkoutUuid(value.saleId)
    && value.wooOrderId === sale.orderId && checkoutId(value.wooOrderId) && checkoutId(value.localOrderId)
    && typeof value.stockManifestHash === 'string' && /^[0-9a-f]{64}$/.test(value.stockManifestHash)
    && value.quoteFingerprint === request.quoteFingerprint && /^[0-9a-f]{64}$/.test(value.quoteFingerprint)
    && value.reservationProofId === `checkout:${value.saleId}:reserve` && value.reservationProofId === reservation.proofId
    && ['saleId','origin','commerceInstanceId','environment','stockManifestHash','localOrderId'].every(key=>value[key]===reservation[key])
    && exactKeys(value.authority,['system','instanceId','generation'])
    && ['system','instanceId','generation'].every(key=>value.authority[key]===reservation.authority?.[key] && value.authority[key]===health.authority[key]));
  const totals = ['subtotalCents','discountCents','discountTaxCents','shippingCents','shippingTaxCents','cartTaxCents','taxCents','feeCents','totalCents','roundingAdjustmentCents'];
  requireShape(exactKeys(value.totals,totals) && totals.filter(key=>key!=='roundingAdjustmentCents').every(key=>integer(value.totals[key]))
    && ['subtotalCents','taxCents','totalCents','roundingAdjustmentCents'].every(key=>value.totals[key]===sale[key])
    && value.totals.cartTaxCents === sale.taxCents && ['discountCents','discountTaxCents','shippingCents','shippingTaxCents','feeCents'].every(key=>value.totals[key]===0)
    && exactKeys(value.taxContext,['basis','pricesIncludeTax','roundAtSubtotal','taxableLocation','billingJurisdiction','shippingJurisdiction'])
    && value.taxContext.basis === 'store_base_address' && typeof value.taxContext.pricesIncludeTax === 'boolean' && typeof value.taxContext.roundAtSubtotal === 'boolean');
  for (const key of ['taxableLocation','billingJurisdiction','shippingJurisdiction']) {
    const location=value.taxContext[key];
    requireShape(exactKeys(location,['country','state','postcode','city']) && nativeText(location.country,2)
      && nativeText(location.state,80) && nativeText(location.postcode,40) && nativeText(location.city,120));
  }
  requireShape(value.taxContext.taxableLocation.country === health.storeCountry && Array.isArray(value.lines) && value.lines.length > 0 && value.lines.length <= 100
    && Array.isArray(reservation.lines) && value.lines.length === reservation.lines.length
    && ['shippingLines','feeLines','couponLines'].every(key=>Array.isArray(value[key]) && value[key].length===0)
    && Array.isArray(value.taxLines) && value.taxLines.length <= 100);
  const ids = new Set(), rateIds = new Set();
  const nativeId = id => { requireShape(checkoutId(id) && !ids.has(id)); ids.add(id); };
  const decimal = amount => typeof amount === 'string' && /^(0|[1-9][0-9]{0,6})\.[0-9]{6}$/.test(amount) && Number(amount) <= 1000000;
  for (const line of value.taxLines) {
    requireShape(exactKeys(line,['wooOrderItemId','rateId','tax','shippingTax']) && checkoutId(line.rateId)
      && !rateIds.has(line.rateId) && decimal(line.tax) && decimal(line.shippingTax));
    nativeId(line.wooOrderItemId); rateIds.add(line.rateId);
  }
  let rateCount=0;
  const saleLines=new Set(),localLines=new Set();
  for (const line of value.lines) {
    requireShape(exactKeys(line,['saleLineId','localOrderItemId','wooOrderItemId','wooProductId','wooVariationId','wooStockOwnerId','quantity','taxClass','subtotalCents','totalCents','subtotalTaxCents','taxCents','taxes'])
      && typeof line.saleLineId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(line.saleLineId)
      && !saleLines.has(line.saleLineId) && checkoutId(line.localOrderItemId) && !localLines.has(line.localOrderItemId)
      && checkoutId(line.wooProductId) && (line.wooVariationId === null || checkoutId(line.wooVariationId)) && checkoutId(line.wooStockOwnerId)
      && integer(line.quantity,1000) && line.quantity > 0 && nativeText(line.taxClass,200)
      && ['subtotalCents','totalCents','subtotalTaxCents','taxCents'].every(key=>integer(line[key])) && line.subtotalCents === line.totalCents
      && exactKeys(line.taxes,['subtotal','total']));
    nativeId(line.wooOrderItemId); saleLines.add(line.saleLineId); localLines.add(line.localOrderItemId);
    const accepted=reservation.lines.find(binding=>binding.saleLineId===line.saleLineId);
    requireShape(accepted && ['localOrderItemId','wooProductId','wooVariationId','wooStockOwnerId','quantity'].every(key=>line[key]===accepted[key]));
    for (const rates of [line.taxes.subtotal,line.taxes.total]) {
      requireShape(Array.isArray(rates) && rates.length <= 100);rateCount+=rates.length;
      const seen=new Set();
      for (const rate of rates) {
        requireShape(exactKeys(rate,['rateId','amount']) && rateIds.has(rate.rateId) && !seen.has(rate.rateId) && decimal(rate.amount)); seen.add(rate.rateId);
      }
    }
  }
  requireShape(rateCount<=400);
  return structuredClone(value);
}
function validatePaymentEvidence(value, sale, health) {
  const common=['kind','receiptId','wooOrderId','currency','amountCents','paidAt','paymentStatus','paymentVerified','refundedCents','refunds'];
  const extra = value?.kind === 'recorded_cash' ? ['recordedMethod','cashReceivedCents','changeCents']
    : value?.kind === 'recorded_etransfer' ? ['recordedMethod','reference'] : value?.kind === 'woopayments_captured'
      ? ['adapterVersion','intentId','transactionId','chargeIntentId','intentStatus','requestedAmountCents','capturedAmountCents','chargeId','chargeCurrency',
        'chargeCaptured','chargePaid','chargeStatus','initialRefundAmountCents','initialRefunded','initialRefunds','modeContext','frozenMode','observedMode','frozenEnvironment','currentEnvironment'] : null;
  requireShape(extra && exactKeys(value,[...common,...extra]) && typeof value.receiptId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(value.receiptId)
    && checkoutId(value.wooOrderId) && value.wooOrderId === sale.orderId && value.currency === 'CAD' && integer(value.amountCents) && value.amountCents > 0
    && value.amountCents === sale.totalCents && refundDate(value.paidAt) && value.paymentStatus === 'paid' && value.paymentVerified === true
    && value.refundedCents === 0 && Array.isArray(value.refunds) && value.refunds.length === 0
    && sale.paymentStatus === 'paid' && sale.paymentVerified && sale.refundedCents === 0 && sale.refunds.length === 0);
  if (value.kind === 'recorded_cash') {
    requireShape(sale.method === 'cash' && value.recordedMethod === 'cash' && integer(value.cashReceivedCents) && integer(value.changeCents)
      && value.cashReceivedCents-value.changeCents === value.amountCents);
  } else if (value.kind === 'recorded_etransfer') {
    requireShape(sale.method === 'etransfer' && value.recordedMethod === 'etransfer' && bounded(value.reference,120) && value.reference.trim()
      && value.reference === sale.reference);
  } else {
    requireShape(sale.method === 'card' && health.checkoutContractVersion === 2 && value.adapterVersion === 'woopayments-11.3.0'
      && ['intentId','transactionId','chargeIntentId','chargeId'].every(key=>bounded(value[key],120) && value[key].length > 0)
      && value.intentId === value.transactionId && value.intentId === value.chargeIntentId && value.intentStatus === 'succeeded'
      && value.requestedAmountCents === value.amountCents && value.capturedAmountCents === value.amountCents
      && value.chargeCurrency === 'CAD' && value.chargeCaptured === true && value.chargePaid === true && value.chargeStatus === 'succeeded'
      && value.initialRefundAmountCents === 0 && value.initialRefunded === false && Array.isArray(value.initialRefunds) && value.initialRefunds.length === 0
      && exactKeys(value.modeContext,['siteId','accountId','mode','authenticated']) && value.modeContext.authenticated === true
      && value.modeContext.siteId === health.commerceInstanceId && value.modeContext.accountId === health.paymentAccountId
      && value.modeContext.mode === (health.wooPayments.testMode ? 'test' : 'prod')
      && value.frozenMode === value.modeContext.mode && value.observedMode === value.frozenMode
      && value.frozenEnvironment === health.environment && value.currentEnvironment === value.frozenEnvironment
      && (value.frozenMode !== 'test' || ['test','local_test','development','local','staging'].includes(value.frozenEnvironment)));
  }
  return structuredClone(value);
}
export function validateBridgeStatus(value) {
  const version2 = value?.contractVersion === 2;
  requireShape(object(value) && (version2 ? /^0\.[12]\.\d+$/.test(value.version) : /^0\.1\.\d+$/.test(value.version)) && value.currency === "CAD" && /^[A-Z]{2}$/.test(value.storeCountry) && value.taxBasis === "store_base_address" && object(value.wooPayments) && typeof value.wooPayments.enabled === "boolean" && typeof value.wooPayments.testMode === "boolean" && object(value.inventory) && ["opentin-inventory-preview", ...(version2 ? ["opentin-inventory-os"] : []), "unavailable", "conflict"].includes(value.inventory.authority) && typeof value.inventory.ready === "boolean" && object(value.capabilities) && ["catalogue", "quote", "createSales", "completeSales"].every(key => typeof value.capabilities[key] === "boolean"));
  const selectionMode = value.inventory.selectionMode || "bucket";
  requireShape(["bucket", "location"].includes(selectionMode) && (value.inventory.authority !== "opentin-inventory-os" || version2 && selectionMode === "location"));
  requireShape(!["conflict", "unavailable"].includes(value.inventory.authority) || !value.inventory.ready && !value.capabilities.createSales && !value.capabilities.completeSales);
  return {
    bridgeVersion: value.version, contractVersion: version2 ? 2 : 1,
    currency: value.currency, storeCountry: value.storeCountry, taxBasis: value.taxBasis,
    wooPayments: { enabled: value.wooPayments.enabled, testMode: value.wooPayments.testMode },
    inventory: { authority: value.inventory.authority, ready: value.inventory.ready, selectionMode, mappingRequired: Boolean(value.inventory.mappingRequired) },
    capabilities: Object.fromEntries(["catalogue", "quote", "createSales", "completeSales", "receivingReferences", "financialEvents"].map(key => [key, value.capabilities[key] === true])),
  };
}
function selection(item) {
  const location = validId(item.locationId);
  const bucket = ["real", "fake"].includes(item.bucket);
  requireShape(location !== bucket && (location ? item.bucket === undefined : item.locationId === undefined));
  if (location) {
    requireShape(item.locationName === undefined || bounded(item.locationName));
    return { locationId: item.locationId, ...(item.locationName ? { locationName: item.locationName } : {}) };
  }
  return { bucket: item.bucket };
}
function product(value, allowUnlocated = false) {
  requireShape(object(value) && validId(value.id) && bounded(value.name) && value.name.trim() && bounded(value.sku, 100) && integer(value.priceCents) && integer(value.stock, 1000000000) && bounded(value.category, 200) && (validId(value.stockOwnerId) || value.supported === false && value.stockOwnerId === "0") && typeof value.bucketInitialized === "boolean" && bounded(value.type, 30) && integer(value.realAvailable, 1000000000) && integer(value.fakeAvailable, 1000000000) && typeof value.supported === "boolean" && bounded(value.disabledReason, 300));
  const selectionMode = value.selectionMode || "bucket";
  requireShape(["bucket", "location"].includes(selectionMode));
  let locations = [];
  if (selectionMode === "location") {
    requireShape(Array.isArray(value.locations) && value.locations.length <= 100);
    locations = value.locations.map(location => {
      requireShape(object(location) && validId(location.id) && bounded(location.name) && bounded(location.warehouse) && integer(location.available, 1000000000));
      return { id: location.id, name: location.name, warehouse: location.warehouse, available: location.available };
    });
    requireShape(new Set(locations.map(location => location.id)).size === locations.length && (allowUnlocated || !value.supported || locations.length > 0));
  }
  return { ...Object.fromEntries(["id", "name", "sku", "priceCents", "stock", "category", "stockOwnerId", "bucketInitialized", "type", "realAvailable", "fakeAvailable", "supported", "disabledReason"].map(key => [key, value[key]])), selectionMode, locations };
}
function lines(value) {
  requireShape(Array.isArray(value) && value.length > 0 && value.length <= 100);
  const items = value.map(item => {
    requireShape(object(item) && validId(item.productId) && validId(item.stockOwnerId) && bounded(item.name) && bounded(item.sku, 100) && Number.isInteger(item.quantity) && item.quantity > 0 && item.quantity <= 1000 && ["unitPriceCents", "lineSubtotalCents", "lineTaxCents", "lineTotalCents"].every(key => integer(item[key])) && item.lineTotalCents === item.lineSubtotalCents + item.lineTaxCents);
    return { ...Object.fromEntries(["productId", "name", "sku", "quantity", "stockOwnerId", "unitPriceCents", "lineSubtotalCents", "lineTaxCents", "lineTotalCents"].map(key => [key, item[key]])), ...selection(item) };
  });
  requireShape(new Set(items.map(item => item.productId + ":" + (item.locationId ? "location:" + item.locationId : item.bucket))).size === items.length);
  return items;
}
function totals(value, items) {
  const adjustment = value.roundingAdjustmentCents ?? 0;
  requireShape(value.currency === "CAD" && ["subtotalCents", "taxCents", "totalCents"].every(key => integer(value[key])) && value.totalCents > 0 && value.totalCents === value.subtotalCents + value.taxCents && Number.isSafeInteger(adjustment) && Math.abs(adjustment) <= items.length && items.reduce((sum, item) => sum + item.lineTotalCents, 0) + adjustment === value.totalCents && Math.abs(items.reduce((sum, item) => sum + item.lineSubtotalCents, 0) - value.subtotalCents) <= items.length && Math.abs(items.reduce((sum, item) => sum + item.lineTaxCents, 0) - value.taxCents) <= items.length);
  return {
    currency: value.currency,
    subtotalCents: value.subtotalCents,
    taxCents: value.taxCents,
    totalCents: value.totalCents,
    roundingAdjustmentCents: adjustment
  };
}
export function validateQuote(value) {
  requireShape(object(value) && bounded(value.quoteFingerprint, 128) && /^[a-z0-9_-]{16,128}$/i.test(value.quoteFingerprint) && validTime(value.expiresAt) && validTime(value.asOf) && value.taxBasis === "store_base_address");
  const items = lines(value.items);
  return {
    ...totals(value, items),
    quoteFingerprint: value.quoteFingerprint,
    expiresAt: value.expiresAt,
    asOf: value.asOf,
    taxBasis: value.taxBasis,
    items
  };
}
export function validateSale(value, storeUrl) {
  requireShape(object(value) && /^[0-9a-f-]{36}$/i.test(value.saleId) && validId(value.orderId) && bounded(value.orderNumber, 100) && ["cash", "etransfer", "card"].includes(value.method) && ["pending", "paid", "cancelled", "partially_refunded", "refunded", "needs_attention"].includes(value.paymentStatus) && ["unallocated", "reserved", "picked", "completed", "needs_attention"].includes(value.fulfillmentStatus) && validTime(value.createdAt) && bounded(value.reference, 120) && bounded(value.lastError, 1000));
  const items = lines(value.items);
  requireShape(typeof value.paymentVerified === "boolean" && integer(value.refundedCents) && Array.isArray(value.refunds) && value.refunds.length <= 1000);
  const refunds = value.refunds.map(refund => {
    requireShape(object(refund) && validId(refund.id) && refund.id !== value.orderId && integer(refund.amountCents) && refund.amountCents > 0 && refundDate(refund.date) && bounded(refund.reason, 1000) && Array.from(refund.reason).length <= 500);
    return {
      id: refund.id,
      amountCents: refund.amountCents,
      date: refund.date,
      reason: refund.reason
    };
  });
  requireShape(new Set(refunds.map(refund => refund.id)).size === refunds.length && refunds.reduce((sum, refund) => sum + refund.amountCents, 0) === value.refundedCents && value.refundedCents <= value.totalCents && (value.paymentStatus !== "pending" || !value.paymentVerified) && (value.paymentStatus !== "paid" || value.paymentVerified) && (!["pending", "paid", "cancelled"].includes(value.paymentStatus) || value.refundedCents === 0) && (value.paymentStatus !== "refunded" || value.paymentVerified && value.refundedCents === value.totalCents) && (value.paymentStatus !== "partially_refunded" || value.paymentVerified && value.refundedCents > 0 && value.refundedCents < value.totalCents));
  let paymentUrl = null;
  if (value.paymentUrl !== null && value.paymentUrl !== "") {
    requireShape(bounded(value.paymentUrl, 2000) && value.method === "card" && value.paymentStatus === "pending" && !value.paymentVerified && value.refundedCents === 0 && value.fulfillmentStatus === "reserved");
    let url;
    try {
      url = new URL(value.paymentUrl);
    } catch {
      requireShape(false);
    }
    requireShape(url.origin === new URL(storeUrl).origin && url.protocol === "https:" && !url.username && !url.password && !url.hash && new RegExp("/order-pay/" + value.orderId + "/?$").test(url.pathname));
    const params = url.searchParams;
    requireShape(params.getAll("key").length === 1 && /^[a-zA-Z0-9_-]{1,200}$/.test(params.get("key")) &&
      [...params.keys()].every(key => key === "key" || key === "pay_for_order") &&
      (params.getAll("pay_for_order").length === 0 || params.getAll("pay_for_order").length === 1 && params.get("pay_for_order") === "true"));
    paymentUrl = url.href;
  }
  let orderAdminUrl = null;
  if (value.orderAdminUrl !== undefined && value.orderAdminUrl !== null && value.orderAdminUrl !== "") {
    requireShape(bounded(value.orderAdminUrl, 2000));
    let url;
    try {
      url = new URL(value.orderAdminUrl);
    } catch {
      requireShape(false);
    }
    const params = url.searchParams;
    const classic = url.pathname.endsWith("/wp-admin/post.php") && params.size === 2 && params.get("post") === value.orderId;
    const hpos = url.pathname.endsWith("/wp-admin/admin.php") && params.size === 3 && params.get("page") === "wc-orders" && params.get("id") === value.orderId;
    requireShape(url.origin === new URL(storeUrl).origin && url.protocol === "https:" && !url.username && !url.password && !url.hash && params.get("action") === "edit" && (classic || hpos));
    orderAdminUrl = url.href;
  }
  return {
    ...totals(value, items),
    saleId: value.saleId,
    orderId: value.orderId,
    orderNumber: value.orderNumber,
    method: value.method,
    paymentStatus: value.paymentStatus,
    paymentVerified: value.paymentVerified,
    refunds,
    refundedCents: value.refundedCents,
    fulfillmentStatus: value.fulfillmentStatus,
    createdAt: value.createdAt,
    reference: value.reference,
    paymentUrl,
    orderAdminUrl,
    items,
    lastError: value.lastError ? "The store reported that this sale needs attention. Review its WooCommerce order." : ""
  };
}
function validateSettings(body, previous) {
  if (!object(body) || Object.keys(body).some(key => !["storeUrl", "consumerKey", "consumerSecret"].includes(key))) fail("Send store address and WooCommerce key fields only.");
  const storeUrl = validateStoreUrl(body.storeUrl || previous.storeUrl || defaultStoreUrl);
  const sameStore = storeUrl === previous.storeUrl;
  const consumerKey = body.consumerKey || (sameStore ? previous.consumerKey : "");
  const consumerSecret = body.consumerSecret || (sameStore ? previous.consumerSecret : "");
  if (!/^ck_[a-f0-9]{40}$/.test(consumerKey || "") || !/^cs_[a-f0-9]{40}$/.test(consumerSecret || "")) fail("Enter a complete WooCommerce consumer key and consumer secret. Re-enter both when changing stores.");
  return {
    storeUrl,
    consumerKey,
    consumerSecret
  };
}
function settingsCipher(key) {
  if (typeof key !== "string" || !/^[A-Za-z0-9+/]{43}=$/.test(key) || Buffer.from(key, "base64").length !== 32 || Buffer.from(key, "base64").toString("base64") !== key) throw new Error("MINUTE_BOOK_SETTINGS_KEY must be a base64-encoded 32-byte key.");
  const encryptionKey = Buffer.from(key, "base64");
  const aad = Buffer.from("OpenTin Minute Book Woo settings v1");
  return {
    encrypt(settings) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", encryptionKey, iv);
      cipher.setAAD(aad);
      const ciphertext = Buffer.concat([cipher.update(JSON.stringify(settings), "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
    },
    decrypt(value) {
      try {
        const bytes = Buffer.from(value, "base64");
        if (bytes.length < 29 || bytes.length > 16384 || bytes.toString("base64") !== value) throw new Error();
        const decipher = createDecipheriv("aes-256-gcm", encryptionKey, bytes.subarray(0, 12));
        decipher.setAAD(aad);
        decipher.setAuthTag(bytes.subarray(12, 28));
        const result = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8"));
        if (object(result) && !result.consumerKey && !result.consumerSecret && Object.keys(result).length === 1) return {
          storeUrl: validateStoreUrl(result.storeUrl)
        };
        return validateSettings(result, {});
      } catch {
        throw new Error("Saved WooCommerce settings cannot be decrypted. Restore the matching settings key before starting this app.");
      }
    }
  };
}
export function reencryptWooSettings({
  encryptedSettings,
  sourceKey,
  destinationKey
}) {
  const source = settingsCipher(sourceKey);
  const destination = settingsCipher(destinationKey);
  return destination.encrypt(source.decrypt(encryptedSettings));
}
export async function createWooCommerce({
  settingsPath,
  settingsDatabase,
  settingsKey = process.env.MINUTE_BOOK_SETTINGS_KEY,
  enabled = true,
  reportingEnabled = false,
  commerceVersion = 1,
  transport = secureWooRequest
}) {
  if (![1,2].includes(commerceVersion)) fail('Choose a supported commerce connector version.');
  const commerceBase = commerceVersion === 2 ? '/commerce-v2' : '';
  const db = settingsDatabase;
  const emptyHealth = () => ({
    connected: false,
    lastCheckedAt: null,
    lastError: "",
    bridgeVersion: null,
    wooPayments: {
      enabled: false,
      testMode: null
    },
    capabilities: {
      catalogue: false,
      quote: false,
      createSales: false,
      completeSales: false
    },
    inventory: {
      authority: "unavailable",
      ready: false
    }
  });
  let fileState = {
    settings: {
      storeUrl: defaultStoreUrl
    },
    revision: randomUUID(),
    health: emptyHealth(),
    healthToken: ""
  };
  let fileWrites = Promise.resolve();
  const writeState = operation => {
    if (db) return db.transaction(operation);
    const result = fileWrites.then(operation);
    fileWrites = result.catch(() => {});
    return result;
  };
  const cipher = db ? settingsCipher(settingsKey) : null;
  if (db) {
    await db.transaction(async () => {
      await db.exec("CREATE TABLE IF NOT EXISTS woo_connection(id INTEGER PRIMARY KEY CHECK(id=1),encrypted_settings TEXT NOT NULL,revision TEXT NOT NULL,health_json TEXT NOT NULL,health_token TEXT NOT NULL DEFAULT '')");
      await db.prepare("INSERT INTO woo_connection(id,encrypted_settings,revision,health_json,health_token) VALUES(1,?,?,?,'') ON CONFLICT(id) DO NOTHING").run(cipher.encrypt(fileState.settings), fileState.revision, JSON.stringify(fileState.health));
    });
    await readState();
  } else {
    try {
      if (lstatSync(settingsPath).isSymbolicLink()) throw new Error("Unsafe settings path");
      const contents = readFileSync(settingsPath, "utf8");
      if (Buffer.byteLength(contents) > 8192) throw new Error("Settings too large");
      fileState.settings = validateSettings(JSON.parse(contents), {});
      chmodSync(settingsPath, 0o600);
    } catch (error) {
      if (error.code !== "ENOENT") fileState.health.lastError = "Saved connection settings could not be loaded. Re-enter the store credentials.";
    }
  }
  async function readState() {
    if (!db) return fileState;
    const row = await db.prepare("SELECT encrypted_settings,revision,health_json,health_token FROM woo_connection WHERE id=1").get();
    if (!row) throw new Error("Saved WooCommerce settings are unavailable.");
    return {
      settings: cipher.decrypt(row.encrypted_settings),
      revision: row.revision,
      health: JSON.parse(row.health_json),
      healthToken: row.health_token
    };
  }
  function changed() {
    return wooError("Connection settings changed during this request. Reconnect before continuing.", {
      status: 409,
      code: "settings_changed"
    });
  }
  async function getSettings() {
    const {
      settings,
      revision,
      health
    } = await readState();
    return {
      configured: enabled && Boolean(settings.consumerKey && settings.consumerSecret),
      storeUrl: settings.storeUrl,
      consumerKeyConfigured: Boolean(settings.consumerKey),
      consumerSecretConfigured: Boolean(settings.consumerSecret),
      ...health,
      integrationsEnabled: enabled,
      reportingEnabled,
      ...(!enabled ? { connected: false, lastError: "Live store connections are disabled in this workspace.", capabilities: emptyHealth().capabilities, inventory: emptyHealth().inventory } : {}),
      settingsRevision: revision
    };
  }
  async function saveSettings(body) {
    if (!enabled && !reportingEnabled) fail("Live store connections are disabled in this workspace.", 409);
    const save = async () => {
      const current = await readState();
      const next = validateSettings(body, current.settings);
      const revision = randomUUID(),
        health = emptyHealth();
      if (db) {
        await db.prepare("UPDATE woo_connection SET encrypted_settings=?,revision=?,health_json=?,health_token='' WHERE id=1").run(cipher.encrypt(next), revision, JSON.stringify(health));
      } else {
        const directory = dirname(settingsPath);
        mkdirSync(directory, {
          recursive: true,
          mode: 0o700
        });
        if (lstatSync(directory).isSymbolicLink()) fail("The connection settings directory must not be a symbolic link.");
        chmodSync(directory, 0o700);
        const temporary = settingsPath + "." + randomUUID() + ".tmp";
        try {
          writeFileSync(temporary, JSON.stringify(next) + "\n", {
            mode: 0o600,
            flag: "wx",
            flush: true
          });
          renameSync(temporary, settingsPath);
          chmodSync(settingsPath, 0o600);
        } finally {
          try {
            unlinkSync(temporary);
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
          }
        }
        fileState = {
          settings: next,
          revision,
          health,
          healthToken: ""
        };
      }
      return getSettings();
    };
    return writeState(save);
  }
  async function call(path, options = {}, expectedRevision) {
    if (!enabled) fail("Live store connections are disabled in this workspace.", 409);
    const {
      settings: sentSettings,
      revision: sentRevision
    } = await readState();
    if (expectedRevision !== undefined && sentRevision !== expectedRevision) throw changed();
    if (!sentSettings.consumerKey || !sentSettings.consumerSecret) fail("Save WooCommerce credentials before connecting.", 409);
    try {
      const result = await transport({
        ...sentSettings
      }, {
        path: prefix + commerceBase + path,
        ...options
      });
      if ((await readState()).revision !== sentRevision) throw changed();
      const serialized = JSON.stringify(result);
      requireShape(typeof serialized === "string" && (commerceVersion !== 2 || Buffer.byteLength(serialized) <= 65536)
        && ![sentSettings.consumerKey, sentSettings.consumerSecret, Buffer.from(sentSettings.consumerKey + ":" + sentSettings.consumerSecret).toString("base64")].some(secret => serialized.includes(secret)));
      return result;
    } catch (error) {
      if (error.status && (Object.hasOwn(remoteMessages, error.code) || ["network_failure", "timeout", "unsafe_address", "redirect", "invalid_response", "credentials_rejected", "not_found", "settings_changed"].includes(error.code))) throw error;
      throw wooError("The store connection failed. Check the address and retry the same action.");
    }
  }
  async function healthWrite(revision, token, patch, start = false) {
    const write = async () => {
      const current = await readState();
      if (current.revision !== revision) throw changed();
      if (!start && current.healthToken !== token) return;
      const health = {
        ...current.health,
        ...patch
      };
      if (db) await db.prepare("UPDATE woo_connection SET health_json=?,health_token=? WHERE id=1 AND revision=?").run(JSON.stringify(health), token, revision);else fileState = {
        ...current,
        health,
        healthToken: token
      };
    };
    return writeState(write);
  }
  async function salesPage(page,orderId,expectedRevision) {
    if(!reportingEnabled)fail('Sales reporting connections are disabled in this workspace.',409);
    requireShape(Number.isSafeInteger(page)&&page>=1&&page<=100
      &&(orderId===undefined||Number.isSafeInteger(orderId)&&orderId>0&&orderId<1e15));
    const {settings,revision}=await readState();
    if(expectedRevision!==undefined&&expectedRevision!==revision)throw changed();
    if(!settings.consumerKey||!settings.consumerSecret)fail('Save WooCommerce credentials before connecting.',409);
    try {
      const path='/wp-json/wc/v3/orders'+(orderId===undefined?'':`/${orderId}/refunds`)+`?page=${page}&per_page=100&orderby=id&order=asc`;
      const result=await transport({...settings},{path,method:'GET'});
      if((await readState()).revision!==revision)throw changed();
      const serialized=JSON.stringify(result);
      requireShape(typeof serialized==='string'&&Buffer.byteLength(serialized)<=maxResponseBytes
        &&![settings.consumerKey,settings.consumerSecret,Buffer.from(settings.consumerKey+':'+settings.consumerSecret).toString('base64')].some(secret=>serialized.includes(secret)));
      return result;
    }catch(error){
      if(error.code==='settings_changed')throw error;
      throw wooError('The read-only sales reporting request failed. Check the saved read permission and retry.');
    }
  }
  async function testConnection() {
    const {
      revision
    } = await readState();
    const token = randomUUID();
    await healthWrite(revision, token, {
      lastCheckedAt: new Date().toISOString()
    }, true);
    try {
      const result = await call("/status", {}, revision);
      const status = commerceVersion === 2 ? validateCommerceBridgeStatus(result) : validateBridgeStatus(result);
      await healthWrite(revision, token, {
        ...status,
        connected: true,
        lastError: ""
      });
    } catch (error) {
      if ((await readState()).revision === revision) await healthWrite(revision, token, {
        connected: false,
        lastError: error.message
      });
      throw error;
    }
    return getSettings();
  }
  async function catalogue() {
    const expectedRevision = (await readState()).revision;
    const products = [];
    let expectedTotal;
    let expectedPages;
    let asOf;
    const deadline = Date.now() + 30000;
    for (let page = 1; page <= (expectedPages || 1); page++) {
      if (Date.now() > deadline) throw wooError("Catalogue refresh timed out. The previous snapshot was retained.", {
        code: "timeout"
      });
      const data = await call("/catalogue?page=" + page + "&per_page=100", {}, expectedRevision);
      requireShape(object(data) && data.currency === "CAD" && data.page === page && data.perPage === 100 && integer(data.total, 10000) && integer(data.totalPages, 100) && validTime(data.asOf) && Array.isArray(data.products) && data.products.length <= 100 && data.totalPages === Math.max(1, Math.ceil(data.total / 100)));
      if (page === 1) {
        expectedTotal = data.total;
        expectedPages = data.totalPages;
        asOf = data.asOf;
      }
      requireShape(data.total === expectedTotal && data.totalPages === expectedPages);
      products.push(...data.products.map(value => product(value, commerceVersion === 2)));
    }
    requireShape(products.length === expectedTotal && new Set(products.map(item => item.id)).size === products.length);
    return {
      products,
      total: expectedTotal,
      currency: "CAD",
      asOf,
      lastRefreshedAt: new Date().toISOString()
    };
  }
  async function saleCall(path, options) {
    const {
      settings,
      revision
    } = await readState();
    return validateSale(await call(path, options, revision), settings.storeUrl);
  }
  const checkoutSalePath = saleId => {
    requireShape(checkoutUuid(saleId));
    return '/sales/' + saleId;
  };
  async function checkoutSaleCall(saleId, suffix = '', body) {
    const result = await saleCall(checkoutSalePath(saleId) + suffix, body === undefined ? undefined : {method:'POST',body});
    requireShape(result.saleId === saleId);
    return result;
  }
  const inventoryProofRequired = async () => fail('The Inventory checkout adapter and its exact v2 proof are required for this operation.',409);
  return {
    getSettings,
    salesPage,
    saveSettings,
    testConnection,
    catalogue,
    receiving: id => call("/records/receiving/" + encodeURIComponent(id)),
    financialEvents: (after = 0, revision) => call("/financial-events?after=" + encodeURIComponent(after) + "&per_page=100", {}, revision),
    quote: async body => validateQuote(await call("/quote", {
      method: "POST",
      body
    })),
    createSale: commerceVersion === 2 ? inventoryProofRequired : body => saleCall("/sales", {
      method: "POST",
      body
    }),
    getSale: commerceVersion === 2 ? saleId => checkoutSaleCall(saleId) : saleId => saleCall("/sales/" + saleId),
    completeSale: commerceVersion === 2 ? inventoryProofRequired : saleId => saleCall("/sales/" + saleId + "/complete", {
      method: "POST",
      body: {}
    }),
    ...(commerceVersion === 2 ? {
      prepareSale: async (request,reservation) => {
        const {settings,revision,health} = await readState();
        const result = await call('/prepare',{method:'POST',body:{request,reservation}},revision);
        requireShape(exactKeys(result,['sale','commerce']));
        const sale = validateSale(result.sale,settings.storeUrl);
        requireShape(sale.paymentStatus === 'pending' && !sale.paymentVerified && sale.paymentUrl === null);
        return {sale,commerce:validatePreparedCommerce(result.commerce,request,reservation,sale,health)};
      },
      admitSale: (saleId,attachment) => checkoutSaleCall(saleId,'/admit',{attachment}),
      cancelCommerceSale: async saleId => {
        const {settings,revision}=await readState();
        const result=await call(checkoutSalePath(saleId)+'/cancel',{method:'POST',body:{}},revision);
        requireShape(exactKeys(result,['cancellation','sale']));
        const sale=validateSale(result.sale,settings.storeUrl),proof=result.cancellation;
        requireShape(sale.saleId===saleId && sale.paymentStatus==='cancelled' && !sale.paymentVerified && sale.paymentUrl===null
          && exactKeys(proof,['contract','version','saleId','wooOrderId','commerceManifestHash','state','unpaidVerified','providerAttempted','intentId','transactionId'])
          && proof.contract==='opentin.checkout-cancellation' && proof.version===1 && proof.saleId===saleId && proof.wooOrderId===sale.orderId
          && /^[0-9a-f]{64}$/.test(proof.commerceManifestHash) && proof.state==='cancelled' && proof.unpaidVerified===true
          && proof.providerAttempted===false && proof.intentId===null && proof.transactionId===null);
        return {sale,cancellation:structuredClone(proof)};
      },
      paymentEvidence: async saleId => {
        const {settings,revision,health} = await readState();
        requireShape(health.checkoutContractVersion === 2);
        const path=checkoutSalePath(saleId);
        const sale=validateSale(await call(path,{},revision),settings.storeUrl);
        requireShape(sale.saleId === saleId);
        return validatePaymentEvidence(await call(path+'/payment-evidence',{},revision),sale,health);
      },
      completeCommerce: async (saleId,handoff) => {
        const sale=await checkoutSaleCall(saleId,'/complete',{handoff});
        requireShape(sale.fulfillmentStatus === 'completed');
        return sale;
      }
    } : {})
  };
}
