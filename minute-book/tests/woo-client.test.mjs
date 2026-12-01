import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, stat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { randomBytes, randomUUID } from "node:crypto";
import { openDatabase } from "../server/database.mjs";
import { createWooCommerce, reencryptWooSettings, secureWooRequest, validateStoreUrl, validateSale, validateQuote } from "../server/woocommerce.mjs";
const credentials = {
  storeUrl: "https://opentin.ca",
  consumerKey: "ck_" + "a".repeat(40),
  consumerSecret: "cs_" + "b".repeat(40)
};
const bridgeStatus = {
  version: "0.1.0",
  currency: "CAD",
  storeCountry: "CA",
  wooPayments: {
    enabled: true,
    testMode: true
  },
  inventory: {
    authority: "opentin-inventory-preview",
    ready: true
  },
  capabilities: {
    catalogue: true,
    quote: true,
    createSales: true,
    completeSales: true
  },
  taxBasis: "store_base_address"
};
async function settingsFile(t) {
  const directory = await mkdtemp(join(tmpdir(), "minute-book-woo-"));
  t.after(() => rm(directory, {
    recursive: true,
    force: true
  }));
  return join(directory, "private", "woocommerce.json");
}
function fakeHTTPS(data, {
  status = 200,
  headers = {}
} = {}, seen = []) {
  return (url, options, callback) => {
    const request = new EventEmitter();
    request.end = body => {
      seen.push({
        url: url.href,
        options,
        body
      });
      queueMicrotask(() => {
        const response = Readable.from([Buffer.from(typeof data === "string" ? data : JSON.stringify(data))]);
        response.statusCode = status;
        response.headers = {
          "content-type": "application/json",
          ...headers
        };
        callback(response);
      });
    };
    return request;
  };
}
const publicLookup = async () => [{
  address: "1.1.1.1",
  family: 4
}];
test('sales reporting reuses private credentials but cannot enable commerce writes',async t=>{
  const requests=[];
  const woo=await createWooCommerce({settingsPath:await settingsFile(t),enabled:false,reportingEnabled:true,
    transport:async(settings,request)=>{assert.equal(settings.consumerSecret,credentials.consumerSecret);requests.push(request);return {items:[],total:0,totalPages:0};}});
  await woo.saveSettings(credentials);
  const settings=await woo.getSettings();
  assert.equal(settings.integrationsEnabled,false);assert.equal(settings.connected,false);
  assert.equal(settings.reportingEnabled,true);
  assert.deepEqual(await woo.salesPage(1,undefined,settings.settingsRevision),{items:[],total:0,totalPages:0});
  assert.equal(requests[0].path,'/wp-json/wc/v3/orders?page=1&per_page=100&orderby=id&order=asc');
  assert.equal(requests[0].method,'GET');
  await woo.salesPage(2,12,settings.settingsRevision);
  assert.equal(requests[1].path,'/wp-json/wc/v3/orders/12/refunds?page=2&per_page=100&orderby=id&order=asc');
  await assert.rejects(()=>woo.quote({}),/disabled/);
  await assert.rejects(()=>woo.createSale({}),/disabled/);
  await assert.rejects(()=>woo.salesPage(0));
  await assert.rejects(()=>woo.salesPage(1,'../customers'));
  await assert.rejects(()=>woo.salesPage(1,undefined,'stale'),/changed/);
  assert.equal(requests.length,2);
});

test('secure reporting transport only permits GET orders/refunds and requires pagination headers',async()=>{
  const seen=[];
  const path='/wp-json/wc/v3/orders?page=1&per_page=100&orderby=id&order=asc';
  const result=await secureWooRequest(credentials,{path},{lookup:publicLookup,
    request:fakeHTTPS([{id:1}],{headers:{'x-wp-total':'1','x-wp-totalpages':'1'}},seen)});
  assert.deepEqual(result,{items:[{id:1}],total:1,totalPages:1});
  assert.equal(seen[0].options.method,'GET');
  assert.equal(seen[0].url.includes(credentials.consumerSecret),false);
  for(const bad of [{path,method:'POST'},{path:path.replace('orders?','customers?')},{path:path+'&consumer_key=leak'}])
    await assert.rejects(()=>secureWooRequest(credentials,bad,{lookup:publicLookup,request:fakeHTTPS([])}),/Unsupported/);
  await assert.rejects(()=>secureWooRequest(credentials,{path},{lookup:publicLookup,request:fakeHTTPS([])}),/invalid|pagination/i);
});

