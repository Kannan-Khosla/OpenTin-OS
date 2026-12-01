import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { createApp } from '../server/index.mjs';
import { extractGstDocuments } from '../server/gst-extract.mjs';
import { fixtureDatabase } from './fixture-database.mjs';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const synthetic=(bytes,path='folder/source.txt')=>({path,name:path.split('/').at(-1),mime:'text/plain',size:bytes.length,digest:sha(bytes),kind:'text',text:bytes.length<10000?bytes.toString():'Synthetic large source',tables:[],warnings:[]});
async function fixture(t,options={}) {
 const directory=await mkdtemp(join(tmpdir(),'gst-intake-http-')), temporaryRoot=join(directory,'private'), database=fixtureDatabase();
 let now=new Date('2026-10-29T18:00:00Z');
 const seen=[], setupToken='Synthetic intake localhost setup token';
 const extract=options.extract || (async(input,config)=>{seen.push({input,config,mode:(await stat(input.path)).mode&0o777,bytes:await readFile(input.path)});config.onProgress({documents:1,pages:0});return {documents:[synthetic(await readFile(input.path),input.relativePath)]};});
 const app=await createApp({...database.options,dbPath:join(directory,'book.sqlite'),seed:false,setupToken,gstClock:()=>now,gstIntakeClock:()=>now,gstIntakeTemporaryRoot:temporaryRoot,gstIntakeExtract:extract,...options.appOptions});
 await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
 const origin=`http://127.0.0.1:${app.server.address().port}`;
 t.after(async()=>{await app.close();await database.cleanup();await rm(directory,{recursive:true,force:true});});
 async function request(path,body,cookie,headers={}) {
  const binary=Buffer.isBuffer(body), content=body===undefined?undefined:binary?body:JSON.stringify(body);
  return new Promise((resolve,reject)=>{
   const requestHeaders={...(cookie?{Cookie:cookie}:{}),...(body!==undefined?{'Content-Type':binary?'application/octet-stream':'application/json','Content-Length':Buffer.byteLength(content),Origin:origin,'X-Minute-Book':'1'}:{}),...headers};
   if(requestHeaders['Transfer-Encoding'])delete requestHeaders['Content-Length'];
   const req=httpRequest(origin+path,{method:body===undefined?'GET':'POST',headers:requestHeaders},res=>{const chunks=[];res.on('data',c=>chunks.push(c));res.on('end',()=>{const text=Buffer.concat(chunks).toString();resolve({status:res.statusCode,body:JSON.parse(text),cookie:res.headers['set-cookie']?.[0].split(';')[0]});});});req.on('error',reject);req.end(content);
  });
 }
 const setup=await request('/api/auth/setup',{username:'intake-owner',displayName:'Synthetic owner',password:'Synthetic intake owner password',setupToken});assert.equal(setup.status,200);
 const cookie=setup.cookie;
 const created=await request('/api/gst/files',{profile:{}},cookie);assert.equal(created.status,200);
 const file=created.body.file,base=`/api/gst/files/${file.id}/intake`;
 async function account(role,name=role) {const password=`Synthetic ${name} intake password`;const added=await request('/api/team',{username:`intake-${name}`,displayName:`Synthetic ${name}`,password,role},cookie);assert.equal(added.status,201);const login=await request('/api/auth/login',{username:`intake-${name}`,password});return {cookie:login.cookie,user:added.body.user};}
 async function upload(bytes=Buffer.from('Synthetic original'),who=cookie,values={}) {const start=await request(base+'/uploads',{revision:file.revision,name:'source.txt',relativePath:'folder/source.txt',size:bytes.length,...values},who);assert.equal(start.status,200,JSON.stringify(start.body));return {...start.body,bytes};}
 async function poll(id) {for(let i=0;i<150;i++){const result=await request(base+'/uploads/'+id,undefined,cookie);if(['complete','failed','cancelled','expired','committed'].includes(result.body.state))return result;await pause(10);}throw new Error('Synthetic worker did not complete');}
 return {app,request,cookie,file,base,upload,poll,seen,temporaryRoot,account,advance:ms=>{now=new Date(now.getTime()+ms);}};
}
test('raw chunks require exact offsets, support digest checked last-part retry, and commit remains repeat safe',async t=>{
 const f=await fixture(t), bytes=Buffer.alloc(1048576+5,65), job=await f.upload(bytes);
 assert.equal(job.partBytes,1048576);assert.equal(job.receivedBytes,0);
 const part=async(offset,data)=>f.request(`${f.base}/uploads/${job.id}/parts/${offset}`,data,f.cookie);
 assert.equal((await part(1,bytes.subarray(0,4))).status,409);
 let response=await part(0,bytes.subarray(0,1048576));assert.equal(response.status,200);assert.equal(response.body.receivedBytes,1048576);
 assert.equal((await part(0,bytes.subarray(0,1048576))).status,200);
 assert.equal((await part(0,Buffer.alloc(1048576,66))).status,409);
 assert.equal((await f.request(`${f.base}/uploads/${job.id}/start`,{},f.cookie)).status,409);
 assert.equal((await part(1048576,bytes.subarray(1048576))).status,200);
 response=await f.request(`${f.base}/uploads/${job.id}/start`,{},f.cookie);assert.equal(response.status,200);assert.ok(['queued','running','complete'].includes(response.body.state));
 response=await f.poll(job.id);assert.equal(response.body.state,'complete');assert.equal(response.body.result.documents[0].digest,sha(bytes));
 assert.equal(f.seen[0].mode,0o600);assert.ok(f.seen[0].input.path.startsWith(f.temporaryRoot));assert.ok(f.seen[0].config.temporaryRoot.startsWith(f.temporaryRoot));
 await assert.rejects(readFile(f.seen[0].input.path),{code:'ENOENT'});
 response=await f.request(`${f.base}/uploads/${job.id}/commit`,{revision:1},f.cookie);assert.equal(response.status,200);assert.equal(response.body.file.intakeDocuments.length,1);assert.equal(response.body.file.entries.length,0);
 const again=await f.request(`${f.base}/uploads/${job.id}/commit`,{revision:1},f.cookie);assert.equal(again.status,200);assert.deepEqual(again.body,response.body);
 assert.equal((await f.request(`${f.base}/uploads/${job.id}`,undefined,f.cookie)).body.result,undefined);
});
test('parts enforce real roles, creator binding, Origin/header/MIME and size before writes, including role revocation',async t=>{
 const f=await fixture(t),job=await f.upload(Buffer.alloc(5)),path=`${f.base}/uploads/${job.id}/parts/0`;
 const keeper=await f.account('bookkeeper'),staff=await f.account('staff');
 for(const [cookie,headers,status] of [[undefined,{},401],[staff.cookie,{},403],[keeper.cookie,{},404],[f.cookie,{Origin:'https://hostile.invalid'},403],[f.cookie,{Origin:''},403],[f.cookie,{'X-Minute-Book':''},403],[f.cookie,{'Content-Type':'application/json'},415]]) assert.equal((await f.request(path,Buffer.from('hello'),cookie,headers)).status,status);
 assert.equal((await f.request(path,Buffer.alloc(1048577),f.cookie)).status,413);
 assert.equal((await f.request(path+'?extra=1',Buffer.from('hello'),f.cookie)).status,400);
 assert.equal((await f.request(path.replace('/parts/0','/parts/00'),Buffer.from('hello'),f.cookie)).status,400);
 assert.equal((await f.request(`${f.base}/uploads/${job.id}`,undefined,f.cookie)).body.receivedBytes,0);
 const owned=await f.upload(Buffer.alloc(5),keeper.cookie);
 assert.equal((await f.request(`/api/team/${keeper.user.id}`,{role:'staff'},f.cookie)).status,200);
 assert.equal((await f.request(`${f.base}/uploads/${owned.id}/parts/0`,Buffer.from('hello'),keeper.cookie)).status,401);
});
test('start is prompt with one worker, cancel aborts and removes bytes, polling does not prevent upload expiry',async t=>{
 let release,active=0,maximum=0;
 const f=await fixture(t,{extract:async(input,{signal,onProgress})=>{active++;maximum=Math.max(maximum,active);onProgress({documents:2,pages:3});try{await new Promise((resolve,reject)=>{release=resolve;signal.addEventListener('abort',()=>reject(new Error('private source contents must not leak')),{once:true});});return {documents:[synthetic(await readFile(input.path),input.relativePath)]};}finally{active--;}}});
 const a=await f.upload(),b=await f.upload();for(const job of [a,b])assert.equal((await f.request(`${f.base}/uploads/${job.id}/parts/0`,job.bytes,f.cookie)).status,200);
 const before=Date.now();assert.equal((await f.request(`${f.base}/uploads/${a.id}/start`,{},f.cookie)).status,200);assert.ok(Date.now()-before<1000);
 await pause(20);assert.equal((await f.request(`${f.base}/uploads/${b.id}/start`,{},f.cookie)).status,200);
 assert.equal((await f.request(`${f.base}/uploads/${a.id}`,undefined,f.cookie)).body.progress.documents,2);
 assert.equal((await f.request(`${f.base}/uploads/${b.id}`,undefined,f.cookie)).body.state,'queued');
 assert.equal((await f.request(`${f.base}/uploads/${b.id}/cancel`,{},f.cookie)).body.state,'cancelled');
 assert.equal((await f.request(`${f.base}/uploads/${a.id}/cancel`,{},f.cookie)).body.state,'cancelled');assert.equal(maximum,1);
 const idle=await f.upload();f.advance(29*60*1000);assert.equal((await f.request(`${f.base}/uploads/${idle.id}`,undefined,f.cookie)).body.state,'uploading');
 f.advance(2*60*1000);assert.equal((await f.request(`${f.base}/uploads/${idle.id}`,undefined,f.cookie)).body.state,'expired');
 assert.equal((await f.request(`${f.base}/uploads/${idle.id}/parts/0`,idle.bytes,f.cookie)).status,409);
});
test('failed extraction retains a real hash pending source; stale commit and unknown schema never mutate file',async t=>{
 const f=await fixture(t,{extract:async()=>{throw new Error('Synthetic secret source contents');}}),job=await f.upload();
 assert.equal((await f.request(`${f.base}/uploads/${job.id}/parts/0`,job.bytes,f.cookie)).status,200);
 await f.request(`${f.base}/uploads/${job.id}/start`,{},f.cookie);
 const failed=await f.poll(job.id);assert.equal(failed.body.state,'failed');assert.doesNotMatch(JSON.stringify(failed.body),/secret source/);assert.equal(failed.body.result.documents[0].digest,sha(job.bytes));
 assert.equal((await f.request(`/api/gst/files/${f.file.id}/profile`,{revision:1,profile:{businessName:'Changed'}},f.cookie)).status,200);
 assert.equal((await f.request(`${f.base}/uploads/${job.id}/commit`,{revision:1},f.cookie)).status,409);
 assert.equal((await f.request(`${f.base}/uploads/${job.id}/commit`,{revision:2,documents:[]},f.cookie)).status,400);
 const committed=await f.request(`${f.base}/uploads/${job.id}/commit`,{revision:2},f.cookie);assert.equal(committed.status,200);assert.equal(committed.body.file.intakeDocuments[0].decision,'pending');assert.equal(committed.body.file.intakeDocuments[0].kind,'unsupported');
});
test('exact review route alone permits 2 MiB JSON; ordinary endpoints keep 64 KiB limits',async t=>{
 const f=await fixture(t),huge='x'.repeat(70000);
 assert.equal((await f.request(`/api/gst/files/${f.file.id}/profile`,{revision:1,profile:{businessName:huge}},f.cookie)).status,413);
 assert.equal((await f.request(f.base+'/review',{revision:1,documentId:'missing',decision:'excluded',reviewed:true,reason:huge},f.cookie)).status,404);
 assert.equal((await f.request(f.base+'/review',{revision:1,documentId:'missing',decision:'excluded',reviewed:true,reason:'x'.repeat(2*1024*1024)},f.cookie)).status,413);
});
test('real tiny local worker integrates and cleanup leaves caller temporary root intact',async t=>{
 const f=await fixture(t,{extract:extractGstDocuments}),job=await f.upload(Buffer.from('Invented local text only'));
 await f.request(`${f.base}/uploads/${job.id}/parts/0`,job.bytes,f.cookie);await f.request(`${f.base}/uploads/${job.id}/start`,{},f.cookie);
 const result=await f.poll(job.id);assert.equal(result.body.state,'complete');assert.equal(result.body.result.documents[0].text,'Invented local text only');
 await f.app.close();assert.deepEqual(await readdir(f.temporaryRoot),[]);
});
test('uploads have bounded counts and reserved bytes, and metadata is never used as a disk path',async t=>{
 const f=await fixture(t);
 for(const values of [{size:96*1024*1024+1},{size:1.1},{name:'../source.txt'},{relativePath:'../outside'},{relativePath:'/absolute'},{unknown:true}])assert.ok((await f.request(f.base+'/uploads',{revision:1,name:'source.txt',relativePath:'folder/source.txt',size:1,...values},f.cookie)).status>=400);
 const a=await f.upload(Buffer.alloc(1),f.cookie,{size:96*1024*1024}),b=await f.upload(Buffer.alloc(1),f.cookie,{size:96*1024*1024});
 assert.equal((await f.request(f.base+'/uploads',{revision:1,name:'source.txt',relativePath:'source.txt',size:96*1024*1024},f.cookie)).status,409);
 for(const job of [a,b])await f.request(`${f.base}/uploads/${job.id}/cancel`,{},f.cookie);
 const ids=[];for(let i=0;i<16;i++)ids.push((await f.upload()).id);
 assert.equal((await f.request(f.base+'/uploads',{revision:1,name:'source.txt',relativePath:'source.txt',size:1},f.cookie)).status,409);
 await f.request(`${f.base}/uploads/${ids[0]}/cancel`,{},f.cookie);assert.ok((await f.upload()).id);
});
test('job creation rejects changed files, review API returns detail, and jobs cannot cross GST file IDs',async t=>{
 const f=await fixture(t),job=await f.upload();
 const other=await f.request('/api/gst/files',{profile:{}},f.cookie);
 assert.equal((await f.request(`/api/gst/files/${other.body.file.id}/intake/uploads/${job.id}`,undefined,f.cookie)).status,404);
 await f.request(`${f.base}/uploads/${job.id}/parts/0`,job.bytes,f.cookie);await f.request(`${f.base}/uploads/${job.id}/start`,{},f.cookie);await f.poll(job.id);
 const committed=await f.request(`${f.base}/uploads/${job.id}/commit`,{revision:1},f.cookie);
 const body={revision:2,documentId:committed.body.file.intakeDocuments[0].id,decision:'supporting',reason:'Reviewed synthetic source',reviewed:true};
 const reviewed=await f.request(f.base+'/review',body,f.cookie);assert.equal(reviewed.status,200);assert.equal(reviewed.body.file.revision,3);assert.equal(reviewed.body.file.intakeDocuments[0].decision,'supporting');
 assert.equal((await f.request(f.base+'/uploads',{revision:1,name:'source.txt',relativePath:'source.txt',size:1},f.cookie)).status,409);
});
test('concurrent last-offset writes cannot both modify upload bytes',async t=>{
 const f=await fixture(t),job=await f.upload(Buffer.alloc(5)),path=`${f.base}/uploads/${job.id}/parts/0`;
 const results=await Promise.all([f.request(path,Buffer.from('first'),f.cookie),f.request(path,Buffer.from('other'),f.cookie)]);
 assert.deepEqual(results.map(x=>x.status).sort(),[200,409]);
 assert.equal((await f.request(`${f.base}/uploads/${job.id}`,undefined,f.cookie)).body.receivedBytes,5);
});

