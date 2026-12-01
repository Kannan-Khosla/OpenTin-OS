import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { createAuth } from '../server/auth.mjs';
import { openDatabase } from '../server/database.mjs';
import { createApp } from '../server/index.mjs';
import { createStoreLedger } from '../server/store-ledger.mjs';
import { createInventoryServiceClient, deriveInventoryServiceKeys } from '../server/inventory-service-client.mjs';
import { createLocalTestCommerce } from './local-test-commerce.mjs';
import { createNativeTestCommerce } from './native-test-commerce.mjs';

if (process.env.DYNO) throw Error('This demonstration must stay local.');
const books = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const inventory = resolve(books, '../Opentin Inventory');
const root = process.env.OPENTIN_LOCAL_CHECKOUT_DIR || mkdtempSync(join(tmpdir(), 'opentin-checkout-'));
const nativeRoot = process.env.OPENTIN_LOCAL_NATIVE_FIXTURE_DIR;
if (nativeRoot && !nativeRoot.startsWith('/private/tmp/opentin-wcpay-pg-')) throw Error('Choose the owned native test fixture.');
const native = nativeRoot ? JSON.parse(readFileSync(join(nativeRoot, 'connection.json'), 'utf8')) : null;
const databaseUrl = native?.databaseUrl || '';
const namespacePrefix = native ? 'minute_book_native_checkout' : 'minute_book';
mkdirSync(root, { recursive: true, mode: 0o700 });
const path = join(root, 'settings.json');
const settings = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {
  settingsKey: randomBytes(32).toString('base64'), identitySecret: randomBytes(32).toString('base64url'),
  authorityInstanceId: randomUUID(), commerceInstanceId: randomUUID(), username: 'local-admin@example.test', password: randomBytes(21).toString('base64url'),
  setupToken: randomBytes(32).toString('base64url'),
};
if (native) Object.assign(settings, { authorityInstanceId:native.authority.instanceId, commerceInstanceId:native.commerceInstanceId, products:native.products, nativeWoo:true });
writeFileSync(path, JSON.stringify(settings), { mode: 0o600 });
const freePort = async () => {
  const listener = createServer(); await new Promise((ok, no) => { listener.once('error', no); listener.listen(0, '127.0.0.1', ok); });
  const port = listener.address().port; await new Promise(ok => listener.close(ok)); return port;
};
const port = Number(process.env.OPENTIN_LOCAL_PORT || await freePort());
const apiPort = await freePort(); const origin = `http://127.0.0.1:${port}`; const target = `http://127.0.0.1:${apiPort}`;
const keys = deriveInventoryServiceKeys(settings.settingsKey);
const env = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: '/private/tmp', LANG: 'en_US.UTF-8', NODE_ENV: 'test', APP_ENV: 'test',
  PYTHONPATH: join(inventory, 'backend'), PYTHON_DOTENV_DISABLED: '1', PYTHONDONTWRITEBYTECODE: '1',
  DATABASE_URL: databaseUrl || 'sqlite:///' + join(root, 'inventory.sqlite'), OPENTIN_OS_MODE: 'true', AUTH_REQUIRED: 'true',
  ...(native ? { OPENTIN_INVENTORY_SCHEMA:'opentin_native_checkout',OPENTIN_CHECKOUT_WCPAY_ACCOUNT_ID:native.paymentAccountId } : {}),
  OPENTIN_OS_INTERNAL_SECRET: settings.identitySecret, ...keys, OPENTIN_OS_INTEGRATIONS: 'disabled', OPENTIN_OS_INTEGRATIONS_ENABLED: 'false',
  MINUTE_BOOK_INTEGRATIONS: 'disabled', MINUTE_BOOK_ACCOUNTING_CONNECTIONS: 'disabled',
  OPENTIN_LOCAL_CHECKOUT_DIR: root, OPENTIN_LOCAL_API_PORT: String(apiPort) };
