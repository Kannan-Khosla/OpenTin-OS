import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve, join } from "node:path";
import { createHmac, randomBytes } from "node:crypto";
import { deriveInventoryServiceKeys } from "../server/inventory-service-client.mjs";
import { analyticsSalesKey } from '../server/analytics-sales.mjs';

export const root = fileURLToPath(new URL("..", import.meta.url));
export const inventoryRoot = process.env.OPENTIN_INVENTORY_ROOT || (existsSync(join(root, "inventory/backend")) ? join(root, "inventory") : resolve(root, "../Opentin Inventory"));
export const backend = join(inventoryRoot, "backend");
export const analyticsRoot = join(root,'analytics');
export const crmRoot=join(root,'crm');

export function crmEnvironment(secret){
  const data=process.env.MINUTE_BOOK_DATA_DIR || join(root,'data');
  const database=process.env.OPENTIN_CRM_DATABASE_URL || process.env.DATABASE_URL || `sqlite:///${join(data,'crm.sqlite')}`;
  const origin=process.env.MINUTE_BOOK_PUBLIC_ORIGIN || `http://127.0.0.1:${process.env.PORT || process.env.MINUTE_BOOK_PORT || 4318}`;
  if(typeof secret!=='string'||Buffer.byteLength(secret)<32)throw Error('CRM requires a private service secret.');
  if(process.env.DYNO&&(!/^postgres(?:ql)?(?:\+psycopg)?:\/\//.test(database)||!origin.startsWith('https://')))throw Error('Hosted CRM requires PostgreSQL and the public HTTPS origin.');
  return {OPENTIN_CRM_DATABASE_URL:database,OPENTIN_CRM_PUBLIC_ORIGIN:origin,OPENTIN_CRM_INTERNAL_SECRET:secret,
    OPENTIN_CRM_DATABASE_CA_FILE:process.env.OPENTIN_CRM_DATABASE_CA_FILE || '/usr/lib/ssl/certs/ca-certificates.crt'};
}

export function analyticsEnvironment(secret) {
  const connected=process.env.OPENTIN_ANALYTICS_CONNECTIONS==='enabled';
  const settingsKey=process.env.MINUTE_BOOK_SETTINGS_KEY || secret;
  const data=process.env.MINUTE_BOOK_DATA_DIR || join(root,'data');
  const database=process.env.OPENTIN_ANALYTICS_DATABASE_URL || process.env.DATABASE_URL || `sqlite:///${join(data,'analytics.sqlite')}`;
  const origin=process.env.MINUTE_BOOK_PUBLIC_ORIGIN || `http://127.0.0.1:${process.env.PORT || process.env.MINUTE_BOOK_PORT || 4318}`;
  if(typeof secret!=='string'||Buffer.byteLength(secret)<32)throw Error('Analytics requires a private service secret.');
  if((process.env.DYNO || connected)&&!process.env.MINUTE_BOOK_SETTINGS_KEY)throw Error('Analytics requires a persistent settings key.');
  if(process.env.DYNO && (!/^postgres(?:ql)?(?:\+psycopg)?:\/\//.test(database)||!origin.startsWith('https://')))throw Error('Hosted Analytics requires PostgreSQL and the public HTTPS origin.');
  const env={PATH:process.env.PATH,HOME:process.env.HOME,TMPDIR:process.env.TMPDIR,LANG:process.env.LANG,
    PYTHONUNBUFFERED:'1',PYTHONDONTWRITEBYTECODE:'1',
    OPENTIN_ANALYTICS_INTERNAL_SECRET:secret,OPENTIN_ANALYTICS_DATABASE_URL:database,OPENTIN_ANALYTICS_PUBLIC_ORIGIN:origin,
    OPENTIN_ANALYTICS_DATABASE_CA_FILE:process.env.OPENTIN_ANALYTICS_DATABASE_CA_FILE || '/usr/lib/ssl/certs/ca-certificates.crt',
    OPENTIN_ANALYTICS_SESSION_KEY:createHmac('sha256',settingsKey).update('opentin-analytics-session-v1').digest('hex'),
    OPENTIN_ANALYTICS_SALES_URL:`http://127.0.0.1:${process.env.PORT || process.env.MINUTE_BOOK_PORT || 4318}/internal/analytics-sales`,
    OPENTIN_ANALYTICS_SALES_KEY:analyticsSalesKey(secret),
    OPENTIN_ANALYTICS_DATA_DIR:join(data,'analytics'),OPENTIN_SEO_DIR:process.env.OPENTIN_ANALYTICS_SEO_DIR || join(data,'analytics','seo'),
    OPENTIN_LIVE_GOOGLE:connected?'1':'0',OPENTIN_LIVE_RESEND:connected?'1':'0',OPENTIN_RESEND_WRITES:'0',
    OPENTIN_GA4_PROPERTY_ID:connected?(process.env.OPENTIN_ANALYTICS_GA4_PROPERTY_ID||''):'',
    OPENTIN_GSC_SITE:connected?(process.env.OPENTIN_ANALYTICS_GSC_SITE||'https://opentin.ca/'):'',
    GOOGLE_APPLICATION_CREDENTIALS:connected?(process.env.OPENTIN_ANALYTICS_GOOGLE_KEY_FILE||''):'',
    OPENTIN_ANALYTICS_GOOGLE_CREDENTIALS_JSON:connected?(process.env.OPENTIN_ANALYTICS_GOOGLE_CREDENTIALS_JSON||''):'',
    RESEND_API_KEY:connected?(process.env.OPENTIN_ANALYTICS_RESEND_API_KEY||''):'',
  };
  if(process.env.DYNO)env.DYNO=process.env.DYNO;
  return env;
}

export function inventoryEnvironment(secret = randomBytes(32).toString("base64url")) {
  const connected = process.env.OPENTIN_OS_INTEGRATIONS === "enabled";
  if ((process.env.DYNO || connected) && !process.env.MINUTE_BOOK_SETTINGS_KEY) throw new Error("A persistent MINUTE_BOOK_SETTINGS_KEY is required for hosted or connected OpenTin OS.");
  const env = {
    ...process.env,
    ...deriveInventoryServiceKeys(process.env.MINUTE_BOOK_SETTINGS_KEY || ""),
    PYTHONUNBUFFERED: "1",
    DATABASE_URL: process.env.OPENTIN_INVENTORY_DATABASE_URL || process.env.DATABASE_URL || `sqlite:///${join(process.env.MINUTE_BOOK_DATA_DIR || join(root, "data"), "inventory.sqlite")}`,
    APP_ENV: process.env.DYNO ? "production" : "development",
    OPENTIN_OS_MODE: "true",
    OPENTIN_OS_INTERNAL_SECRET: secret,
    OPENTIN_OS_INTEGRATIONS_ENABLED: String(connected),
    OPENTIN_INVENTORY_SCHEMA: "opentin_inventory",
    AUTH_REQUIRED: "true",
    AUTH_CSRF_SECRET: secret,
    REGISTRATION_ENABLED: "false",
    BACKEND_CORS_ORIGINS: process.env.MINUTE_BOOK_PUBLIC_ORIGIN || `http://127.0.0.1:${process.env.PORT || process.env.MINUTE_BOOK_PORT || 4318}`,
    WOOCOMMERCE_CONFIGURATION_ENCRYPTION_KEY: createHmac("sha256", process.env.MINUTE_BOOK_SETTINGS_KEY || secret).update("opentin-inventory-configuration-v1").digest("base64url"),
  };
  if (!connected) Object.assign(env, {
    WOOCOMMERCE_BASE_URL: "", WOOCOMMERCE_CONSUMER_KEY: "", WOOCOMMERCE_CONSUMER_SECRET: "",
    WOOCOMMERCE_READ_ENABLED: "false", WOOCOMMERCE_READ_ONLY: "true",
    WOOCOMMERCE_WRITEBACK_ENABLED: "false", WOOCOMMERCE_WRITEBACK_DRY_RUN: "true",
    WOOCOMMERCE_WEBHOOK_ENABLED: "false", WOOCOMMERCE_ORDER_RECONCILIATION_ENABLED: "false",
    WOOCOMMERCE_STOCK_SYNC_JOBS_ENABLED: "false", WOOCOMMERCE_DAILY_FULL_STOCK_SYNC_ENABLED: "false",
    WOOCOMMERCE_PRODUCTION_STOCK_AUTHORITY: "disabled", WOOCOMMERCE_ENVIRONMENT: "development",
    WOOCOMMERCE_ALLOW_STOCK_WRITE: "false", WOOCOMMERCE_ALLOW_ORDER_STATUS_WRITE: "false",
    WOOCOMMERCE_ALLOW_PRODUCT_METADATA_WRITE: "false", WOOCOMMERCE_ALLOW_CUSTOMER_WRITE: "false",
    WOOCOMMERCE_ALLOW_COUPON_WRITE: "false", WOOCOMMERCE_ALLOW_REFUND_WRITE: "false", WOOCOMMERCE_ALLOW_DELETE: "false",
    OPERATIONS_ALERT_WEBHOOK_URL: "", SMTP_HOST: "", SMTP_USERNAME: "", SMTP_PASSWORD: "",
    GOOGLE_REPORTS_CLIENT_ID: "", GOOGLE_REPORTS_CLIENT_SECRET: "", GOOGLE_REPORTS_REFRESH_TOKEN: "",
    ROUTE_GEO_PROVIDER: "disabled", ROUTE_MAP_PROVIDER: "disabled", ROUTE_OPTIMIZATION_PROVIDER: "disabled",
  });
  return env;
}