test('chunked oversized raw parts return 413 without writing bytes or resetting the HTTP connection',async t=>{
 const f=await fixture(t),job=await f.upload(Buffer.alloc(1048576));
 const result=await f.request(`${f.base}/uploads/${job.id}/parts/0`,Buffer.alloc(1048577),f.cookie,{'Transfer-Encoding':'chunked'});
 assert.equal(result.status,413);assert.equal((await f.request(`${f.base}/uploads/${job.id}`,undefined,f.cookie)).body.receivedBytes,0);
});

test('empty source files remain accounted for with the real empty-byte digest',async t=>{
 const f=await fixture(t),job=await f.upload(Buffer.alloc(0));
 assert.equal(job.receivedBytes,0);assert.equal((await f.request(`${f.base}/uploads/${job.id}/start`,{},f.cookie)).status,200);
 const result=await f.poll(job.id);assert.equal(result.body.state,'complete');assert.equal(result.body.result.documents[0].digest,sha(Buffer.alloc(0)));
 const committed=await f.request(`${f.base}/uploads/${job.id}/commit`,{revision:1},f.cookie);assert.equal(committed.status,200);assert.equal(committed.body.file.intakeDocuments[0].size,0);
});
test('upload names obey the same UTF-8 bounds as durable and failed-source metadata',async t=>{
 const f=await fixture(t);assert.equal((await f.request(f.base+'/uploads',{revision:1,name:'🧾'.repeat(1100),relativePath:'source.txt',size:1},f.cookie)).status,400);
});
test('a committed failed extraction can retry the same bytes into its existing pending source',async t=>{
 let calls=0;const f=await fixture(t,{extract:async input=>{if(++calls===1)throw new Error('Synthetic parser failure');return {documents:[synthetic(await readFile(input.path),input.relativePath)]};}});
 const first=await f.upload();await f.request(`${f.base}/uploads/${first.id}/parts/0`,first.bytes,f.cookie);await f.request(`${f.base}/uploads/${first.id}/start`,{},f.cookie);await f.poll(first.id);
 const failed=await f.request(`${f.base}/uploads/${first.id}/commit`,{revision:1},f.cookie),documentId=failed.body.file.intakeDocuments[0].id;
 const retry=await f.upload(first.bytes,f.cookie,{revision:2,relativePath:'retry/source.txt'});await f.request(`${f.base}/uploads/${retry.id}/parts/0`,retry.bytes,f.cookie);await f.request(`${f.base}/uploads/${retry.id}/start`,{},f.cookie);await f.poll(retry.id);
 const refreshed=await f.request(`${f.base}/uploads/${retry.id}/commit`,{revision:2},f.cookie);assert.equal(refreshed.status,200);assert.equal(refreshed.body.file.intakeDocuments.length,1);assert.equal(refreshed.body.file.intakeDocuments[0].id,documentId);assert.equal(refreshed.body.file.intakeDocuments[0].kind,'text');assert.equal(refreshed.body.file.intakeDocuments[0].aliases.length,2);assert.equal(refreshed.body.file.intakeDocuments[0].decision,'pending');assert.equal(refreshed.body.file.entries.length,0);
});