const python = process.env.OPENTIN_PYTHON || '/private/tmp/opentin-local-20261128-6m2ds4t4/venv31214/bin/python';
const child = spawn(python, [join(books, 'development/local-checkout-api.py')], { cwd: join(inventory, 'backend'), env, stdio: ['ignore', 'inherit', 'inherit'] });
let app, merchantDb, stopping = false;
async function stop() { if (stopping) return; stopping = true; await app?.close(); await merchantDb?.close(); child.kill('SIGTERM'); }
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void stop());
child.once('error', error => { console.error(error.message); void stop(); process.exitCode = 1; });
child.once('exit', code => { if (!stopping) { console.error('Local Inventory stopped:', code); void stop(); process.exitCode = 1; } });
try {
  let ready = false;
  for (let i = 0; i < 80 && child.exitCode === null; i++) {
    try { ready = (await fetch(target + '/health', { signal: AbortSignal.timeout(500) })).ok; } catch {}
    if (ready) break;
    await new Promise(done => setTimeout(done, 250));
  }
  if (!ready) throw Error('The isolated Inventory API did not start.');
  process.env.NODE_ENV = 'test'; process.env.MINUTE_BOOK_INTEGRATIONS = 'disabled'; process.env.MINUTE_BOOK_ACCOUNTING_CONNECTIONS = 'disabled';
  process.env.OPENTIN_GST_PYTHON = python;
  process.env.TMPDIR = '/private/tmp';
  const authPath = join(root, 'accounts.sqlite');
  const auth = await createAuth({ dbPath: authPath, databaseUrl, namespace:namespacePrefix + '_auth', setupToken:settings.setupToken });
  if (!(await auth.users()).length) await auth.setup({ username: settings.username, displayName: 'Local test owner', password: settings.password, ...(settings.setupToken ? {setupToken:settings.setupToken} : {}) });
  const owner = (await auth.users()).find(user => user.username === settings.username); await auth.close();
  const clientForActor = actorId => createInventoryServiceClient({ target, service: 'opentin-books-counter', purpose: 'stock.counter', actorType: 'human', actorId, key: keys.OPENTIN_SERVICE_COUNTER_KEY });
  const stock = { clientForActor, catalogueActorId: owner.id };
  merchantDb = await openDatabase({ dbPath: join(root, 'test-shop.sqlite'), databaseUrl, namespace:namespacePrefix + '_auth' });
  const commerce = native ? await createNativeTestCommerce({ database:merchantDb, config:native, settingsKey:settings.settingsKey, origin })
    : await createLocalTestCommerce({ database: merchantDb, stockCatalogue: () => clientForActor(owner.id).catalogue(), origin });
  const storePath = join(root, 'store.sqlite');
  const prepared = await createStoreLedger({ dbPath: storePath, databaseUrl, namespace:namespacePrefix + '_store', woo: commerce, inventoryStock: stock });
  await prepared.refresh(); await prepared.close();
  app = await createApp({ dbPath: join(root, 'books.sqlite'), storeDbPath: storePath, authDbPath: authPath, seed: false,
    databaseUrl, namespacePrefix, setupToken:settings.setupToken,
    settingsKey: settings.settingsKey, publicOrigin:'', accountingProvider:'quickbooks', integrationsEnabled: false, accountingConnectionsEnabled: false,
    localTestCommerce: commerce, ...(native ? { inventoryCheckoutEnabled:true } : { inventoryStock:stock }), inventoryTarget: target, inventorySecret: settings.identitySecret,
    inventoryUrl: origin + '/inventory/', booksUrl: origin + '/', identityEnv: {},
    staticDirectory: process.env.OPENTIN_LOCAL_BOOKS_DIST || join(books, 'dist'), inventoryDirectory: process.env.OPENTIN_LOCAL_INVENTORY_DIST || join(inventory, 'frontend/dist') });
  await new Promise((ok, no) => { app.server.once('error', no); app.server.listen(port, '127.0.0.1', ok); });
  writeFileSync(join(root, 'LOCAL_TEST_LOGIN.txt'), `URL: ${origin}/#checkout\nUsername: ${settings.username}\nPassword: ${settings.password}\nInvented data; simulated payments only. No external integrations.\n`, { mode: 0o600 });
  writeFileSync(join(root, 'runtime.json'), JSON.stringify({ url: origin, gatewayPid: process.pid, apiPid: child.pid, root, nativeWoo:Boolean(native), storage:native?'postgresql':'sqlite', transactions: 'simulated-only', integrations: 'disabled' }), { mode: 0o600 });
  console.log(`OpenTin local checkout ready: ${origin}/#checkout\nTest login file: ${join(root, 'LOCAL_TEST_LOGIN.txt')}\nSIMULATED PAYMENTS ONLY · NO EXTERNAL CONNECTIONS`);
} catch (error) { console.error(error); await stop(); process.exitCode = 1; }
