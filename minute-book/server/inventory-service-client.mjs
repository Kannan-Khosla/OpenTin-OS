import { createHash, createHmac, randomUUID } from 'node:crypto';
import { request } from 'node:http';

const readinessPath = '/_services/inventory/v1/readiness';
const principals = Object.freeze([
  ['opentin-books-counter', 'stock.counter', 'human', 'OPENTIN_SERVICE_COUNTER_KEY'],
  ['opentin-woocommerce-website', 'stock.website', 'service', 'OPENTIN_SERVICE_WEBSITE_KEY'],
  ['opentin-books-receiving', 'receiving.references', 'human', 'OPENTIN_SERVICE_RECEIVING_KEY'],
]);
const failure = () => new Error('Private Inventory service request failed.');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function deriveInventoryServiceKeys(settingsKey = '') {
  if (typeof settingsKey !== 'string' || settingsKey && (Buffer.byteLength(settingsKey) < 32 || Buffer.byteLength(settingsKey) > 1024))
    throw new Error('A persistent settings key of 32 to 1024 bytes is required for private Inventory services.');
  return Object.fromEntries(principals.map(([service, purpose, , name]) => [name, settingsKey
    ? createHmac('sha256', settingsKey).update(`opentin-inventory-service:v1:${service}:${purpose}`).digest('base64url') : '']));
}

export function createInventoryServiceClient({ target, service, purpose, key, actorType, actorId }) {
  let upstream;
  try { upstream = new URL(target); } catch { throw new Error('Inventory must use a private loopback HTTP address.'); }
  if (upstream.protocol !== 'http:' || upstream.hostname !== '127.0.0.1' || upstream.username || upstream.password || upstream.pathname !== '/' || upstream.search || upstream.hash)
    throw new Error('Inventory must use a private loopback HTTP address.');
  if (!principals.some(row => row[0] === service && row[1] === purpose && row[2] === actorType)
      || typeof actorId !== 'string' || !uuid.test(actorId) || typeof key !== 'string' || Buffer.byteLength(key) < 32 || Buffer.byteLength(key) > 1024)
    throw new Error('Invalid private Inventory service configuration.');
  async function call(method, path, operation, value) {
      const body = method === 'GET' ? Buffer.alloc(0) : Buffer.from(JSON.stringify(value));
      if (body.length > 65536) throw failure();
      const now = Math.floor(Date.now() / 1000);
      const claims = { v: 1, aud: 'opentin-inventory-private', service, purpose, operation,
        method, path, bodySha256: createHash('sha256').update(body).digest('hex'),
        iat: now, exp: now + 15, nonce: randomUUID(), actorType, actorId };
      const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
      const assertion = payload + '.' + createHmac('sha256', key).update('opentin-inventory-service:v1\n' + payload).digest('hex');
      return new Promise((resolve, reject) => {
        const outgoing = request(new URL(path, upstream), { method,
          headers: { 'X-OpenTin-Service': assertion, Accept: 'application/json', 'Content-Type': 'application/json', 'Content-Length': String(body.length) } }, incoming => {
          if (incoming.statusCode !== 200 || incoming.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
            incoming.resume(); outgoing.destroy(); reject(failure()); return;
          }
          let length = 0;
          const chunks = [];
          incoming.on('data', chunk => {
            length += chunk.length;
            if (length > 65536) { outgoing.destroy(); incoming.destroy(); reject(failure()); }
            else chunks.push(chunk);
          });
          incoming.on('error', () => reject(failure()));
          incoming.on('end', () => {
            try {
              const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              if (!value || Array.isArray(value) || typeof value !== 'object') throw failure();
              if (operation === 'boundary.readiness' && (Object.keys(value).sort().join(',') !== 'protocolVersion,stockCommandsImplemented'
                  || value.protocolVersion !== 1 || typeof value.stockCommandsImplemented !== 'boolean')) throw failure();
              resolve(value);
            } catch { reject(failure()); }
          });
        });
        // A wall-clock deadline also bounds a peer that trickles response bytes.
        const deadline = setTimeout(() => outgoing.destroy(), 5000);
        outgoing.once('close', () => clearTimeout(deadline));
        outgoing.on('error', () => reject(failure()));
        outgoing.end(body);
      });
  }
  const commands = { catalogue: ['catalogue', 'stock.catalogue'], reserve: ['reservations', 'stock.reserve'],
    reserveWebsite: ['website-reservations', 'stock.website.reserve'],
    release: ['releases', 'stock.release'],
    attach: ['attachments', 'stock.attach'], status: ['checkout-status', 'stock.status'], handoff: ['handoffs', 'stock.handoff'] };
  return Object.freeze({
    readiness: () => call('GET', readinessPath, 'boundary.readiness'),
    ...Object.fromEntries(Object.entries(commands).map(([name, [route, operation]]) =>
      [name, (body = {}) => call('POST', '/_services/inventory/v1/' + route, operation, body)])),
  });
}
