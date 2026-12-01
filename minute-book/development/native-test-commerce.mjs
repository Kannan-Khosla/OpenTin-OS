import { createWooCommerce, wooError } from '../server/woocommerce.mjs';

// The normal connector runs unchanged; only its HTTP peer and customer checkout are local fixtures.
export async function createNativeTestCommerce({ database, config, settingsKey, origin }) {
  const upstream = new URL(config.nativeOrigin);
  const pg = new URL(config.databaseUrl);
  if (process.env.NODE_ENV !== 'test' || process.env.DYNO || upstream.protocol !== 'http:' || upstream.hostname !== '127.0.0.1'
      || pg.hostname !== '127.0.0.1' || !pg.pathname.startsWith('/opentin_wcpay_local_')) throw Error('Native test commerce is restricted to the owned local fixture.');
  const transport = async (settings, { path, method = 'GET', body }) => {
    const response = await fetch(new URL(path, upstream), { method, redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { Authorization: 'Basic ' + Buffer.from(settings.consumerKey + ':' + settings.consumerSecret).toString('base64'), 'Content-Type':'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const result = await response.json();
    if (!response.ok) throw wooError('The local native Woo bridge refused this operation (' + response.status + ').', {
      status: response.status, remoteStatus: response.status, code: result.code?.replace(/^opentin_mb_/, '') || 'network_failure' });
    return result;
  };
  const woo = await createWooCommerce({ settingsDatabase: database, settingsKey, enabled: true, commerceVersion: 2, transport });
  if (!(await woo.getSettings()).consumerKeyConfigured) await woo.saveSettings({ storeUrl:'https://example.com', consumerKey:config.consumerKey, consumerSecret:config.consumerSecret });
  const localSale = value => value.paymentUrl ? { ...value, paymentUrl: origin + '/_local-checkout/' + value.saleId } : value;
  return { ...woo,
    getSettings: async () => ({ ...await woo.getSettings(), localTest:true, testOnly:true, nativeWoo:true }),
    admitSale: async (...args) => localSale(await woo.admitSale(...args)),
    getSale: async (...args) => localSale(await woo.getSale(...args)),
    completeCommerce: async (...args) => localSale(await woo.completeCommerce(...args)),
    settleTestPayment: async saleId => {
      if (!/^[0-9a-f-]{36}$/.test(saleId)) throw Error('An exact local sale is required.');
      const response = await fetch(new URL('/wp-json/opentin-local-fixture/v1/settle/' + saleId, upstream), {
        method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),headers:{ 'X-OpenTin-Local-Fixture':config.fixtureToken,'Content-Type':'application/json' },body:'{}' });
      if (!response.ok) throw Error('The invented native payment could not be settled.');
      return response.json();
    }
  };
}
