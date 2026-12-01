import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createHmac} from 'node:crypto';
import {createAnalyticsGateway,analyticsIdentity} from '../server/analytics-gateway.mjs';
import {roleCapabilities} from '../server/identity-permissions.mjs';
import {createApp} from '../server/index.mjs';
import {safeIdentityReturn} from '../server/workspace-identity.mjs';

const secret='Invented analytics service secret with 48 bytes 2030';
const owner={id:'a1111111-1111-4111-8111-111111111111',role:'owner',displayName:'Local owner',username:'owner@example.test'};
async function listen(server){await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));return `http://127.0.0.1:${server.address().port}`;}

test('Analytics uses a separate body-bound audience and explicit staff capabilities',()=>{
  const token=analyticsIdentity(owner,'POST','/analytics/view?range=7','csrf=local','https://os.opentin.ca',secret,100);
  const [payload,signature]=token.split('.'),claims=JSON.parse(Buffer.from(payload,'base64url'));
  assert.equal(signature,createHmac('sha256',secret).update(payload).digest('hex'));
  assert.equal(claims.aud,'opentin-analytics');assert.equal(claims.exp,115);
  assert.equal(claims.path,'/analytics/view?range=7');assert.equal(claims.method,'POST');
  assert.equal(claims.origin,'https://os.opentin.ca');assert.match(claims.bodySha256,/^[a-f0-9]{64}$/);
  assert.equal(claims.analyticsManage,true);assert.equal(claims.analyticsRead,true);
  assert.equal(roleCapabilities('warehouse').analyticsRead,false);assert.equal(roleCapabilities('cashier').analyticsRead,false);
  assert.equal(roleCapabilities('staff').analyticsRead,true);assert.equal(roleCapabilities('staff').analyticsManage,false);
  assert.equal(roleCapabilities('bookkeeper').analyticsRead,true);assert.equal(roleCapabilities('owner').analyticsManage,true);
});

test('one staff session gates pages, prefixed forms and private identity without sharing Books cookies',async t=>{
  let user=null;const seen=[];
  const upstream=createServer(async(req,res)=>{let body='';for await(const chunk of req)body+=chunk;
    seen.push({headers:req.headers,path:req.url,body});
    if(req.url==='/analytics/redirect'){res.writeHead(302,{Location:'/analytics/email'});return res.end();}
    if(req.url==='/analytics/escape'){res.writeHead(302,{Location:'https://untrusted.invalid/'});return res.end();}
    if(req.url==='/analytics/bad-cookie'){res.writeHead(200,{'Set-Cookie':'minute_book_session=forged; Path=/'});return res.end('bad');}
    res.writeHead(200,{'Content-Type':'application/json','Set-Cookie':'opentin_analytics=local; Path=/analytics; HttpOnly; SameSite=Strict'});
    res.end(JSON.stringify({ok:true}));});
  const target=await listen(upstream);t.after(()=>new Promise(resolve=>upstream.close(resolve)));
  const gateway=createAnalyticsGateway({target,secret,auth:{session:async()=>({user})}});
  const server=createServer(async(req,res)=>{if(!await gateway(req,res,new URL(req.url,'http://localhost')))res.writeHead(404).end();});
  const origin=await listen(server);t.after(()=>new Promise(resolve=>server.close(resolve)));
  let response=await fetch(origin+'/analytics/seo?range=7',{redirect:'manual'});
  assert.equal(response.status,302);assert.equal(response.headers.get('location'),'/?returnTo=%2Fanalytics%2Fseo%3Frange%3D7');
  assert.equal((await fetch(origin+'/analytics/api/payload.json')).status,401);assert.equal(seen.length,0);
  user={...owner,role:'warehouse'};assert.equal((await fetch(origin+'/analytics/')).status,403);assert.equal(seen.length,0);
  user={...owner,role:'staff'};assert.equal((await fetch(origin+'/analytics/')).status,200);
  response=await fetch(origin+'/analytics/email/designs/new',{method:'POST',headers:{Origin:origin,'Content-Type':'application/x-www-form-urlencoded'},body:'csrf=local'});
  assert.equal(response.status,403);
  user=owner;
  response=await fetch(origin+'/analytics/view',{method:'POST',redirect:'manual',headers:{Origin:origin,'Content-Type':'application/x-www-form-urlencoded',
    Cookie:'minute_book_session=private-staff-cookie; opentin_analytics=local; other=private',
    'X-OpenTin-Analytics-Identity':'forged'},body:'csrf=local&view=setup'});
  assert.equal(response.status,200);assert.equal(response.headers.get('set-cookie')?.includes('Path=/analytics'),true);
  const last=seen.at(-1),claims=JSON.parse(Buffer.from(last.headers['x-opentin-analytics-identity'].split('.')[0],'base64url'));
  assert.equal(last.path,'/analytics/view');assert.equal(last.body,'csrf=local&view=setup');
  assert.equal(last.headers.cookie,'opentin_analytics=local');assert.equal(claims.sub,owner.id);assert.equal(claims.origin,origin);
  assert.equal(last.headers.authorization,undefined);
  const before=seen.length;
  assert.equal((await fetch(origin+'/analytics/view',{method:'POST',body:'view=setup'})).status,403);
  assert.equal((await fetch(origin+'/analytics/%2fapi')).status,400);assert.equal(seen.length,before);
  assert.equal((await fetch(origin+'/analytics/redirect',{redirect:'manual'})).headers.get('location'),'/analytics/email');
  assert.equal((await fetch(origin+'/analytics/escape',{redirect:'manual'})).status,502);
  response=await fetch(origin+'/analytics/bad-cookie');assert.equal(response.status,502);assert.equal(response.headers.get('set-cookie'),null);
});

