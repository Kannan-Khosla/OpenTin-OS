import test from 'node:test';
import assert from 'node:assert/strict';
import {analyticsEnvironment} from '../scripts/os-environment.mjs';

test('Analytics gets isolated data/session settings and no payment or stock credentials',t=>{
  const names=['DYNO','DATABASE_URL','MINUTE_BOOK_SETTINGS_KEY','MINUTE_BOOK_DATA_DIR','PORT','MINUTE_BOOK_PUBLIC_ORIGIN','OPENTIN_ANALYTICS_CONNECTIONS','RESEND_API_KEY','OPENTIN_RESEND_WRITES','MINUTE_BOOK_ERPNEXT_API_SECRET','WOOCOMMERCE_CONSUMER_SECRET'];
  const previous=Object.fromEntries(names.map(name=>[name,process.env[name]]));
  t.after(()=>{for(const name of names)if(previous[name]===undefined)delete process.env[name];else process.env[name]=previous[name];});
  delete process.env.DYNO;delete process.env.DATABASE_URL;delete process.env.MINUTE_BOOK_PUBLIC_ORIGIN;
  Object.assign(process.env,{MINUTE_BOOK_SETTINGS_KEY:'Invented persistent local settings key 2030',MINUTE_BOOK_DATA_DIR:'/private/tmp/analytics-env-test',PORT:'4383',
    OPENTIN_ANALYTICS_CONNECTIONS:'disabled',RESEND_API_KEY:'invented-provider-key',OPENTIN_RESEND_WRITES:'1',MINUTE_BOOK_ERPNEXT_API_SECRET:'must-not-reach-analytics',WOOCOMMERCE_CONSUMER_SECRET:'must-not-reach-analytics'});
  const env=analyticsEnvironment('Invented analytics internal secret over 32 bytes');
  assert.equal(env.OPENTIN_ANALYTICS_DATABASE_URL,'sqlite:////private/tmp/analytics-env-test/analytics.sqlite');
  assert.equal(env.OPENTIN_ANALYTICS_PUBLIC_ORIGIN,'http://127.0.0.1:4383');
  assert.equal(env.OPENTIN_LIVE_GOOGLE,'0');assert.equal(env.OPENTIN_LIVE_RESEND,'0');assert.equal(env.RESEND_API_KEY,'');
  assert.equal(env.OPENTIN_RESEND_WRITES,'0');assert.equal(env.MINUTE_BOOK_ERPNEXT_API_SECRET,undefined);assert.equal(env.WOOCOMMERCE_CONSUMER_SECRET,undefined);
  assert.notEqual(env.OPENTIN_ANALYTICS_SESSION_KEY,process.env.MINUTE_BOOK_SETTINGS_KEY);
  assert.equal(env.OPENTIN_ANALYTICS_SALES_URL,'http://127.0.0.1:4383/internal/analytics-sales');
  assert.equal(env.OPENTIN_ANALYTICS_SALES_KEY.length,64);
  assert.notEqual(env.OPENTIN_ANALYTICS_SALES_KEY,env.OPENTIN_ANALYTICS_SESSION_KEY);
  process.env.DYNO='web.1';assert.throws(()=>analyticsEnvironment('Invented analytics internal secret over 32 bytes'));
  process.env.DATABASE_URL='postgresql://invented@127.0.0.1/owned';process.env.MINUTE_BOOK_PUBLIC_ORIGIN='https://os.opentin.ca';
  assert.equal(analyticsEnvironment('Invented analytics internal secret over 32 bytes').OPENTIN_ANALYTICS_DATABASE_URL,process.env.DATABASE_URL);
});
