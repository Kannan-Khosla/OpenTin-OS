import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, createHmac } from 'node:crypto';
import { createInventoryServiceClient, deriveInventoryServiceKeys } from '../server/inventory-service-client.mjs';

const settingsKey = Buffer.alloc(32, 23).toString('base64'); // Invented fixture seed only.
const key = 'L21.3A invented counter service key only 2026';
const actorId = '90000000-0000-4000-8000-000000000001';
const path = '/_services/inventory/v1/readiness';
const baseOptions = { service: 'opentin-books-counter', purpose: 'stock.counter', key, actorType: 'human', actorId };

async function fixture(t, handler) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return createInventoryServiceClient({ target: `http://127.0.0.1:${server.address().port}`, ...baseOptions });
}

test('persistent service keys are distinct, deterministic, and absent without a persistent seed', () => {
  const derived = deriveInventoryServiceKeys(settingsKey);
  assert.deepEqual(derived, deriveInventoryServiceKeys(settingsKey));
  assert.equal(new Set(Object.values(derived)).size, 3);
  assert.equal(derived.OPENTIN_SERVICE_COUNTER_KEY, createHmac('sha256', settingsKey).update('opentin-inventory-service:v1:opentin-books-counter:stock.counter').digest('base64url'));
  assert.ok(Object.values(derived).every(value => Buffer.byteLength(value) >= 32));
  assert.ok(Object.values(deriveInventoryServiceKeys('')).every(value => value === ''));
  assert.throws(() => deriveInventoryServiceKeys('short'), /persistent settings key/);
  assert.notDeepEqual(derived, deriveInventoryServiceKeys(Buffer.alloc(32, 24).toString('base64')));
});

test('client signs a fresh request-bound assertion without browser credentials for each retry', async t => {
  const nonces = new Set();
  let firstClaims;
  const client = await fixture(t, async (request, response) => {
    assert.equal(request.url, path);
    assert.equal(request.method, 'GET');
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    assert.equal(body.length, 0);
    const [payload, signature] = request.headers['x-opentin-service'].split('.');
    assert.equal(signature, createHmac('sha256', key).update('opentin-inventory-service:v1\n' + payload).digest('hex'));
    const claims = JSON.parse(Buffer.from(payload, 'base64url'));
    assert.deepEqual(Object.keys(claims).sort(), ['v', 'aud', 'service', 'purpose', 'operation', 'method', 'path', 'bodySha256', 'iat', 'exp', 'nonce', 'actorType', 'actorId'].sort());
    assert.equal(claims.bodySha256, createHash('sha256').update(body).digest('hex'));
    assert.equal(claims.actorId, actorId);
    assert.equal(claims.actorType, 'human');
    assert.equal(claims.exp - claims.iat, 15);
    assert.equal(request.headers.cookie, undefined);
    assert.equal(request.headers['x-opentin-identity'], undefined);
    assert.ok(!nonces.has(claims.nonce)); nonces.add(claims.nonce);
    firstClaims ||= claims;
    assert.equal(firstClaims.bodySha256, claims.bodySha256);
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"protocolVersion":1,"stockCommandsImplemented":false}');
  });
  for (let attempt = 0; attempt < 2; attempt++) assert.deepEqual(await client.readiness(), { protocolVersion: 1, stockCommandsImplemented: false });
  assert.equal(nonces.size, 2);
});

test('client refuses public targets, unknown principals and invalid stable actors', () => {
  for (const target of ['https://127.0.0.1:9000', 'http://localhost:9000', 'http://127.0.0.1:9000/path', 'http://user@127.0.0.1:9000', 'http://127.0.0.1:9000/?x=1'])
    assert.throws(() => createInventoryServiceClient({ target, ...baseOptions }), /private loopback/);
  for (const override of [{ service: 'unknown' }, { purpose: 'stock.website' }, { actorType: 'owner' }, { actorId: 'owner' }, { key: 'short' }])
    assert.throws(() => createInventoryServiceClient({ target: 'http://127.0.0.1:9000', ...baseOptions, ...override }), /service configuration/);
});

test('client rejects redirects, errors, oversized and untruthful readiness responses with safe errors', async t => {
  for (const [status, type, body] of [[302, 'application/json', '{}'], [401, 'application/json', 'secret must not echo'], [200, 'text/plain', '{}'], [200, 'application/json', '{broken'], [200, 'application/json', 'x'.repeat(65537)], [200, 'application/json', '{"protocolVersion":1,"stockCommandsImplemented":"true"}']]) {
    const client = await fixture(t, (request, response) => { response.writeHead(status, { 'Content-Type': type, Location: 'http://127.0.0.1:1/never' }); response.end(body); });
    await assert.rejects(client.readiness(), error => error.message === 'Private Inventory service request failed.' && !error.message.includes(key));
  }
});

test('client bounds a stalled peer with a wall-clock deadline', { timeout: 10000 }, async t => {
  const client = await fixture(t, () => {});
  const start = Date.now();
  await assert.rejects(client.readiness(), error => error.message === 'Private Inventory service request failed.');
  assert.ok(Date.now() - start < 9000);
});

test('stock commands sign the exact posted body and use fresh assertions on retry', async t => {
  const seen = [];
  const client = await fixture(t, async (request, response) => {
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const [encoded, signature] = request.headers['x-opentin-service'].split('.');
    const claims = JSON.parse(Buffer.from(encoded, 'base64url'));
    assert.equal(signature, createHmac('sha256', key).update('opentin-inventory-service:v1\n' + encoded).digest('hex'));
    assert.equal(request.method, 'POST');
    assert.equal(request.url, '/_services/inventory/v1/reservations');
    assert.equal(claims.operation, 'stock.reserve');
    assert.equal(claims.bodySha256, createHash('sha256').update(body).digest('hex'));
    seen.push({ body: body.toString(), nonce: claims.nonce });
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"state":"reserved"}');
  });
  const body = { saleId: actorId, lines: [{ saleLineId: 'A', quantity: 2 }] };
  assert.deepEqual(await client.reserve(body), { state: 'reserved' });
  await client.reserve(body);
  assert.equal(seen[0].body, seen[1].body);
  assert.notEqual(seen[0].nonce, seen[1].nonce);
  await assert.rejects(client.reserve({ huge: 'x'.repeat(65536) }));
});