test('Analytics gateway refuses public upstreams and missing shared authority',()=>{
  for(const target of ['https://example.com','http://localhost:9001','http://127.0.0.1:9001/path','http://user:secret@127.0.0.1:9001'])
    assert.throws(()=>createAnalyticsGateway({target,secret,auth:{}}));
  assert.throws(()=>createAnalyticsGateway({target:'http://127.0.0.1:9001',secret:'short',auth:{}}));
});

test('the real OpenTin entry point advertises Analytics and uses its existing account session',async t=>{
  const upstream=createServer((req,res)=>{res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({analytics:true}));});
  const target=await listen(upstream);t.after(()=>new Promise(resolve=>upstream.close(resolve)));
  const app=await createApp({dbPath:':memory:',seed:false,setupToken:'Invented analytics setup token 2030',analyticsTarget:target,analyticsSecret:secret});
  const origin=await listen(app.server);t.after(()=>app.close());
  const setup=await fetch(origin+'/api/auth/setup',{method:'POST',headers:{Origin:origin,'X-Minute-Book':'1','Content-Type':'application/json'},
    body:JSON.stringify({username:'analytics-owner',displayName:'Local owner',password:'Invented owner local password 2030',setupToken:'Invented analytics setup token 2030'})});
  assert.equal(setup.status,200);const cookie=setup.headers.get('set-cookie').split(';')[0];
  let response=await fetch(origin+'/api/workspace',{headers:{Cookie:cookie}});const workspace=await response.json();
  assert.equal(workspace.modules.find(item=>item.id==='analytics')?.available,true);
  response=await fetch(origin+'/analytics/',{headers:{Cookie:cookie}});assert.equal(response.status,200);assert.equal((await response.json()).analytics,true);
  assert.equal((await fetch(origin+'/analytics/api/payload.json')).status,401);
});

test('shared identity callbacks can return to Analytics and Inventory without opening external destinations',()=>{
  assert.equal(safeIdentityReturn('/analytics/seo?range=7'),'/analytics/seo?range=7');
  assert.equal(safeIdentityReturn('/inventory/#/items'),'/inventory/#/items');
  for(const path of ['/analytics/../api/auth/logout','/analytics/%2e%2e/api/auth/logout','/analytics/%5cfoo','//evil.invalid/analytics/'])
    assert.throws(()=>safeIdentityReturn(path));
});