test('failed shutdown cleanup is explicit and app close can retry before closing the account database',async t=>{
 const f=await fixture(t),job=await f.upload(Buffer.alloc(0)),root=join(f.temporaryRoot,(await readdir(f.temporaryRoot))[0]),jobRoot=join(root,`upload-${job.id}`);
 t.after(async()=>{await chmod(jobRoot,0o700).catch(()=>{});f.app.server.closeAllConnections();await new Promise(resolve=>f.app.server.close(resolve));});await chmod(jobRoot,0o500);
 try {await assert.rejects(f.app.close(),error=>error.status===503&&/cleanup/i.test(error.message));assert.equal((await f.request('/api/gst/state',undefined,f.cookie)).status,200);assert.ok((await stat(join(jobRoot,'source.bytes'))).isFile());}
 finally {await chmod(jobRoot,0o700).catch(()=>{});}
 await f.app.close();assert.deepEqual(await readdir(f.temporaryRoot),[]);
});
test('HTTP cleanup failures expose no result and reject commit until deletion succeeds on retry',async t=>{
 let jobRoot,inputPath;const f=await fixture(t,{extract:async input=>{inputPath=input.path;jobRoot=join(input.path,'..');const result=synthetic(await readFile(input.path),input.relativePath);await chmod(jobRoot,0o500);return {documents:[result]};}}),job=await f.upload();
 try {
  await f.request(`${f.base}/uploads/${job.id}/parts/0`,job.bytes,f.cookie);await f.request(`${f.base}/uploads/${job.id}/start`,{},f.cookie);
  let result;for(let i=0;i<100;i++){result=await f.request(`${f.base}/uploads/${job.id}`,undefined,f.cookie);if(result.body.state==='cleanup_failed')break;await pause(5);}
  assert.equal(result.body.state,'cleanup_failed');assert.equal(result.body.result,undefined);assert.match(result.body.error,/cleanup/i);assert.equal((await readFile(inputPath)).length,job.bytes.length);
  assert.equal((await f.request(`${f.base}/uploads/${job.id}/commit`,{revision:1},f.cookie)).status,409);
 }finally{if(jobRoot)await chmod(jobRoot,0o700).catch(()=>{});}
 assert.equal((await f.request(`${f.base}/uploads/${job.id}/start`,{},f.cookie)).body.state,'complete');await assert.rejects(stat(inputPath),{code:'ENOENT'});
 assert.equal((await f.request(`${f.base}/uploads/${job.id}/commit`,{revision:1},f.cookie)).status,200);
});
