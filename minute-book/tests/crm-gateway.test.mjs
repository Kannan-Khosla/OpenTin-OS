import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createCRMGateway} from '../server/analytics-gateway.mjs';
import {roleCapabilities} from '../server/identity-permissions.mjs';
import {createApp} from '../server/index.mjs';
import {safeIdentityReturn} from '../server/workspace-identity.mjs';

const secret='Invented CRM local gateway secret for boundary testing 2030';
const owner={id:'a1111111-1111-4111-8111-111111111111',role:'owner',displayName:'Local owner'};
async function listen(server){await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));return `http://127.0.0.1:${server.address().port}`;}

test('CRM uses one OS session, a separate audience and session-bound CSRF for forms and JSON',async t=>{
  let user=null;const seen=[];
  const upstream=createServer(async(req,res)=>{let body='';for await(const part of req)body+=part;seen.push({headers:req.headers,body});res.writeHead(200,{'Content-Type':'application/json'});res.end('{"ok":true}');});
  const target=await listen(upstream);t.after(()=>new Promise(resolve=>upstream.close(resolve)));
  const gateway=createCRMGateway({target,secret,auth:{session:async()=>({user})}});
  const server=createServer(async(req,res)=>{if(!await gateway(req,res,new URL(req.url,'http://localhost')))res.writeHead(404).end();});
  const origin=await listen(server);t.after(()=>new Promise(resolve=>server.close(resolve)));
  assert.equal((await fetch(origin+'/crm/contacts',{redirect:'manual'})).headers.get('location'),'/?returnTo=%2Fcrm%2Fcontacts');
  user={...owner,role:'warehouse'};assert.equal((await fetch(origin+'/crm/')).status,403);
  user=owner;
  const headers={Origin:origin,'Content-Type':'application/json','X-CSRF-Token':'local','Cookie':'opentin_session=first-private-cookie; opentin_analytics=private; other=private'};
  assert.equal((await fetch(origin+'/crm/pipeline/move',{method:'POST',headers,body:'{"stage":"Lead"}'})).status,200);
  const first=seen.at(-1);let claims=JSON.parse(Buffer.from(first.headers['x-opentin-crm-identity'].split('.')[0],'base64url'));
  assert.equal(claims.aud,'opentin-crm');assert.equal(claims.crmWrite,true);assert.equal(claims.crmAdmin,true);
  assert.equal(first.headers.cookie,undefined);assert.equal(first.headers['x-csrf-token'],'local');assert.match(claims.csrf,/^[a-f0-9]{64}$/);
  assert.equal(first.headers.host,new URL(origin).host,'The private app must validate forms against the public origin.');
  const csrf=claims.csrf;headers.Cookie='opentin_session=second-private-cookie';
  await fetch(origin+'/crm/pipeline/move',{method:'POST',headers,body:'{}'});
  claims=JSON.parse(Buffer.from(seen.at(-1).headers['x-opentin-crm-identity'].split('.')[0],'base64url'));assert.notEqual(claims.csrf,csrf);
  user={...owner,role:'bookkeeper'};
  assert.equal((await fetch(origin+'/crm/contacts/new',{method:'POST',headers,body:'{}'})).status,403);
  assert.equal((await fetch(origin+'/crm/templates/preview',{method:'POST',headers,body:'{}'})).status,200);
  user={...owner,role:'staff'};assert.equal((await fetch(origin+'/crm/contacts/new',{method:'POST',headers,body:'{}'})).status,200);
  assert.equal(roleCapabilities('staff').crmAdmin,false);assert.equal(roleCapabilities('cashier').crmRead,false);
});

test('OpenTin advertises CRM and shared callbacks safely restore its deep links',async t=>{
  const upstream=createServer((req,res)=>res.writeHead(200).end('CRM'));
  const target=await listen(upstream);t.after(()=>new Promise(resolve=>upstream.close(resolve)));
  const setupToken='Invented CRM setup token for local regression 2030';
  const app=await createApp({dbPath:':memory:',seed:false,setupToken,crmTarget:target,crmSecret:secret});
  const origin=await listen(app.server);t.after(()=>app.close());
  const result=await fetch(origin+'/api/auth/setup',{method:'POST',headers:{Origin:origin,'X-Minute-Book':'1','Content-Type':'application/json'},body:JSON.stringify({username:'crm-owner',displayName:'Local owner',password:'Invented local CRM owner password 2030',setupToken})});
  assert.equal(result.status,200);const Cookie=result.headers.get('set-cookie').split(';')[0];
  const workspace=await (await fetch(origin+'/api/workspace',{headers:{Cookie}})).json();
  assert.equal(workspace.modules.find(row=>row.id==='crm')?.available,true);
  assert.equal((await fetch(origin+'/crm/',{headers:{Cookie}})).status,200);
  assert.equal(safeIdentityReturn('/crm/contacts?tag=local'),'/crm/contacts?tag=local');
  assert.throws(()=>safeIdentityReturn('/crm/../api/auth/logout'));
});
