import { createServer } from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolve, dirname, join, extname } from "node:path";
import { readFileSync } from "node:fs";
import { createLedger, fail } from "./ledger.mjs";
import { createWooCommerce } from "./woocommerce.mjs";
import {createSalesReporter,analyticsSalesKey} from './analytics-sales.mjs';
import { createStoreLedger } from "./store-ledger.mjs";
import { createAuth } from "./auth.mjs";
import { createReceipts } from "./receipts.mjs";
import { makeBackup } from "./backup.mjs";
import { configureBusinessTimezone } from "./ledger.mjs";
import { createWorkspace } from "./workspace.mjs";
import { createAnalyticsGateway, createCRMGateway } from "./analytics-gateway.mjs";
import { createChatbotIntake } from "./chatbot-intake.mjs";
import { createWorkspaceIdentity } from "./workspace-identity.mjs";
import { roleCapabilities, requireCapability } from "./identity-permissions.mjs";
import { findWorkspaceRecord, validateReceiving, workspaceRecordId } from "./workspace-records.mjs";
import { createInventoryGateway } from "./inventory-gateway.mjs";
import { createInventoryServiceClient, deriveInventoryServiceKeys } from "./inventory-service-client.mjs";
import { createWebsiteBridge } from "./website-bridge.mjs";
import { createQuickBooks } from "./quickbooks.mjs";
import { createERPNext } from "./erpnext.mjs";
import { createAccounting } from "./accounting.mjs";
import { createAccountingApi } from "./accounting-api.mjs";
import { createGst } from "./gst.mjs";
import { createGstApi } from "./gst-api.mjs";
import { createGstIntakeJobs } from "./gst-intake-jobs.mjs";
import { salesState } from "./sales-state.mjs";
const bodyLimit = 64 * 1024;
function readBody(request, limit = bodyLimit, form = false) {
  return new Promise((resolveBody, reject) => {
    let size = 0;
    const chunks = [];
    request.on("data", chunk => {
      size += chunk.length;
      if (size > limit) reject(Object.assign(new Error("Request is too large."), {
        status: 413
      }));else chunks.push(chunk);
    });
    request.on("end", () => {
      if (size > limit) return;
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        if (form) {
          const values = new URLSearchParams(raw);
          if (values.getAll("logout_token").length !== 1 || [...values.keys()].some(key => key !== "logout_token")) throw new Error("Invalid logout form");
          resolveBody({ logoutToken: values.get("logout_token") });
        } else resolveBody(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error("Send valid JSON."), {
          status: 400
        }));
      }
    });
    request.on("error", reject);
  });
}
export async function createApp({
  dbPath = process.env.MINUTE_BOOK_DB || join(process.env.MINUTE_BOOK_DATA_DIR || fileURLToPath(new URL("../data", import.meta.url)), "minute-book.sqlite"),
  seed = true,
  databaseUrl = process.env.DATABASE_URL,
  namespacePrefix = process.env.MINUTE_BOOK_NAMESPACE || "minute_book",
  settingsKey = process.env.MINUTE_BOOK_SETTINGS_KEY,
  storeDbPath = process.env.MINUTE_BOOK_STORE_DB || (dbPath === ":memory:" ? ":memory:" : join(dirname(dbPath), "store.sqlite")),
  settingsPath = join(dirname(dbPath), "woocommerce.json"),
  authDbPath = dbPath === ":memory:" ? ":memory:" : join(dirname(dbPath), "accounts.sqlite"),
  authEnabled = true,
  gstClock,
  gstIntakeClock,
  gstIntakeExtract,
  gstIntakeTemporaryRoot,
  publicOrigin = process.env.MINUTE_BOOK_PUBLIC_ORIGIN || "",
  setupToken = process.env.MINUTE_BOOK_SETUP_TOKEN || undefined,
  staticDirectory = fileURLToPath(new URL("../dist", import.meta.url)),
  wooTransport,
  localTestCommerce,
  inventoryStock,
  inventoryCheckoutEnabled = process.env.OPENTIN_CHECKOUT_ENABLED === "true",
  websiteCheckoutEnabled = process.env.OPENTIN_WEBSITE_CHECKOUT_ENABLED === "true",
  websiteBridgeKey = process.env.OPENTIN_WEBSITE_BRIDGE_KEY || "",
  websiteActorId = process.env.OPENTIN_CHECKOUT_COMMERCE_INSTANCE_ID || "",
  integrationsEnabled = process.env.MINUTE_BOOK_INTEGRATIONS === "enabled",
  inventoryUrl = process.env.MINUTE_BOOK_INVENTORY_URL || "",
  booksUrl = process.env.MINUTE_BOOK_BOOKS_URL || publicOrigin,
  identityEnv = process.env,
  receivingLookup,
  accountingConnectionsEnabled = process.env.MINUTE_BOOK_ACCOUNTING_CONNECTIONS === "enabled",
  quickbooksClientId = process.env.MINUTE_BOOK_QBO_CLIENT_ID || "",
  quickbooksClientSecret = process.env.MINUTE_BOOK_QBO_CLIENT_SECRET || "",
  quickbooksEnvironment = process.env.MINUTE_BOOK_QBO_ENVIRONMENT || "sandbox",
  accountingOrigin = process.env.MINUTE_BOOK_ACCOUNTING_ORIGIN || publicOrigin || booksUrl,
  quickbooksTransport,
  accountingProvider = process.env.MINUTE_BOOK_ACCOUNTING_PROVIDER || "quickbooks",
  erpnextUrl = process.env.MINUTE_BOOK_ERPNEXT_URL || "",
  erpnextCompany = process.env.MINUTE_BOOK_ERPNEXT_COMPANY || "",
  erpnextApiKey = process.env.MINUTE_BOOK_ERPNEXT_API_KEY || "",
  erpnextApiSecret = process.env.MINUTE_BOOK_ERPNEXT_API_SECRET || "",
  erpnextEnvironment = process.env.MINUTE_BOOK_ERPNEXT_ENVIRONMENT || "sandbox",
  erpnextFinancialWritesEnabled = process.env.MINUTE_BOOK_ERPNEXT_POSTING === "enabled",
  erpnextTransport,
  inventoryTarget = "",
  analyticsTarget = "",
  analyticsSecret = "",
  chatbotIngestToken = process.env.OPENTIN_CHATBOT_INGEST_TOKEN || "",
  analyticsSalesEnabled = process.env.OPENTIN_ANALYTICS_CONNECTIONS === 'enabled',
  crmTarget = "",
  crmSecret = "",
  inventorySecret = "",
  inventoryDirectory = fileURLToPath(new URL("../inventory/frontend/dist", import.meta.url))
} = {}) {
  if (inventoryCheckoutEnabled && (!inventoryTarget || !authEnabled || !settingsKey))
    fail("Standalone checkout requires shared sign-in, a private Inventory target and a persistent settings key.");
  if (websiteCheckoutEnabled && (!inventoryCheckoutEnabled || !integrationsEnabled || !websiteBridgeKey || !websiteActorId))
    fail("Website admission requires enabled checkout, integrations and a private website configuration.");
  if (localTestCommerce && (process.env.NODE_ENV !== "test" || process.env.DYNO || publicOrigin || integrationsEnabled))
    fail("The simulated test shop is available only in an isolated local test runtime.");
  if (!["quickbooks", "erpnext"].includes(accountingProvider)) fail("Choose quickbooks or erpnext as the accounting provider.");
  if (process.env.DYNO && (!databaseUrl || !publicOrigin)) fail("Heroku requires DATABASE_URL and MINUTE_BOOK_PUBLIC_ORIGIN.");
  if (dbPath !== ":memory:" && resolve(dbPath) === resolve(storeDbPath)) fail("Demo and store workspaces must use separate databases.");
  if (publicOrigin) {
    const origin = new URL(publicOrigin);
    if (origin.protocol !== "https:" || origin.origin !== publicOrigin || origin.username || origin.password) fail("MINUTE_BOOK_PUBLIC_ORIGIN must be an exact HTTPS origin.");
    if (!authEnabled) fail("Authentication is required for hosted mode.");
  }
  const workspaceView = createWorkspace({ integrationsEnabled, salesReportingEnabled: analyticsSalesEnabled, inventoryUrl, booksUrl, hosted: Boolean(publicOrigin), sharedSession: Boolean(inventoryTarget || analyticsTarget || crmTarget), analyticsEnabled: Boolean(analyticsTarget), crmEnabled: Boolean(crmTarget) });
  let auth, identity, ledger, woo, store, receipts, quickbooks, accounting, gst, intakeJobs;
  try {
    auth = authEnabled ? await createAuth({
      dbPath: authDbPath,
      databaseUrl,
      namespace: `${namespacePrefix}_auth`,
      secureCookies: Boolean(publicOrigin),
      // Inventory's OAuth callbacks need the session on top-level provider returns; Origin/header guards protect writes.
      sameSite: inventoryTarget || accountingConnectionsEnabled ? "Lax" : "Strict",
      setupToken
    }) : null;
    identity = auth ? await createWorkspaceIdentity({ auth, env: identityEnv }) : null;
    configureBusinessTimezone((await auth?.businessSettings())?.timezone || "America/Edmonton");
    ledger = await createLedger({
      dbPath,
      databaseUrl,
      namespace: `${namespacePrefix}_demo`,
      seed
    });
    woo = localTestCommerce || await createWooCommerce({
      settingsPath,
      settingsDatabase: databaseUrl ? auth?.database : undefined,
      settingsKey,
      enabled: integrationsEnabled,
      reportingEnabled: analyticsSalesEnabled,
      commerceVersion: inventoryCheckoutEnabled ? 2 : 1,
      transport: wooTransport
    });
    store = await createStoreLedger({
      dbPath: storeDbPath,
      databaseUrl,
      namespace: `${namespacePrefix}_store`,
      woo,
      inventoryStock: inventoryStock || (inventoryCheckoutEnabled ? {
        catalogueActorId: async () => {
          const owner = (await auth.users()).find(user => user.role === "owner" && !user.disabled);
          if (!owner) fail("Configure the owner account before refreshing checkout products.", 409);
          return owner.id;
        },
        clientForActor: actorId => createInventoryServiceClient({ target: inventoryTarget, service: "opentin-books-counter",
          purpose: "stock.counter", actorType: "human", actorId, key: deriveInventoryServiceKeys(settingsKey).OPENTIN_SERVICE_COUNTER_KEY })
      } : undefined)
    });
    receipts = {
      demo: await createReceipts({
        database: ledger.database,
        transaction: ledger.transaction
      }),
      store: await createReceipts({
        database: store.database,
        transaction: store.transaction
      })
    };
    quickbooks = accountingProvider === "erpnext" ? await createERPNext({ database: auth?.database || ledger.database,
      baseUrl: erpnextUrl, company: erpnextCompany, apiKey: erpnextApiKey, apiSecret: erpnextApiSecret,
      environment: erpnextEnvironment, connectionsEnabled: accountingConnectionsEnabled, financialWritesEnabled: erpnextFinancialWritesEnabled, transport: erpnextTransport }) : await createQuickBooks({ database: auth?.database || ledger.database, settingsKey, clientId: quickbooksClientId,
      clientSecret: quickbooksClientSecret, environment: quickbooksEnvironment, publicOrigin: accountingOrigin,
      connectionsEnabled: accountingConnectionsEnabled, financialWritesEnabled: false, transport: quickbooksTransport });
    accounting = await createAccounting({ database: auth?.database || ledger.database, quickbooks, books: { demo: ledger, store },
      audit: async (actor, action, workspace, entityId, details) => auth?.audit(actor, action, workspace, entityId, details) });
    gst = auth ? await createGst({ database: auth.database, clock: gstClock,
      audit: (action, details, actor) => auth.audit(actor, action, "gst", details.fileId, details) }) : null;
    intakeJobs = gst ? await createGstIntakeJobs({ gst, extract: gstIntakeExtract, temporaryRoot: gstIntakeTemporaryRoot, clock: gstIntakeClock, scope: !databaseUrl && authDbPath === ":memory:" ? randomUUID() : `${authDbPath}:${namespacePrefix}` }) : null;
  } catch (error) {
    await intakeJobs?.close();
    await Promise.allSettled([store?.close(), ledger?.close(), auth?.close()]);
    throw error;
  }
  const salesReport=createSalesReporter({woo,enabled:analyticsSalesEnabled});
  const salesServiceKey=analyticsSecret&&analyticsSalesKey(analyticsSecret);
  const chatbotIntake=createChatbotIntake({token:chatbotIngestToken,analyticsTarget,analyticsSecret,publicOrigin});
  let inventoryGateway, analyticsGateway, crmGateway, websiteBridge;
  try {
    inventoryGateway = inventoryTarget ? createInventoryGateway({ target: inventoryTarget, secret: inventorySecret, directory: inventoryDirectory, auth, publicOrigin }) : null;
    crmGateway = crmTarget ? createCRMGateway({target:crmTarget,secret:crmSecret,auth,publicOrigin}) : null;
    analyticsGateway = analyticsTarget ? createAnalyticsGateway({target:analyticsTarget,secret:analyticsSecret,auth,publicOrigin}) : null;
    websiteBridge = await createWebsiteBridge({database:auth?.database || ledger.database,key:websiteBridgeKey,enabled:websiteCheckoutEnabled,
      client:websiteCheckoutEnabled ? createInventoryServiceClient({target:inventoryTarget,service:"opentin-woocommerce-website",
        purpose:"stock.website",actorType:"service",actorId:websiteActorId,key:deriveInventoryServiceKeys(settingsKey).OPENTIN_SERVICE_WEBSITE_KEY}) : undefined});
  }
  catch (error) { await intakeJobs?.close(); await Promise.allSettled([store.close(), ledger.close(), auth?.close()]); throw error; }
  let backupBusy = false;
  const accountingApi = createAccountingApi({ accounting, quickbooks,
    audit: async (actor, action, workspace, entityId, details) => auth?.audit(actor, action, workspace, entityId, details) });
  const gstApi = createGstApi({ gst, intakeJobs });
  let reconcileBusy = false;
  let lastBackgroundSync = null;
  let backgroundError = "";
  let backgroundTask;
  const background = integrationsEnabled ? setInterval(() => {
    if (reconcileBusy) return;
    reconcileBusy = true;
    backgroundTask = (async () => {
      if (!(await store.connection()).configured) return;
      await store.refresh();
      lastBackgroundSync = new Date().toISOString();
      backgroundError = "";
    })().catch(() => {
      backgroundError = "Store refresh needs attention. Open Connections to reconnect.";
    }).finally(() => {
      reconcileBusy = false;
    });
  }, 30000) : null;
  background?.unref();
  const server = createServer(async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "same-origin");
    response.setHeader("X-Frame-Options", "DENY");
    response.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    response.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'");
    if (publicOrigin) response.setHeader("Strict-Transport-Security", "max-age=31536000");
    response.setHeader("Content-Type", "application/json; charset=utf-8");
    const send = (status, body) => {
      response.writeHead(status);
      response.end(JSON.stringify(body));
    };
    try {
      const port = request.socket.localPort;
      const url = new URL(request.url, `http://127.0.0.1:${port}`);
      if (inventoryGateway && (url.pathname === "/inventory" || url.pathname.startsWith("/inventory/"))) response.setHeader("Cache-Control", "private, no-store");
      if (![`127.0.0.1:${port}`, `localhost:${port}`, ...(publicOrigin ? [new URL(publicOrigin).host] : [])].includes(request.headers.host)) fail("Use the local Minute Book address.", 403);
      if(url.pathname==='/internal/analytics-sales') {
        response.setHeader('Cache-Control','private, no-store');
        const supplied=request.headers.authorization||'',expected='Bearer '+salesServiceKey;
        if(!salesServiceKey||request.headers.host!==`127.0.0.1:${port}`||request.socket.remoteAddress!=='127.0.0.1'
          ||request.headers.origin||request.headers.cookie||Object.keys(request.headers).some(name=>name.startsWith('x-forwarded-'))
          ||Buffer.byteLength(supplied)!==Buffer.byteLength(expected)||!timingSafeEqual(Buffer.from(supplied),Buffer.from(expected)))
          return send(404,{error:'Not found.'});
        if(request.method!=='GET')return send(405,{error:'Reporting only supports GET.'});
        if(!/^\?range=(7|28|90)$/.test(url.search)||Number(request.headers['content-length']||0)>0||request.headers['transfer-encoding'])
          return send(400,{error:'Choose a 7, 28 or 90 day reporting range.'});
        return send(200,await salesReport(Number(url.searchParams.get('range'))));
      }
      if (process.env.DYNO && request.headers["x-forwarded-proto"] !== "https") {
        response.writeHead(308, {
          Location: `${publicOrigin}${request.url}`
        });
        response.end();
        return;
      }
      if (await chatbotIntake(request, url, send)) return;
      const origin = request.headers.origin;
      const origins = publicOrigin ? [publicOrigin] : [`http://127.0.0.1:${port}`, `http://localhost:${port}`, "http://127.0.0.1:4317", "http://localhost:4317", ...(booksUrl ? [new URL(booksUrl).origin] : [])];
      if (origin && !origins.includes(origin)) fail("This origin is not allowed.", 403);
      if (origin) {
        response.setHeader("Access-Control-Allow-Origin", origin);
        response.setHeader("Vary", "Origin");
      }
      if (inventoryGateway && await inventoryGateway(request, response, url)) return;
      if (analyticsGateway && await analyticsGateway(request, response, url)) return;
      if (crmGateway && await crmGateway(request, response, url)) return;
      if (await websiteBridge(request,url,send)) return;
      if (request.method === "POST" && url.pathname === "/api/auth/oidc/backchannel-logout") {
        if (!identity || !/^application\/x-www-form-urlencoded(?:\s*;.*)?$/i.test(request.headers["content-type"] || "")) fail("Invalid staff logout notification.", 400);
        const body = await readBody(request, 20000, true);
        await identity.backchannelLogout(body.logoutToken);
        return send(200, {});
      }
      if (request.method === "GET" && url.pathname === "/api/health") return send(200, {
        status: "ok",
        version: "0.5.0"
      });
      const testCheckout = url.pathname.match(/^\/_local-checkout\/([a-f0-9-]{36})(\/settle)?$/);
      if (localTestCommerce && testCheckout) {
        if (request.method === "POST" && testCheckout[2] && origin === `http://${request.headers.host}` && request.headers["x-minute-book"] === "1") {
          await readBody(request);
          await localTestCommerce.settleTestPayment(testCheckout[1]);
          return send(200, { simulated: true });
        }
        if (request.method === "GET" && !testCheckout[2]) {
          await localTestCommerce.getSale(testCheckout[1]);
          response.setHeader("Content-Type", "text/html; charset=utf-8");
          response.end(readFileSync(new URL("../development/test-checkout.html", import.meta.url)));
          return;
        }
        fail("Submit the simulated payment from this local checkout page.", 403);
      }
      if (localTestCommerce && request.method === "GET" && url.pathname === "/_local-checkout.js") {
        response.setHeader("Content-Type", "text/javascript; charset=utf-8");
        response.end(readFileSync(new URL("../development/test-checkout.js", import.meta.url)));
        return;
      }
      if (request.method === "GET" && !url.pathname.startsWith("/api/")) {
        const name = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
        if (!/^(?:index\.html|opentin-logo\.png|icon\.svg|manifest\.webmanifest|sw\.js|assets\/[a-zA-Z0-9_.-]+)$/.test(name)) fail("File not found.", 404);
        let file;
        try {
          file = readFileSync(join(staticDirectory, name));
        } catch {
          fail("Build the app with npm run build before starting the production server.", 404);
        }
        const types = {
          ".html": "text/html; charset=utf-8",
          ".js": "text/javascript; charset=utf-8",
          ".css": "text/css; charset=utf-8",
          ".svg": "image/svg+xml",
          ".png": "image/png",
          ".webmanifest": "application/manifest+json",
          ".woff2": "font/woff2"
        };
        response.setHeader("Content-Type", types[extname(name)] || "application/octet-stream");
        response.writeHead(200);
        response.end(file);
        return;
      }
      const workspace = url.searchParams.get("workspace") || "demo";
      if (!["demo", "store"].includes(workspace)) fail("Choose the demo or store workspace.");
      const book = workspace === "store" ? store : ledger;
      if (request.method === "OPTIONS") {
        response.setHeader("Access-Control-Allow-Methods", "GET, POST");
        response.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Minute-Book");
        response.writeHead(204);
        response.end();
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/auth/session") return send(200, {
        ...((await auth?.session(request)) || {
          configured: true,
          user: {
            id: "test",
            displayName: "Test owner",
            role: "owner"
          }
        }),
        business: (await auth?.businessSettings()) || {
          businessName: "OpenTin",
          timezone: "America/Edmonton"
        },
        hosted: Boolean(publicOrigin),
        setupTokenRequired: Boolean(auth?.setupTokenRequired),
        sso: identity?.status() || { enabled: false, configured: false },
        capabilities: roleCapabilities(((await auth?.session(request))?.user || { role: auth ? "" : "owner" }).role)
      });
      if (request.method === "GET" && url.pathname === "/api/auth/oidc/start") {
        if (!identity) fail("Shared sign-in is unavailable.", 503);
        const result = await identity.start(request, { returnTo: url.searchParams.get("returnTo") || "/" });
        response.writeHead(302, { Location: result.location, "Set-Cookie": result.cookie });
        return response.end();
      }
      if (request.method === "GET" && url.pathname === "/api/auth/oidc/callback") {
        try {
          if (!identity) fail("Shared sign-in is unavailable.", 503);
          const result = await identity.callback(request, request.url);
          response.writeHead(302, { Location: result.returnTo, "Set-Cookie": [auth.cookie(result.token), result.clearCookie] });
        } catch {
          response.writeHead(302, { Location: "/?authError=shared-sign-in", "Set-Cookie": identity?.clearCookie() || "" });
        }
        return response.end();
      }
      const anonymous = ["/api/auth/setup", "/api/auth/login"].includes(url.pathname);
      let user = anonymous ? null : (await auth?.requireUser(request)) || {
        id: "test",
        displayName: "Test owner",
        role: "owner"
      };
      const capabilities = roleCapabilities(user?.role);
      const permit = capability => requireCapability(user, capability);
      const owner = async () => {
        if (auth) await auth.requireUser(request, {
          owner: true
        });
      };
      const audit = async (action, entityId = "", details = {}) => await auth?.audit(user, action, workspace, entityId, details);
      const filters = Object.fromEntries([...url.searchParams].filter(([key]) => key !== "workspace"));
      if (request.method === "GET" && await accountingApi(request, response, url, { user, send })) return;
      if (request.method === "GET" && await gstApi(request, response, url, { user, send })) return;
      if (request.method === "GET" && url.pathname === "/api/workspace") return send(200, workspaceView({ capabilities, sso: identity?.status(), connected: (await store.connection()).connected, role: user.role }));
      if (request.method === "GET" && url.pathname === "/api/workspace/reconciliation") {
        permit("financeRead");
        return send(200, await store.financialState());
      }
      const workspaceRecord = url.pathname.match(/^\/api\/workspace\/records\/(order|receiving)\/([1-9]\d{0,14})$/);
      if (request.method === "GET" && workspaceRecord) {
        permit("financeRead");
        const [, kind, id] = workspaceRecord;
        const transaction = await findWorkspaceRecord(book, kind, id);
        if (kind === "order") return send(200, { transaction });
        const source = receivingLookup ? await receivingLookup(workspace, id) : workspace === "store" ? await woo.receiving(id) : null;
        if (!source) fail("Inventory references are unavailable in this workspace.", 409);
        return send(200, { reference: validateReceiving(source, id), transaction });
      }
      if (request.method === "GET" && url.pathname === "/api/auth/identities") {
        await owner();
        return send(200, { links: await identity.links(user) });
      }
      if (request.method === "GET" && (/^\/api\/(history|report|transactions|receipts|expenses)(?:\/|$)/.test(url.pathname))) permit("financeRead");
      if (request.method === "GET" && url.pathname === "/api/cash") permit("cash");
      if (request.method === "GET" && url.pathname === "/api/sales/open") {
        permit("sales");
        if (workspace !== "store") fail("Open store sales are available in the store workspace.", 409);
        if ([...url.searchParams.keys()].some(key => !["workspace", "page"].includes(key)) || url.searchParams.getAll("page").length > 1) fail("Send one open-sales page only.");
        return send(200, await store.openSales({ ...(url.searchParams.has("page") ? { page: url.searchParams.get("page") } : {}) }));
      }
      if (request.method === "GET" && url.pathname === "/api/history") return send(200, await book.history(filters));
      if (request.method === "GET" && url.pathname === "/api/report") return send(200, await book.report(filters));
      if (request.method === "GET" && url.pathname === "/api/cash") return send(200, await book.cashState());
      if (request.method === "GET" && url.pathname === "/api/team") {
        await owner();
        return send(200, {
          users: (await auth?.users()) || []
        });
      }
      if (request.method === "GET" && url.pathname === "/api/audit") {
        await owner();
        return send(200, {
          events: (await auth?.events({
            limit: 100
          })) || []
        });
      }
      if (request.method === "GET" && url.pathname === "/api/business") return send(200, (await auth?.businessSettings()) || {
        businessName: "OpenTin",
        timezone: "America/Edmonton"
      });
      if (request.method === "GET" && url.pathname === "/api/operations") {
        await owner();
        return send(200, {
          hosted: Boolean(publicOrigin),
          lastBackgroundSync,
          backgroundError,
          backupLimitMb: 128,
          configured: (await store.connection()).configured,
          connected: (await store.connection()).connected
        });
      }
      const detailPath = url.pathname.match(/^\/api\/transactions\/([a-zA-Z0-9_-]+)$/);
      if (request.method === "GET" && detailPath) return send(200, {
        transaction: await book.transaction(detailPath[1])
      });
      const receiptListPath = url.pathname.match(/^\/api\/expenses\/([a-zA-Z0-9_-]+)\/receipts$/);
      if (request.method === "GET" && receiptListPath) return send(200, {
        receipts: await receipts[workspace].list(receiptListPath[1])
      });
      const receiptDownload = url.pathname.match(/^\/api\/receipts\/([a-zA-Z0-9-]+)$/);
      if (request.method === "GET" && receiptDownload) {
        const file = await receipts[workspace].get(receiptDownload[1]);
        response.setHeader("Content-Type", file.mime);
        response.setHeader("Content-Disposition", `attachment; filename="receipt${file.mime === "application/pdf" ? ".pdf" : file.mime === "image/png" ? ".png" : ".jpg"}"; filename*=UTF-8''${encodeURIComponent(file.name).replace(/'/g, "%27")}`);
        response.writeHead(200);
        response.end(file.data);
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/state") {
        if (!capabilities.financeRead && !capabilities.sales) fail("Your role cannot access the financial workspace.", 403);
        const state = await book.state();
        return send(200, capabilities.financeRead ? state : salesState(state));
      }
      if (request.method === "GET" && ["/api/woocommerce/settings", "/api/woocommerce"].includes(url.pathname)) {
        await owner();
        return send(200, await store.connection());
      }
      if (request.method === "GET" && url.pathname === "/api/woocommerce/bridge-download") {
        await owner();
        let archive;
        try {
          archive = readFileSync(fileURLToPath(new URL("../artifacts/opentin-minute-book-bridge.zip", import.meta.url)));
        } catch (error) {
          if (error.code === "ENOENT") fail("The bridge archive has not been built yet.", 404);
          throw error;
        }
        response.setHeader("Content-Type", "application/zip");
        response.setHeader("Content-Disposition", 'attachment; filename="opentin-minute-book-bridge.zip"');
        response.writeHead(200);
        response.end(archive);
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/export") {
        permit("export");
        const csv = await book.csv(filters);
        response.setHeader("Content-Type", "text/csv; charset=utf-8");
        response.setHeader("Content-Disposition", 'attachment; filename="opentin-minute-book-' + workspace + '.csv"');
        response.writeHead(200);
        response.end(csv);
        return;
      }
      if (request.method === "POST") {
        if (publicOrigin && origin !== publicOrigin) fail("Use the secure Minute Book site to submit changes.", 403);
        if (request.headers["x-minute-book"] !== "1") fail("The Minute Book request header is required.", 403);
        const gstPart = /^\/api\/gst\/files\/[A-Za-z0-9_-]{1,100}\/intake\/uploads\/[A-Za-z0-9_-]{1,100}\/parts\//.test(url.pathname);
        if (gstPart) {
          if (!origin) fail("The request Origin is required.", 403);
          if (auth) user = await auth.requireUser(request);
          await gstApi(request, response, url, { user, send, reauthorize: () => auth.requireUser(request) });
          return;
        }
        if (!/^application\/json(?:\s*;.*)?$/i.test(request.headers["content-type"] || "")) fail("Send application/json.", 415);
        const gstUpload = /^\/api\/gst\/files\/[A-Za-z0-9_-]{1,100}\/(?:import\/(?:preview|commit)|documents)$/.test(url.pathname);
        const gstReview = /^\/api\/gst\/files\/[A-Za-z0-9_-]{1,100}\/intake\/review$/.test(url.pathname);
        const limit = gstReview ? 2 * 1024 * 1024 : gstUpload ? 8 * 1024 * 1024 : receiptListPath ? 6 * 1024 * 1024 : bodyLimit;
        if (Number(request.headers["content-length"] || 0) > limit) fail("Request is too large.", 413);
        const body = await readBody(request, limit);
        if (!anonymous && auth) user = await auth.requireUser(request);
        if (!anonymous && await accountingApi(request, response, url, { user, body, send })) return;
        if (!anonymous && await gstApi(request, response, url, { user, body, send })) return;
        if (anonymous) {
          if (!auth) fail("Authentication is disabled only in this test fixture.", 404);
          const result = await auth[url.pathname.endsWith("/setup") ? "setup" : "login"](body);
          response.setHeader("Set-Cookie", auth.cookie(result.token));
          return send(200, {
            user: result.user
          });
        }
        if (url.pathname === "/api/auth/logout") {
          const result = identity ? await identity.logout(request) : (await auth?.logout(request), {});
          response.setHeader("Set-Cookie", auth?.clearCookie() || "");
          return send(200, { ok: true, signOutUrl: result.location || null });
        }
        if (url.pathname === "/api/auth/identities" || url.pathname === "/api/auth/identities/unlink") {
          await owner();
          return send(200, await identity[url.pathname.endsWith("/unlink") ? "unlink" : "link"](body, user));
        }
        if (/^\/api\/expenses(?:\/|$)/.test(url.pathname)) permit(receiptListPath ? "financeRead" : "financeWrite");
        if (/^\/api\/cash\//.test(url.pathname)) permit("cash");
        if (/^\/api\/(sales|quote|payments|sync)(?:\/|$)/.test(url.pathname)) permit("sales");
        if (url.pathname === "/api/auth/password") {
          const result = await auth.changePassword(body, user, request);
          response.setHeader("Set-Cookie", auth.cookie(result.token));
          return send(200, {
            user: result.user
          });
        }
        if (url.pathname === "/api/workspace/reconcile") {
          await owner();
          if (!integrationsEnabled) fail("Live store connections are disabled in this workspace.", 409);
          return send(200, await store.reconcileFinancialEvents());
        }
        if (url.pathname === "/api/team") {
          await owner();
          return send(201, {
            user: await auth.addUser(body, user)
          });
        }
        const teamPath = url.pathname.match(/^\/api\/team\/([a-zA-Z0-9-]+)$/);
        if (teamPath) {
          await owner();
          return send(200, {
            user: await auth.updateUser(teamPath[1], body, user)
          });
        }
        if (url.pathname === "/api/business") {
          await owner();
          const settings = await auth.saveBusinessSettings(body, user);
          configureBusinessTimezone(settings.timezone);
          return send(200, settings);
        }
        if (url.pathname === "/api/backup") {
          await owner();
          if (!auth) fail("Backups require an owner account.", 409);
          if (backupBusy) fail("A backup is already being prepared.", 409);
          backupBusy = true;
          try {
            const archive = await makeBackup({
              databases: {
                "minute-book.sqlite": ledger.database,
                "store.sqlite": store.database,
                "accounts.sqlite": auth.database
              },
              settingsPath,
              settingsKey,
              password: body.passphrase
            });
            await audit("backup.export");
            response.setHeader("Content-Type", "application/octet-stream");
            response.setHeader("Content-Disposition", 'attachment; filename="opentin-minute-book.otmb"');
            response.writeHead(200);
            response.end(archive);
            return;
          } finally {
            backupBusy = false;
          }
        }
        if (receiptListPath) {
          const receipt = await receipts[workspace].save(receiptListPath[1], body, user);
          await audit("receipt.add", receipt.id);
          return send(201, {
            receipt
          });
        }
        const reversalPath = url.pathname.match(/^\/api\/expenses\/([a-zA-Z0-9_-]+)\/reverse$/);
        if (reversalPath) {
          await owner();
          const result = await book.reverseExpense(reversalPath[1], body);
          await audit("expense.reverse", reversalPath[1]);
          return send(201, result);
        }
        if (url.pathname === "/api/cash/open") {
          const result = await book.openCash(body, user);
          await audit("cash.open", result.session.id);
          return send(201, result);
        }
        if (url.pathname === "/api/cash/move") {
          const result = await book.moveCash(body, user);
          await audit("cash.move", result.session.id);
          return send(201, result);
        }
        if (url.pathname === "/api/cash/close") {
          await owner();
          const result = await book.closeCash(body, user);
          await audit("cash.close", result.session.id);
          return send(200, result);
        }
        if (url.pathname === "/api/woocommerce/settings") {
          await owner();
          const result = await store.saveSettings(body);
          await audit("connection.update");
          return send(200, result);
        }
        if (url.pathname === "/api/woocommerce/test") {
          await owner();
          return send(200, await store.testConnection());
        }
        if (url.pathname === "/api/woocommerce/refresh") {
          await owner();
          return send(200, await store.refresh());
        }
        if (url.pathname === "/api/expenses") {
          if (body.receivingId !== undefined) {
            const id = workspaceRecordId(body.receivingId);
            const source = receivingLookup ? await receivingLookup(workspace, id) : workspace === "store" ? await woo.receiving(id) : null;
            if (!source) fail("Inventory references are unavailable in this workspace.", 409);
            validateReceiving(source, id);
          }
          const result = await book.expense(body);
          await audit("expense.create", result.transaction.id);
          return send(201, result);
        }
        if (url.pathname === "/api/sales") {
          const result = await book.sale(body, { actorId: user?.id });
          await audit("sale.create", result.transaction.id);
          return send(201, result);
        }
        if (url.pathname === "/api/quote" && workspace === "store") return send(200, await store.quote(body));
        if (url.pathname === "/api/sync") {
          if (workspace === "store") fail("Store inventory is completed from its paid sale. Demo sync cannot write to WooCommerce.", 409);
          return send(200, await ledger.sync(body));
        }
        const refreshPath = url.pathname.match(/^\/api\/payments\/([a-zA-Z0-9-]+)\/refresh$/);
        if (refreshPath && workspace === "store") return send(200, await store.refreshSale(refreshPath[1]));
        const completePath = url.pathname.match(/^\/api\/sales\/([a-zA-Z0-9-]+)\/complete$/);
        const cancelPath = url.pathname.match(/^\/api\/sales\/([a-zA-Z0-9-]+)\/cancel$/);
        if(cancelPath) {
          if(workspace!=="store" || Object.keys(body).length)fail("Choose an existing store sale with an empty cancellation request.");
          const result=await store.cancelSale(cancelPath[1]);
          await audit("sale.cancel",cancelPath[1]);return send(200,result);
        }
        if (completePath && workspace === "store") {
          const result = await store.completeSale(completePath[1]);
          await audit("sale.complete", completePath[1]);
          return send(200, result);
        }
        const paymentPath = url.pathname.match(/^\/api\/payments\/([a-zA-Z0-9-]+)\/simulate$/);
        if (paymentPath && workspace === "store") {
          if (!localTestCommerce) fail("Store payments must be verified through WooCommerce.", 409);
          await localTestCommerce.settleTestPayment(paymentPath[1]);
          return send(200, await store.refreshSale(paymentPath[1]));
        }
        if (paymentPath) return send(200, await ledger.simulatePayment(paymentPath[1], body));
      }
      fail("Endpoint not found.", 404);
    } catch (error) {
      request.resume();
      if (!error.status) console.error("Minute Book request failed:", error.code || error.name);
      if (response.headersSent) {
        response.end();
        return;
      }
      send(error.status || 500, {
        error: error.status ? error.message : "The request could not be saved. Please try again.",
        ...(error.transaction ? {
          transaction: error.transaction,
          requiresReconciliation: Boolean(error.requiresReconciliation)
        } : {})
      });
    }
  });
  server.requestTimeout = inventoryGateway || analyticsGateway || crmGateway ? 60000 : 15000;
  server.headersTimeout = 10000;
  let closing;
  return {
    server,
    close: () => closing ||= (async () => {
      if (background) clearInterval(background);
      await intakeJobs?.close();
      await new Promise((resolveClose, reject) => server.close(error => error && error.code !== "ERR_SERVER_NOT_RUNNING" ? reject(error) : resolveClose()));
      await backgroundTask;
      await ledger.close();
      await store.close();
      await auth?.close();
    })().catch(error => { closing = null; throw error; })
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const port = Number(process.env.PORT || process.env.MINUTE_BOOK_PORT || 4318);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be a valid port.");
    const host = process.env.MINUTE_BOOK_HOST || (process.env.DYNO ? "0.0.0.0" : "127.0.0.1");
    if (!["127.0.0.1", "localhost", "::1"].includes(host) && !process.env.MINUTE_BOOK_PUBLIC_ORIGIN) throw new Error("Set MINUTE_BOOK_PUBLIC_ORIGIN before allowing remote access.");
    const app = await createApp();
    app.server.on("error", async error => {
      console.error("Minute Book server failed:", error.code || error.name);
      await app.close();
      process.exitCode = 1;
    });
    app.server.listen(port, host, () => console.log(`Minute Book: ${process.env.MINUTE_BOOK_PUBLIC_ORIGIN || `http://127.0.0.1:${port}`}`));
    let closing = false;
    for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => {
      if (closing) return;
      closing = true;
      app.close().then(() => process.exit(0)).catch(error => {
        console.error("Minute Book shutdown failed:", error.code || error.name);
        process.exit(1);
      });
    });
  } catch (error) {
    console.error("Minute Book startup failed:", error.code || error.name);
    process.exitCode = 1;
  }
}
