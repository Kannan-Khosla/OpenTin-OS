import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {createServer} from 'node:http';
import {createChatbotIntake,chatIngestKey,CHATBOT_INTAKE_PATH} from '../server/chatbot-intake.mjs';
import {createApp} from '../server/index.mjs';

const secret='Invented private Analytics service key 2030 of sufficient length';
const token='Invented chatbot ingest token for tests only 2030';
const entry={at:'2026-12-01T18:00:00Z',question:'do you have zyn 6mg?',outcome:'answered',tools:['search_products'],session:'abcd1234efgh'};

async function harness(t,{upstreamStatus=201,options={}}={}){
  const seen=[];
  const upstream=createServer((request,response)=>{
    const parts=[];request.on('data',p=>parts.push(p));
    request.on('end',()=>{seen.push({path:request.url,headers:request.headers,body:Buffer.concat(parts).toString()});
      response.writeHead(upstreamStatus,{'Content-Type':'application/json'});
      response.end(JSON.stringify(upstreamStatus===201?{stored:true}:{error:'question is required.'}));});
  });
  await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve));
  const intake=createChatbotIntake({token,analyticsTarget:`http://127.0.0.1:${upstream.address().port}/`,analyticsSecret:secret,
    publicOrigin:'https://os.opentin.ca',...options});
  const front=createServer(async(request,response)=>{
    const send=(status,body)=>{response.writeHead(status,{'Content-Type':'application/json'});response.end(JSON.stringify(body));};
    if(!await intake(request,new URL(request.url,'http://x'),send))send(418,{});
  });
  await new Promise(resolve=>front.listen(0,'127.0.0.1',resolve));
  t.after(()=>{front.close();upstream.close();});
  return {seen,url:`http://127.0.0.1:${front.address().port}${CHATBOT_INTAKE_PATH}`,front};
}
const post=(url,body,headers={})=>fetch(url,{method:'POST',body,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',...headers}});

test('the derived key matches the Analytics side and other paths pass through',async t=>{
  assert.equal(chatIngestKey(secret),createHmac('sha256',secret).update('opentin-analytics-chat-ingest-v1').digest('hex'));
  const {front}=await harness(t);
  assert.equal((await fetch(`http://127.0.0.1:${front.address().port}/elsewhere`)).status,418);
});

test('refuses missing or wrong tokens, wrong methods, types and sizes without contacting Analytics',async t=>{
  const {seen,url}=await harness(t);
  assert.equal((await fetch(url,{method:'POST',body:'{}'})).status,404);
  assert.equal((await post(url,JSON.stringify(entry),{Authorization:'Bearer '+token.slice(0,-1)+'X'})).status,404);
  assert.equal((await fetch(url,{headers:{Authorization:'Bearer '+token}})).status,405);
  assert.equal((await post(url,'question=hi',{'Content-Type':'application/x-www-form-urlencoded'})).status,415);
  assert.equal((await post(url,JSON.stringify({...entry,question:'x'.repeat(9000)}))).status,413);
  assert.equal(seen.length,0);
});

test('forwards an accepted question with the private key and the public host',async t=>{
  const {seen,url}=await harness(t);
  const response=await post(url,JSON.stringify(entry));
  assert.equal(response.status,202);assert.deepEqual(await response.json(),{stored:true});
  assert.equal(seen.length,1);
  assert.equal(seen[0].path,'/analytics/internal/chat-questions');
  assert.equal(seen[0].headers.authorization,'Bearer '+chatIngestKey(secret));
  assert.equal(seen[0].headers.host,'os.opentin.ca');
  assert.deepEqual(JSON.parse(seen[0].body),entry);
  assert.equal(seen[0].body.includes(token),false);
});

test('passes validation errors back, limits bursts and reports an unreachable Analytics',async t=>{
  const bad=await harness(t,{upstreamStatus:400});
  const refused=await post(bad.url,JSON.stringify({at:'x'}));
  assert.equal(refused.status,400);assert.match((await refused.json()).error,/question/);
  const limited=await harness(t,{options:{limitPerMinute:2}});
  for(const status of [202,202,429])assert.equal((await post(limited.url,JSON.stringify(entry))).status,status);
  const down=createChatbotIntake({token,analyticsTarget:'http://127.0.0.1:9/',analyticsSecret:secret});
  let result;await down({headers:{authorization:'Bearer '+token,'content-type':'application/json'},method:'POST',
    async *[Symbol.asyncIterator](){yield Buffer.from(JSON.stringify(entry));}},new URL('http://x'+CHATBOT_INTAKE_PATH),(s,b)=>{result=[s,b];});
  assert.equal(result[0],503);
});

test('stays switched off (404) unless the token and Analytics are both configured',async t=>{
  const short=createChatbotIntake({token:'short',analyticsTarget:'http://127.0.0.1:9/',analyticsSecret:secret});
  let result;await short({headers:{authorization:'Bearer short'},method:'POST'},new URL('http://x'+CHATBOT_INTAKE_PATH),(s,b)=>{result=[s,b];});
  assert.equal(result[0],404);
  const app=await createApp({dbPath:':memory:',seed:false,publicOrigin:'',chatbotIngestToken:token,integrationsEnabled:false,
    inventoryCheckoutEnabled:false,websiteCheckoutEnabled:false});
  t.after(()=>app.close());
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const response=await post(`http://127.0.0.1:${app.server.address().port}${CHATBOT_INTAKE_PATH}`,JSON.stringify(entry));
  assert.equal(response.status,404);
});
