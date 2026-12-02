// Questions from the opentin.ca chat assistant, for Analytics > AI chat.
// The chatbot server POSTs one JSON entry per question to /hooks/chatbot/question with its own bearer token
// (OPENTIN_CHATBOT_INGEST_TOKEN). This route checks that token, then forwards the unchanged body to the private
// Analytics service with a key derived from the Analytics secret. Analytics validates, masks and stores it.
// Off (404) unless both the token and Analytics are configured.
import {createHmac,timingSafeEqual} from 'node:crypto';
import {request as httpRequest} from 'node:http';

export const chatIngestKey=secret=>createHmac('sha256',secret).update('opentin-analytics-chat-ingest-v1').digest('hex');
export const CHATBOT_INTAKE_PATH='/hooks/chatbot/question';
const MAX_BODY=8*1024;

function post(url,{headers,body}){
  return new Promise((resolve,reject)=>{
    const call=httpRequest(url,{method:'POST',headers,timeout:15000},response=>{
      const parts=[];response.on('data',part=>parts.push(part));
      response.on('end',()=>resolve({status:response.statusCode,body:Buffer.concat(parts).toString('utf8')}));
    });
    call.once('timeout',()=>call.destroy(Error('Analytics timed out.')));
    call.once('error',reject);call.end(body);
  });
}

export function createChatbotIntake({token='',analyticsTarget='',analyticsSecret='',publicOrigin='',limitPerMinute=120,now=()=>Date.now()}={}){
  const enabled=typeof token==='string'&&Buffer.byteLength(token)>=32&&Boolean(analyticsTarget)&&typeof analyticsSecret==='string'&&Buffer.byteLength(analyticsSecret)>=32;
  const expected=Buffer.from('Bearer '+token);
  const key=enabled?chatIngestKey(analyticsSecret):'';
  let windowStart=0,count=0;
  return async function chatbotIntake(request,url,send){
    if(url.pathname!==CHATBOT_INTAKE_PATH)return false;
    if(!enabled){send(404,{error:'Not found.'});return true;}
    const supplied=Buffer.from(request.headers.authorization||'');
    if(supplied.length!==expected.length||!timingSafeEqual(supplied,expected)){send(404,{error:'Not found.'});return true;}
    if(request.method!=='POST'){send(405,{error:'Send questions with POST.'});return true;}
    if(!/^application\/json(?:\s*;.*)?$/i.test(request.headers['content-type']||'')){send(415,{error:'Send JSON.'});return true;}
    const at=now();
    if(at-windowStart>=60000){windowStart=at;count=0;}
    if(++count>limitPerMinute){send(429,{error:'Too many questions this minute.'});return true;}
    if(Number(request.headers['content-length']||0)>MAX_BODY){send(413,{error:'Too large.'});return true;}
    const chunks=[];let size=0;
    for await(const chunk of request){size+=chunk.length;if(size>MAX_BODY){send(413,{error:'Too large.'});return true;}chunks.push(chunk);}
    const body=Buffer.concat(chunks);
    const host=publicOrigin?new URL(publicOrigin).host:request.headers.host;
    try{
      const result=await post(new URL('/analytics/internal/chat-questions',analyticsTarget),{body,
        headers:{'Content-Type':'application/json','Content-Length':body.length,Authorization:'Bearer '+key,Host:host}});
      let reply={};try{reply=JSON.parse(result.body);}catch{}
      if(result.status===201)send(202,{stored:true});
      else if(result.status===400)send(400,{error:typeof reply.error==='string'?reply.error.slice(0,200):'Invalid question entry.'});
      else send(502,{error:'Analytics did not accept the question.'});
    }catch{send(503,{error:'Analytics is temporarily unavailable.'});}
    return true;
  };
}
