import {createHash,createHmac,randomUUID} from 'node:crypto';
import {request as httpRequest} from 'node:http';
import {Readable} from 'node:stream';
import {roleCapabilities} from './identity-permissions.mjs';

function forward(url,{method,headers,body}){
  // Fetch replaces Host; the private apps must see the signed public origin for CSRF and redirects.
  return new Promise((resolve,reject)=>{
    const request=httpRequest(url,{method,headers,timeout:45000},response=>{
      const values=new Headers();
      for(let i=0;i<response.rawHeaders.length;i+=2)values.append(response.rawHeaders[i],response.rawHeaders[i+1]);
      resolve({status:response.statusCode,headers:values,body:Readable.toWeb(response)});
    });
    request.once('timeout',()=>request.destroy(Error('Workspace timed out.')));
    request.once('error',reject);request.end(body);
  });
}

function workspaceIdentity(workspace,user,method,path,body,origin,secret,now=Math.floor(Date.now()/1000),session=''){
  const capabilities=roleCapabilities(user.role);
  const claims={sub:user.id,name:user.displayName,aud:`opentin-${workspace}`,iat:now,exp:now+15,nonce:randomUUID(),
    analyticsRead:capabilities.analyticsRead===true,analyticsManage:capabilities.analyticsManage===true,
    crmRead:capabilities.crmRead===true,crmWrite:capabilities.crmWrite===true,crmAdmin:capabilities.crmAdmin===true,
    inventoryRead:capabilities.inventoryRead===true,accounting:capabilities.accounting===true,
    method,path,origin,bodySha256:createHash('sha256').update(body).digest('hex')};
  if(workspace==='crm')claims.csrf=createHmac('sha256',secret).update(`crm-csrf:${user.id}:${session}`).digest('hex');
  const payload=Buffer.from(JSON.stringify(claims)).toString('base64url');
  return payload+'.'+createHmac('sha256',secret).update(payload).digest('hex');
}

export const analyticsIdentity=(...args)=>workspaceIdentity('analytics',...args);
export const createAnalyticsGateway=options=>createWorkspaceGateway({...options,workspace:'analytics'});
export const createCRMGateway=options=>createWorkspaceGateway({...options,workspace:'crm'});

