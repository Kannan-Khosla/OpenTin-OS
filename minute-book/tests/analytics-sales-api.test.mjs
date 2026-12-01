import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApp} from '../server/index.mjs';
import {salesOrder,salesPage} from './fixtures/analytics-sales.mjs';

const secret='Invented private Analytics service key 2030 of sufficient length';
const key=createHmac('sha256',secret).update('opentin-analytics-sales-read-v1').digest('hex');
test('only the private Analytics service can read the report, without enabling a transaction',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'opentin-sales-api-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const settingsPath=join(dir,'woocommerce.json');
  await writeFile(settingsPath,JSON.stringify({storeUrl:'https://opentin.ca',consumerKey:'ck_'+'a'.repeat(40),consumerSecret:'cs_'+'b'.repeat(40)}),{mode:0o600});
  const seen=[];
  const app=await createApp({dbPath:':memory:',seed:false,settingsPath,analyticsSecret:secret,analyticsSalesEnabled:true,
    integrationsEnabled:false,inventoryCheckoutEnabled:false,websiteCheckoutEnabled:false,
    wooTransport:async(_settings,request)=>{seen.push(request);return salesPage([salesOrder(1)]);}});
  t.after(()=>app.close());
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const origin=`http://127.0.0.1:${app.server.address().port}`,path='/internal/analytics-sales?range=7';
  assert.equal((await fetch(origin+path)).status,404);
  assert.equal((await fetch(origin+path,{headers:{Authorization:'Bearer wrong'}})).status,404);
  assert.equal(seen.length,0);
  const headers={Authorization:'Bearer '+key};
  for(const extra of [{Origin:origin},{Cookie:'opentin_session=anything'},{'X-Forwarded-For':'1.1.1.1'}])
    assert.equal((await fetch(origin+path,{headers:{...headers,...extra}})).status,404);
  assert.equal((await fetch(origin+path,{method:'POST',headers})).status,405);
  assert.equal((await fetch(origin+'/internal/analytics-sales?range=13',{headers})).status,400);
  assert.equal((await fetch(origin+path+'&extra=1',{headers})).status,400);
  const response=await fetch(origin+path,{headers});
  assert.equal(response.status,200);assert.match(response.headers.get('cache-control'),/no-store/);
  const report=await response.json();assert.equal(report.status,'available');
  assert.equal(seen.length,1);assert.equal(seen[0].method,'GET');
  const text=JSON.stringify(report);assert.equal(text.includes('example.invalid'),false);assert.equal(text.includes('cs_'),false);
  const workspace=await fetch(origin+'/api/auth/session');assert.equal(workspace.status,200);
});
