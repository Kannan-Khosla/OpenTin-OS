import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,createHmac,randomUUID} from 'node:crypto';
import {Readable} from 'node:stream';
import {openDatabase} from '../server/database.mjs';

const key='invented-local-website-secret-with-no-merchant-access';
const path='/api/commerce/website/reserve';
const body={wooOrderId:'501',lines:[]};
function request(value=body,changes={}) {
  const raw=JSON.stringify(value),timestamp=Math.floor(Date.now()/1000),nonce=randomUUID();
  const message=`opentin-website:v1\n${timestamp}\n${nonce}\nPOST\n${path}\n${createHash('sha256').update(raw).digest('hex')}`;
  const signature=`${timestamp}:${nonce}:${createHmac('sha256',key).update(message).digest('hex')}`;
  const r=Readable.from([raw]);r.method='POST';r.headers={'content-type':'application/json','x-opentin-website-signature':signature,...changes};
  return r;
}

test('signed website admission authenticates bytes, rejects replay, and is disabled by default',async t=>{
  const {createWebsiteBridge}=await import('../server/website-bridge.mjs');
  const database=await openDatabase();t.after(()=>database.close());
  const calls=[];
  const client={reserveWebsite:async value=>{calls.push(value);return {state:'reserved',wooOrderId:value.wooOrderId};}};
  const bridge=await createWebsiteBridge({database,key,client,enabled:true});
  const first=request();const signature=first.headers['x-opentin-website-signature'];
  let result;
  assert.equal(await bridge(first,new URL('http://127.0.0.1'+path),(status,value)=>{result={status,value};}),true);
  assert.deepEqual(result,{status:200,value:{state:'reserved',wooOrderId:'501'}});
  assert.equal(calls.length,1);
  await assert.rejects(bridge(request(body,{'x-opentin-website-signature':signature}),new URL('http://127.0.0.1'+path),()=>{}),/authentication/i);
  await assert.rejects(bridge(request({...body,wooOrderId:'999'},{'x-opentin-website-signature':signature}),new URL('http://127.0.0.1'+path),()=>{}),/authentication/i);
  assert.equal(calls.length,1);
  const disabled=await createWebsiteBridge({database,key,client});
  await assert.rejects(disabled(request(),new URL('http://127.0.0.1'+path),()=>{}),/disabled/i);
  assert.equal(await bridge(request(),new URL('http://127.0.0.1/api/other'),()=>{}),false);
});

test('website authentication rejects invalid, expired and browser-origin requests before stock access',async t=>{
  const {createWebsiteBridge}=await import('../server/website-bridge.mjs');
  const database=await openDatabase();t.after(()=>database.close());
  const bridge=await createWebsiteBridge({database,key,enabled:true,client:{reserveWebsite:()=>assert.fail('unauthorized stock access')}});
  for(const headers of [{'x-opentin-website-signature':'broken'}, {'origin':'https://store.invalid'}, {'content-type':'text/plain'},
    {'x-opentin-website-signature':'1:'+randomUUID()+':'+ 'a'.repeat(64)}]) {
    await assert.rejects(bridge(request(body,headers),new URL('http://127.0.0.1'+path),()=>{}),/authentication/i);
  }
});
