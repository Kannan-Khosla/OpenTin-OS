import test from 'node:test';
import assert from 'node:assert/strict';
import { api } from '../src/ledger.js';

function mockResponse(t, response) {
  const fetch = globalThis.fetch;
  const window = globalThis.window;
  const events = new EventTarget();
  globalThis.fetch = async () => response;
  globalThis.window = events;
  t.after(() => { globalThis.fetch = fetch; globalThis.window = window; });
  return events;
}

test('an HTML gateway failure preserves HTTP status and gives safe recovery text', async t => {
  mockResponse(t, new Response('<html>private proxy diagnostics</html>', { status: 502 }));
  await assert.rejects(api('/state', undefined, 'store'), error => {
    assert.equal(error.status, 502);
    assert.match(error.message, /try again/i);
    assert.doesNotMatch(error.message, /private|json|unexpected token/i);
    return true;
  });
});

test('an HTML unauthorized response expires the session without relying on JSON', async t => {
  const events = mockResponse(t, new Response('<html>Sign in</html>', { status: 401 }));
  let expired = 0;
  events.addEventListener('minute-book-session-expired', () => expired++);
  await assert.rejects(api('/state', undefined, 'store'), error => error.status === 401);
  assert.equal(expired, 1);
});

test('an empty error response still provides its HTTP status', async t => {
  mockResponse(t, new Response('', { status: 503 }));
  await assert.rejects(api('/state', undefined, 'store'), error => error.status === 503 && /try again/i.test(error.message));
});

test('structured reconciliation failures retain their recovery metadata', async t => {
  const transaction = { id: 'local-fixture', status: 'pending' };
  mockResponse(t, Response.json({ error: 'Review this transaction before retrying.', transaction, requiresReconciliation: true }, { status: 409 }));
  await assert.rejects(api('/transactions', {}, 'store'), error => {
    assert.equal(error.status, 409);
    assert.deepEqual(error.transaction, transaction);
    assert.equal(error.requiresReconciliation, true);
    assert.equal(error.message, 'Review this transaction before retrying.');
    return true;
  });
});

test('a rejected sign-in does not broadcast expiration of an existing session', async t => {
  const events = mockResponse(t, Response.json({ error: 'Sign-in failed.' }, { status: 401 }));
  let expired = 0;
  events.addEventListener('minute-book-session-expired', () => expired++);
  await assert.rejects(api('/auth/login', {}, 'store'), error => error.status === 401);
  assert.equal(expired, 0);
});

test('malformed successful JSON gives an explicit recoverable protocol error', async t => {
  mockResponse(t, new Response('<html>Not the API</html>', { status: 200 }));
  await assert.rejects(api('/state', undefined, 'store'), error => {
    assert.equal(error.status, 200);
    assert.match(error.message, /response/i);
    assert.doesNotMatch(error.message, /unexpected token/i);
    return true;
  });
});