function createWorkspaceGateway({target,secret,auth,publicOrigin='',workspace}){
  const prefix=`/${workspace}`,label=workspace==='crm'?'CRM':'Analytics';
  const upstream=new URL(target);
  if(upstream.protocol!=='http:'||upstream.hostname!=='127.0.0.1'||upstream.username||upstream.password
    ||upstream.pathname!=='/'||upstream.search||upstream.hash)throw Error(`${label} must use a private loopback address.`);
  if(typeof secret!=='string'||Buffer.byteLength(secret)<32||!auth)throw Error(`${label} requires shared authentication and a private secret.`);
  const fail=(response,status,message)=>{
    response.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'private, no-store'});
    response.end(JSON.stringify({error:message}));return true;
  };
  return async function analytics(request,response,url){
    if(url.pathname!==prefix&&!url.pathname.startsWith(prefix+'/'))return false;
    const user=(await auth.session(request)).user;
    if(!user){
      if(url.pathname.startsWith(prefix+'/api/'))return fail(response,401,'Sign in to OpenTin OS to continue.');
      response.writeHead(302,{Location:'/?returnTo='+encodeURIComponent(url.pathname+url.search)});response.end();return true;
    }
    const capabilities=roleCapabilities(user.role);
    if(user.disabled||capabilities[workspace==='crm'?'crmRead':'analyticsRead']!==true)return fail(response,403,`Your account does not have ${label} access.`);
    if(url.pathname===prefix){response.writeHead(308,{Location:prefix+'/'+url.search});response.end();return true;}
    if(!['GET','HEAD','POST'].includes(request.method))return fail(response,405,'Method not allowed.');
    let path;
    try{path=decodeURIComponent(url.pathname);}catch{return fail(response,400,`Invalid ${label} path.`);}
    if(/%2f|%5c|%25/i.test(url.pathname)||/[\\\u0000-\u001f\u007f]/.test(path))return fail(response,400,`Invalid ${label} path.`);
    const origin=publicOrigin||`http://${request.headers.host}`;
    if(request.method==='POST'){
      if(request.headers.origin!==origin)return fail(response,403,'Submit forms from OpenTin OS.');
      if(!(workspace==='analytics'&&path===prefix+'/view')&&!(workspace==='crm'&&path===prefix+'/templates/preview')&&capabilities[workspace==='crm'?'crmWrite':'analyticsManage']!==true)return fail(response,403,`Your account cannot change ${label} drafts.`);
      if(!(workspace==='crm'?/^application\/(?:json|x-www-form-urlencoded)(?:\s*;.*)?$/i:/^application\/x-www-form-urlencoded(?:\s*;.*)?$/i).test(request.headers['content-type']||''))return fail(response,415,`Submit a ${label} form.`);
    }
    const chunks=[];let length=0;
    if(Number(request.headers['content-length']||0)>2*1024*1024)return fail(response,413,`${label} form is too large.`);
    for await(const chunk of request){length+=chunk.length;if(length>2*1024*1024)return fail(response,413,`${label} form is too large.`);chunks.push(chunk);}
    const body=Buffer.concat(chunks);
    if(request.method!=='POST'&&body.length)return fail(response,400,'Read requests cannot carry a body.');
    const session=(request.headers.cookie||'').split(';').map(value=>value.trim()).find(value=>/^(?:__Host-)?opentin_session=/.test(value))||'';
    const headers={[`X-OpenTin-${label}-Identity`]:workspaceIdentity(workspace,user,request.method,path+url.search,body,origin,secret,undefined,session),
      Host:new URL(origin).host,'X-Forwarded-Proto':new URL(origin).protocol.slice(0,-1)};
    for(const name of ['content-type','accept','origin',...(workspace==='crm'?['x-csrf-token']:[])])if(request.headers[name])headers[name]=request.headers[name];
    const cookies=(request.headers.cookie||'').split(';').map(value=>value.trim()).filter(value=>/^(opentin_analytics|opentin_analytics_view)=/.test(value));
    if(workspace==='analytics'&&cookies.length)headers.Cookie=cookies.join('; ');
    try{
      const result=await forward(new URL(url.pathname+url.search,upstream),{method:request.method,headers,
        ...(request.method==='POST'?{body}:{})});
      const location=result.headers.get('location');
      if(location){const destination=new URL(location,origin);
        if(destination.origin!==origin||!destination.pathname.startsWith(prefix+'/')){
          await result.body?.cancel();return fail(response,502,`${label} returned an invalid redirect.`);}
        response.setHeader('Location',destination.pathname+destination.search+destination.hash);
      }
      const setCookies=result.headers.getSetCookie();
      if((workspace==='crm'&&setCookies.length)||setCookies.some(cookie=>!/^(opentin_analytics|opentin_analytics_view)=/.test(cookie)
        ||!/;\s*Path=\/analytics(?:;|$)/i.test(cookie)||/;\s*Domain=/i.test(cookie))){
        await result.body?.cancel();response.removeHeader('Location');return fail(response,502,`${label} returned an invalid session cookie.`);}
      const parts=[];let bytes=0;
      if(result.body)for await(const part of result.body){bytes+=part.length;if(bytes>8*1024*1024)throw Error('Response limit');parts.push(part);}
      for(const name of ['content-type','content-disposition','x-robots-tag'])if(result.headers.has(name))response.setHeader(name,result.headers.get(name));
      response.setHeader('Cache-Control','private, no-store');
      response.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; connect-src 'self'; font-src 'self'; frame-src 'self' about:; frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'");
      if(setCookies.length)response.setHeader('Set-Cookie',setCookies);
      response.writeHead(result.status);response.end(request.method==='HEAD'?undefined:Buffer.concat(parts));return true;
    }catch{return fail(response,503,`${label} is temporarily unavailable. Please retry.`);}
  };
}