function salePayload(overrides = {}) {
  return {
    saleId: "11111111-1111-4111-8111-111111111111",
    orderId: "99",
    orderNumber: "99",
    currency: "CAD",
    subtotalCents: 1000,
    taxCents: 50,
    totalCents: 1050,
    method: "card",
    paymentStatus: "pending",
    paymentVerified: false,
    refunds: [],
    refundedCents: 0,
    fulfillmentStatus: "reserved",
    paymentUrl: "https://opentin.ca/checkout/order-pay/99/?key=synthetic",
    orderAdminUrl: "https://opentin.ca/wp-admin/admin.php?page=wc-orders&action=edit&id=99",
    reference: "",
    createdAt: "2026-10-06T22:00:00+00:00",
    lastError: "",
    items: [{
      productId: "11",
      name: "Test product",
      sku: "TEST",
      quantity: 1,
      bucket: "real",
      stockOwnerId: "11",
      unitPriceCents: 1000,
      lineSubtotalCents: 1000,
      lineTaxCents: 50,
      lineTotalCents: 1050
    }],
    ...overrides
  };
}
test("settings persist privately and every public result redacts credentials", async t => {
  const settingsPath = await settingsFile(t);
  const woo = await createWooCommerce({
    settingsPath,
    transport: async () => ({
      ...bridgeStatus,
      secretEcho: "untrusted extra field"
    })
  });
  assert.equal((await woo.getSettings()).configured, false);
  const saved = await woo.saveSettings(credentials);
  assert.equal(saved.configured, true);
  assert.equal(saved.consumerKeyConfigured, true);
  assert.equal((await stat(settingsPath)).mode & 0o777, 0o600);
  assert.equal((await stat(join(settingsPath, ".."))).mode & 0o777, 0o700);
  assert.equal(JSON.parse(await readFile(settingsPath, "utf8")).consumerSecret, credentials.consumerSecret);
  const connected = await woo.testConnection();
  assert.equal(connected.connected, true);
  assert.equal(connected.bridgeVersion, "0.1.0");
  for (const result of [saved, connected, await (await createWooCommerce({
    settingsPath
  })).getSettings()]) {
    assert.ok(!JSON.stringify(result).includes(credentials.consumerKey));
    assert.ok(!JSON.stringify(result).includes(credentials.consumerSecret));
    assert.ok(!Object.hasOwn(result, "secretEcho"));
  }
  assert.equal((await woo.saveSettings({
    storeUrl: credentials.storeUrl,
    consumerKey: "",
    consumerSecret: ""
  })).configured, true);
  await assert.rejects(async () => await woo.saveSettings({
    storeUrl: "https://different-store.ca"
  }), /Re-enter both/);
  await assert.rejects(async () => await woo.saveSettings({
    ...credentials,
    consumerSecret: "not-a-key"
  }), /complete WooCommerce/);
});
test("store URLs and DNS refuse local/private endpoints before any authenticated request", async () => {
  for (const storeUrl of ["http://opentin.ca", "https://user:pass@opentin.ca", "https://opentin.ca:444", "https://opentin.ca/?key=abc", "https://opentin.ca/#x", "https://localhost", "https://127.0.0.1", "https://2130706433", "https://[::1]", "https://private.local", "https://opentin.ca./", "https://opentin.ca/%2fadmin"]) assert.throws(() => validateStoreUrl(storeUrl), undefined, storeUrl);
  assert.equal(validateStoreUrl("https://opentin.ca/"), credentials.storeUrl);
  for (const address of ["127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "192.0.2.1", "::1", "::ffff:127.0.0.1", "fc00::1", "fe80::1", "2001:db8::1"]) {
    let calls = 0;
    await assert.rejects(secureWooRequest(credentials, {
      path: "/wp-json/wc/v3/minute-book/status"
    }, {
      lookup: async () => [{
        address: "1.1.1.1",
        family: 4
      }, {
        address,
        family: address.includes(":") ? 6 : 4
      }],
      request: () => {
        calls++;
      }
    }), /public IP/);
    assert.equal(calls, 0);
  }
  await assert.rejects(secureWooRequest(credentials, {
    path: "/wp-json/wc/v3/minute-book/../../orders"
  }), /Unsupported/);
});
test("HTTPS transport pins validated DNS, uses header auth, rejects redirects and bounded failures", async () => {
  const seen = [];
  assert.deepEqual(await secureWooRequest(credentials, {
    path: "/wp-json/wc/v3/minute-book/status"
  }, {
    lookup: publicLookup,
    request: fakeHTTPS(bridgeStatus, {}, seen)
  }), bridgeStatus);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].options.agent, false);
  assert.equal(seen[0].options.headers.Authorization, "Basic " + Buffer.from(credentials.consumerKey + ":" + credentials.consumerSecret).toString("base64"));
  assert.ok(!seen[0].url.includes(credentials.consumerKey));
  await new Promise(resolve => seen[0].options.lookup("opentin.ca", {
    all: true
  }, (error, addresses) => {
    assert.equal(error, null);
    assert.deepEqual(addresses, [{
      address: "1.1.1.1",
      family: 4
    }]);
    resolve();
  }));
  await assert.rejects(secureWooRequest(credentials, {
    path: "/wp-json/wc/v3/minute-book/status"
  }, {
    lookup: publicLookup,
    request: fakeHTTPS({}, {
      status: 302,
      headers: {
        location: "https://attacker.ca"
      }
    })
  }), /redirects/);
  await assert.rejects(secureWooRequest(credentials, {
    path: "/wp-json/wc/v3/minute-book/status"
  }, {
    lookup: publicLookup,
    request: fakeHTTPS({}, {
      headers: {
        "content-length": "99999999"
      }
    })
  }), /oversized/);
  await assert.rejects(secureWooRequest(credentials, {
    path: "/wp-json/wc/v3/minute-book/status"
  }, {
    lookup: publicLookup,
    request: fakeHTTPS("not json")
  }), /invalid JSON/);
  await assert.rejects(secureWooRequest(credentials, {
    path: "/wp-json/wc/v3/minute-book/status"
  }, {
    lookup: () => new Promise(() => {}),
    timeoutMs: 5
  }), /did not respond/);
});
test("the receiving and financial feed clients use the bounded HTTPS transport", async t => {
  const seen = [];
  const woo = await createWooCommerce({
    settingsPath: await settingsFile(t),
    transport: (settings, options) => secureWooRequest(settings, options, {
      lookup: publicLookup, request: fakeHTTPS({}, {}, seen)
    })
  });
  await woo.saveSettings(credentials);
  await woo.receiving("123");
  await woo.financialEvents(Number.MAX_SAFE_INTEGER);
  assert.deepEqual(seen.map(call => [call.options.method, call.url]), [
    ["GET", credentials.storeUrl + "/wp-json/wc/v3/minute-book/records/receiving/123"],
    ["GET", credentials.storeUrl + "/wp-json/wc/v3/minute-book/financial-events?after=9007199254740991&per_page=100"]
  ]);
  for (const [method, suffix] of [
    ["POST", "/records/receiving/123"],
    ["GET", "/records/receiving/123%2f.."],
    ["GET", "/financial-events?after=9007199254740992&per_page=100"],
    ["GET", "/financial-events?after=0&per_page=100&extra=true"]
  ]) await assert.rejects(secureWooRequest(credentials, {
    method, path: "/wp-json/wc/v3/minute-book" + suffix
  }, { lookup: publicLookup, request: fakeHTTPS({}, {}, seen) }), /Unsupported/);
  assert.equal(seen.length, 2);
});
test("connection failures and malformed bridge responses never reflect remote secrets", async t => {
  const settingsPath = await settingsFile(t);
  let mode = "failure";
  const woo = await createWooCommerce({
    settingsPath,
    transport: async () => {
      if (mode === "failure") throw new Error("remote echoed " + credentials.consumerSecret);
      return {
        ...bridgeStatus,
        currency: "USD"
      };
    }
  });
  await woo.saveSettings(credentials);
  await assert.rejects(woo.testConnection(), error => !error.message.includes(credentials.consumerSecret) && /connection failed/.test(error.message));
  assert.equal((await woo.getSettings()).connected, false);
  assert.ok(!JSON.stringify(await woo.getSettings()).includes(credentials.consumerSecret));
  mode = "invalid";
  await assert.rejects(woo.testConnection(), /unsupported response/);
  const seen = [];
  await assert.rejects(secureWooRequest(credentials, {
    path: "/wp-json/wc/v3/minute-book/status"
  }, {
    lookup: publicLookup,
    request: fakeHTTPS({
      message: credentials.consumerSecret
    }, {
      status: 401
    }, seen)
  }), error => !error.message.includes(credentials.consumerSecret) && /rejected the connection/.test(error.message));
});
test("sale response rejects off-store checkout URLs and redacts upstream lastError", () => {
  const sale = salePayload({
    lastError: credentials.consumerSecret
  });
  assert.ok(!JSON.stringify(validateSale(sale, credentials.storeUrl)).includes(credentials.consumerSecret));
  assert.throws(() => validateSale({
    ...sale,
    paymentUrl: "https://attacker.ca/checkout/order-pay/99/"
  }, credentials.storeUrl), /unsupported response/);
  assert.throws(() => validateSale({
    ...sale,
    totalCents: 1
  }, credentials.storeUrl), /unsupported response/);
});
test("checkout links require the exact pending card order, reserved stock and one bounded Woo key", () => {
  for (const query of ["key=wc_order_example-1", "pay_for_order=true&key=wc_order_example-1", "key=wc_order_example-1&pay_for_order=true"]) {
    const paymentUrl = "https://opentin.ca/checkout/order-pay/99/?" + query;
    assert.equal(validateSale(salePayload({ paymentUrl }), credentials.storeUrl).paymentUrl, paymentUrl);
  }
  for (const paymentUrl of [
    "http://opentin.ca/checkout/order-pay/99/?key=synthetic",
    "https://opentin.ca.attacker.example/checkout/order-pay/99/?key=synthetic",
    "https://attacker.example/checkout/order-pay/99/?key=synthetic",
    "https://user:pass@opentin.ca/checkout/order-pay/99/?key=synthetic",
    "https://opentin.ca:444/checkout/order-pay/99/?key=synthetic",
    "https://opentin.ca/checkout/order-pay/99/?key=synthetic#another-checkout",
    "javascript:alert(1)",
    "data:text/html,checkout",
    "https://opentin.ca/checkout/order-pay/100/?key=synthetic",
    "https://opentin.ca/checkout/order-pay/%39%39/?key=synthetic",
    "https://opentin.ca/checkout/order-pay/99/",
    "https://opentin.ca/checkout/order-pay/99/?pay_for_order=true",
    "https://opentin.ca/checkout/order-pay/99/?key=",
    "https://opentin.ca/checkout/order-pay/99/?key=first&key=second",
    "https://opentin.ca/checkout/order-pay/99/?key=" + "a".repeat(201),
    "https://opentin.ca/checkout/order-pay/99/?key=wc_order_%2Fother",
    "https://opentin.ca/checkout/order-pay/99/?key=wc_order_%0Aother",
    "https://opentin.ca/checkout/order-pay/99/?key=synthetic&redirect=https%3A%2F%2Fattacker.example",
    "https://opentin.ca/checkout/order-pay/99/?key=synthetic&pay_for_order=false",
    "https://opentin.ca/checkout/order-pay/99/?key=synthetic&pay_for_order=true&pay_for_order=true"
  ]) assert.throws(() => validateSale(salePayload({ paymentUrl }), credentials.storeUrl), /unsupported response/, paymentUrl);
  for (const overrides of [
    { method: "cash" },
    { method: "etransfer" },
    { fulfillmentStatus: "unallocated" },
    { fulfillmentStatus: "picked" },
    { fulfillmentStatus: "completed" },
    { fulfillmentStatus: "needs_attention" },
    { paymentStatus: "paid", paymentVerified: true },
    { paymentStatus: "cancelled" },
    { paymentStatus: "needs_attention" }
  ]) assert.throws(() => validateSale(salePayload(overrides), credentials.storeUrl), /unsupported response/, JSON.stringify(overrides));
});
test("disabled Woo client cannot use saved credentials for checkout or payment verification", async t => {
  const settingsPath = await settingsFile(t);
  await (await createWooCommerce({ settingsPath })).saveSettings(credentials);
  let requests = 0;
  const woo = await createWooCommerce({ settingsPath, enabled: false, transport: async () => { requests++; throw new Error("Transport must remain disabled"); } });
  const settings = await woo.getSettings();
  assert.equal(settings.configured, false);
  assert.equal(settings.connected, false);
  assert.equal(settings.integrationsEnabled, false);
  for (const action of [
    () => woo.saveSettings(credentials),
    () => woo.testConnection(),
    () => woo.quote({ items: [] }),
    () => woo.createSale({ saleId: salePayload().saleId }),
    () => woo.getSale(salePayload().saleId),
    () => woo.completeSale(salePayload().saleId)
  ]) await assert.rejects(action, error => error.status === 409 && /disabled/.test(error.message));
  assert.equal(requests, 0);
});
test("refund evidence keeps gross receipt and validates partial/full/cancelled states", () => {
  const refund = {
    id: "201",
    amountCents: 200,
    date: "2026-10-07T12:30:00-06:00",
    reason: "Customer refund"
  };
  const partial = salePayload({
    paymentStatus: "partially_refunded",
    paymentVerified: true,
    refunds: [refund],
    refundedCents: 200,
    paymentUrl: null,
    fulfillmentStatus: "completed"
  });
  const parsed = validateSale(partial, credentials.storeUrl);
  assert.equal(parsed.totalCents, 1050);
  assert.equal(parsed.paymentVerified, true);
  assert.deepEqual(parsed.refunds, [refund]);
  assert.equal(parsed.refundedCents, 200);
  assert.equal(parsed.fulfillmentStatus, "completed");
  const full = validateSale({
    ...partial,
    paymentStatus: "refunded",
    refunds: [refund, {
      ...refund,
      id: "202",
      amountCents: 850
    }],
    refundedCents: 1050
  }, credentials.storeUrl);
  assert.equal(full.paymentStatus, "refunded");
  assert.equal(full.totalCents, 1050);
  const cancelled = validateSale(salePayload({
    paymentStatus: "cancelled",
    paymentVerified: true,
    paymentUrl: null
  }), credentials.storeUrl);
  assert.equal(cancelled.paymentVerified, true);
  assert.equal(cancelled.refundedCents, 0);
  assert.deepEqual(cancelled.refunds, []);
  const uncertain = validateSale({
    ...partial,
    paymentStatus: "needs_attention",
    paymentVerified: false
  }, credentials.storeUrl);
  assert.equal(uncertain.paymentVerified, false);
  assert.deepEqual(uncertain.refunds, [refund]);
  for (const change of [{
    refunds: [refund, refund],
    refundedCents: 400
  }, {
    refunds: [{
      ...refund,
      id: "99"
    }]
  }, {
    refunds: [{
      ...refund,
      amountCents: 0
    }],
    refundedCents: 0
  }, {
    refunds: [{
      ...refund,
      amountCents: -200
    }],
    refundedCents: -200
  }, {
    refunds: [{
      ...refund,
      amountCents: 200.1
    }],
    refundedCents: 200.1
  }, {
    refunds: [{
      ...refund,
      amountCents: "200"
    }]
  }, {
    refunds: [{
      ...refund,
      date: "October 7, 2026"
    }]
  }, {
    refunds: [{
      ...refund,
      date: "2026-02-30T12:00:00Z"
    }]
  }, {
    refunds: [{
      ...refund,
      date: "2026-10-07T24:30:00Z"
    }]
  }, {
    refunds: [{
      ...refund,
      reason: "a".repeat(501)
    }]
  }, {
    refunds: [{
      ...refund,
      reason: "bad\u0000reason"
    }]
  }, {
    refunds: [{
      ...refund,
      amountCents: 1051
    }],
    refundedCents: 1051
  }, {
    refundedCents: 201
  }, {
    paymentStatus: "refunded"
  }, {
    paymentStatus: "paid"
  }, {
    paymentStatus: "cancelled"
  }, {
    paymentStatus: "pending"
  }, {
    paymentVerified: false
  }, {
    paymentVerified: undefined
  }, {
    refunds: undefined
  }, {
    paymentUrl: "https://opentin.ca/checkout/order-pay/99/?key=synthetic"
  }]) assert.throws(() => validateSale({
    ...partial,
    ...change
  }, credentials.storeUrl), /unsupported response/);
});
test("native admin links support classic and HPOS order screens without trusting foreign URLs or actions", () => {
  for (const orderAdminUrl of ["https://opentin.ca/wp-admin/admin.php?page=wc-orders&action=edit&id=99", "https://opentin.ca/wp-admin/post.php?post=99&action=edit", null, undefined]) assert.equal(validateSale(salePayload({
    orderAdminUrl
  }), credentials.storeUrl).orderAdminUrl, orderAdminUrl ?? null);
  for (const orderAdminUrl of ["https://elsewhere.ca/wp-admin/post.php?post=99&action=edit", "http://opentin.ca/wp-admin/post.php?post=99&action=edit", "https://user:secret@opentin.ca/wp-admin/post.php?post=99&action=edit", "https://opentin.ca/wp-admin/post.php?post=98&action=edit", "https://opentin.ca/wp-admin/post.php?post=99&action=delete", "https://opentin.ca/wp-admin/post.php?post=99&action=edit&redirect=https://elsewhere.ca", "https://opentin.ca/wp-admin/admin.php?page=plugins&action=edit&id=99", "https://opentin.ca/wp-admin/admin.php?page=wc-orders&action=edit&id=99&id=99", "https://opentin.ca/wp-admin/post.php?post=99&action=edit#fragment"]) assert.throws(() => validateSale(salePayload({
    orderAdminUrl
  }), credentials.storeUrl), /unsupported response/);
});
test("Woo aggregate tax rounding is bounded and preserved without accepting inconsistent totals", () => {
  const item = id => ({
    productId: id,
    name: "Small item",
    sku: id,
    quantity: 1,
    bucket: "real",
    stockOwnerId: id,
    unitPriceCents: 10,
    lineSubtotalCents: 10,
    lineTaxCents: 1,
    lineTotalCents: 11
  });
  const quote = {
    currency: "CAD",
    subtotalCents: 20,
    taxCents: 1,
    totalCents: 21,
    roundingAdjustmentCents: -1,
    quoteFingerprint: "q".repeat(64),
    expiresAt: new Date(Date.now() + 300000).toISOString(),
    asOf: new Date().toISOString(),
    taxBasis: "store_base_address",
    items: [item("11"), item("12")]
  };
  assert.equal(validateQuote(quote).roundingAdjustmentCents, -1);
  assert.throws(() => validateQuote({
    ...quote,
    roundingAdjustmentCents: 0
  }), /unsupported response/);
  assert.throws(() => validateQuote({
    ...quote,
    roundingAdjustmentCents: -3
  }), /unsupported response/);
});
test("rotating settings during a request cannot confirm the replacement credentials, and remote secret echoes are rejected", async t => {
  const settingsPath = await settingsFile(t);
  let finish, sent;
  const started = new Promise(resolve => {
    sent = resolve;
  });
  const woo = await createWooCommerce({
    settingsPath,
    transport: () => new Promise(resolve => {
      finish = resolve;
      sent();
    })
  });
  await woo.saveSettings(credentials);
  const pending = woo.testConnection();
  await started;
  await woo.saveSettings({
    ...credentials,
    consumerSecret: "cs_" + "c".repeat(40)
  });
  finish(bridgeStatus);
  await assert.rejects(pending, /settings changed/);
  assert.equal((await woo.getSettings()).connected, false);
  const echo = await createWooCommerce({
    settingsPath,
    transport: async () => ({
      ...bridgeStatus,
      leaked: "cs_" + "c".repeat(40)
    })
  });
  await assert.rejects(echo.testConnection(), /unsupported response/);
  assert.ok(!JSON.stringify(await echo.getSettings()).includes("cs_" + "c".repeat(40)));
});
test("shared settings are encrypted, survive a new client and invalidate another client's in-flight response", async t => {
  const directory = await mkdtemp(join(tmpdir(), "minute-book-settings-db-"));
  const namespace = "minute_book_woo_settings_" + randomUUID().replaceAll("-", "");
  const options = {
    dbPath: join(directory, "settings.sqlite"),
    databaseUrl: process.env.MINUTE_BOOK_TEST_DATABASE_URL,
    namespace
  };
  const database = await openDatabase(options);
  const otherDatabase = await openDatabase(options);
  t.after(async () => {
    if (database.dialect === "postgres") await database.exec(`DROP SCHEMA "${namespace}" CASCADE`);
    await otherDatabase.close();
    await database.close();
    await rm(directory, {
      recursive: true,
      force: true
    });
  });
  const settingsKey = randomBytes(32).toString("base64");
  let release, sent;
  const started = new Promise(resolve => {
    sent = resolve;
  });
  const first = await createWooCommerce({
    settingsDatabase: database,
    settingsKey,
    transport: () => new Promise(resolve => {
      release = resolve;
      sent();
    })
  });
  await first.saveSettings(credentials);
  const encrypted = await database.prepare("SELECT encrypted_settings FROM woo_connection WHERE id=1").get();
  assert.ok(!encrypted.encrypted_settings.includes(credentials.consumerKey));
  assert.ok(!encrypted.encrypted_settings.includes(credentials.consumerSecret));
  const second = await createWooCommerce({
    settingsDatabase: otherDatabase,
    settingsKey,
    transport: async () => bridgeStatus
  });
  assert.equal((await second.getSettings()).configured, true);
  assert.equal((await second.testConnection()).connected, true);
  assert.equal((await first.getSettings()).connected, true);
  const pending = first.testConnection();
  await started;
  const changed = await second.saveSettings({
    ...credentials,
    consumerSecret: "cs_" + "c".repeat(40)
  });
  release(bridgeStatus);
  await assert.rejects(pending, /settings changed/);
  assert.equal((await first.getSettings()).settingsRevision, changed.settingsRevision);
  assert.equal((await first.getSettings()).connected, false);
  await assert.rejects(createWooCommerce({
    settingsDatabase: database,
    settingsKey: randomBytes(32).toString("base64")
  }), /cannot be decrypted/);
  await assert.rejects(createWooCommerce({
    settingsDatabase: database,
    settingsKey: "not-a-key"
  }), /32-byte key/);
  const row = await database.prepare("SELECT encrypted_settings FROM woo_connection WHERE id=1").get();
  const destinationKey = randomBytes(32).toString("base64");
  const rekeyed = reencryptWooSettings({
    encryptedSettings: row.encrypted_settings,
    sourceKey: settingsKey,
    destinationKey
  });
  assert.notEqual(rekeyed, row.encrypted_settings);
  assert.throws(() => reencryptWooSettings({
    encryptedSettings: row.encrypted_settings,
    sourceKey: destinationKey,
    destinationKey: settingsKey
  }), /cannot be decrypted/);
  assert.throws(() => reencryptWooSettings({
    encryptedSettings: row.encrypted_settings,
    sourceKey: settingsKey,
    destinationKey: "bad-key"
  }), /32-byte key/);
  await database.prepare("UPDATE woo_connection SET encrypted_settings=? WHERE id=1").run(rekeyed);
  const restored = await createWooCommerce({
    settingsDatabase: otherDatabase,
    settingsKey: destinationKey,
    transport: async settings => {
      assert.deepEqual(settings, {
        ...credentials,
        consumerSecret: "cs_" + "c".repeat(40)
      });
      return bridgeStatus;
    }
  });
  assert.equal((await restored.testConnection()).connected, true);
  await assert.rejects(second.getSettings(), /cannot be decrypted/);
  const damaged = Buffer.from(rekeyed, "base64");
  damaged[damaged.length - 1] ^= 1;
  await database.prepare("UPDATE woo_connection SET encrypted_settings=? WHERE id=1").run(damaged.toString("base64"));
  await assert.rejects(restored.getSettings(), /cannot be decrypted/);
});

test('v2 sale contract preserves explicit locations and rejects ambiguous selectors', () => {
  const item = { ...salePayload().items[0], locationId: '2', locationName: 'Retail' };
  delete item.bucket;
  const sale = salePayload({ items: [item] });
  assert.equal(validateSale(sale, credentials.storeUrl).items[0].locationId, '2');
  for (const invalid of [{ ...item, bucket: 'real' }, { ...item, locationId: '0' }, { ...item, locationId: undefined }]) {
    assert.throws(() => validateSale({ ...sale, items: [invalid] }, credentials.storeUrl));
  }
  assert.equal(validateSale(salePayload(), credentials.storeUrl).items[0].bucket, 'real');
});
