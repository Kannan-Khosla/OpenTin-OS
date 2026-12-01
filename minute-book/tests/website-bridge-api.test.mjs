import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createHash,createHmac,randomUUID,randomBytes} from 'node:crypto';
import {createApp} from '../server/index.mjs';
import {deriveInventoryServiceKeys} from '../server/inventory-service-client.mjs';

test('website public HTTP boundary forwards an authenticated website identity to private Inventory',async t=>{
  const key='offline-website-secret-without-any-merchant-access',settingsKey=randomBytes(32).toString('base64');
  const actorId=randomUUID(),seen=[];
  const upstream=createServer(async(request,response)=>{
    const chunks=[];for await(const chunk of request)chunks.push(chunk);
    const raw=Buffer.concat(chunks),[payload,signature]=request.headers['x-opentin-service'].split('.');
    const claims=JSON.parse(Buffer.from(payload,'base64url'));
    assert.equal(request.url,'/_services/inventory/v1/website-reservations');
    assert.equal(claims.service,'opentin-woocommerce-website');assert.equal(claims.actorType,'service');assert.equal(claims.actorId,actorId);
    assert.equal(claims.bodySha256,createHash('sha256').update(raw).digest('hex'));
    assert.equal(signature,createHmac('sha256',deriveInventoryServiceKeys(settingsKey).OPENTIN_SERVICE_WEBSITE_KEY).update('opentin-inventory-service:v1\n'+payload).digest('hex'));
    seen.push(JSON.parse(raw));response.writeHead(200,{'Content-Type':'application/json'});response.end(JSON.stringify({state:'reserved',wooOrderId:'501'}));
  });
  await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve));
  const app=await createApp({dbPath:':memory:',seed:false,settingsKey,inventoryTarget:`http://127.0.0.1:${upstream.address().port}`,
    inventorySecret:'offline-internal-secret-not-a-client-credential',integrationsEnabled:true,inventoryCheckoutEnabled:true,
    websiteCheckoutEnabled:true,websiteBridgeKey:key,websiteActorId:actorId});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{await app.close();await new Promise(resolve=>upstream.close(resolve));});
  const path='/api/commerce/website/reserve',url=`http://127.0.0.1:${app.server.address().port}${path}`;
  const raw=JSON.stringify({wooOrderId:'501',lines:[]}),timestamp=Math.floor(Date.now()/1000),nonce=randomUUID();
  const mac=createHmac('sha256',key).update(`opentin-website:v1\n${timestamp}\n${nonce}\nPOST\n${path}\n${createHash('sha256').update(raw).digest('hex')}`).digest('hex');
  const headers={'Content-Type':'application/json','X-OpenTin-Website-Signature':`${timestamp}:${nonce}:${mac}`};
  const accepted=await fetch(url,{method:'POST',headers,body:raw});
  assert.equal(accepted.status,200);assert.deepEqual(await accepted.json(),{state:'reserved',wooOrderId:'501'});
  assert.equal((await fetch(url,{method:'POST',headers,body:raw})).status,401);
  assert.equal((await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:raw})).status,401);
  assert.deepEqual(seen,[JSON.parse(raw)]);
});
