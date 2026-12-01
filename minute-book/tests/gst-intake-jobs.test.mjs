import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, mkdir, writeFile, readFile, readdir, rm, symlink, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createGstIntakeJobs } from '../server/gst-intake-jobs.mjs';
const actor={id:'synthetic-owner',role:'owner'},fileId='synthetic-file',scope='synthetic-job-restart';
const gst={get:async()=>({file:{status:'draft',revision:1}})};
const hash=value=>createHash('sha256').update(value).digest('hex');
test('independent in-memory apps cannot remove each other\'s private GST workspace', async t => {
 const {createApp}=await import('../server/index.mjs');
 const directory=await mkdtemp(join(tmpdir(),'gst-memory-isolation-'));
 const apps=[];
 t.after(async()=>{for(const app of apps)await app.close();await rm(directory,{recursive:true,force:true});});
 for(let i=0;i<2;i++)apps.push(await createApp({dbPath:':memory:',seed:false,gstIntakeTemporaryRoot:directory}));
 assert.equal((await readdir(directory)).length,2,'Separate memory databases need separate upload scopes.');
 await apps[0].close();
 assert.equal((await readdir(directory)).length,1,'Closing one app must preserve the other app\'s directory.');
 await apps[1].close();
 assert.deepEqual(await readdir(directory),[]);
});
test('startup removes only marked dead-process orphan jobs within its own private root',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'gst-orphan-test-')),root=join(directory,`opentin-gst-intake-${hash(scope).slice(0,24)}`);
 t.after(()=>rm(directory,{recursive:true,force:true}));await mkdir(root,{mode:0o700});
 const orphan=join(root,`upload-${randomUUID()}`),live=join(root,`upload-${randomUUID()}`),unmarked=join(root,`upload-${randomUUID()}`),outside=join(directory,'outside');
 for(const path of [orphan,live,unmarked,outside])await mkdir(path,{mode:0o700});
 await writeFile(join(orphan,'lease.json'),JSON.stringify({kind:'opentin-gst-intake-v1',pid:2147483647}));
 await writeFile(join(live,'lease.json'),JSON.stringify({kind:'opentin-gst-intake-v1',pid:process.pid}));
 await writeFile(join(outside,'original.txt'),'Synthetic retained original');
 await symlink(outside,join(root,`upload-${randomUUID()}`));
 const jobs=await createGstIntakeJobs({gst,temporaryRoot:directory,scope});
 await assert.rejects(stat(orphan),{code:'ENOENT'});
 assert.ok((await stat(live)).isDirectory());assert.ok((await stat(unmarked)).isDirectory());assert.equal(await readFile(join(outside,'original.txt'),'utf8'),'Synthetic retained original');
 await jobs.close();assert.ok((await stat(live)).isDirectory());
});
test('close aborts an active extractor, removes uploaded bytes and bridge scratch, and restart loses only uncommitted jobs',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'gst-close-test-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 let inputPath,scratch,aborted=false;
 const jobs=await createGstIntakeJobs({gst,temporaryRoot:directory,scope,extract:async(input,{signal,temporaryRoot})=>{
  inputPath=input.path;scratch=join(temporaryRoot,'synthetic-bridge-scratch');await mkdir(scratch);await writeFile(join(scratch,'temporary.txt'),'Synthetic only');
  await new Promise((resolve,reject)=>{signal.addEventListener('abort',()=>{aborted=true;reject(new Error('cancelled'));},{once:true});if(signal.aborted){aborted=true;reject(new Error('cancelled'));}});
 }});
 const a=await jobs.create(fileId,{revision:1,name:'source.txt',relativePath:'folder/source.txt',size:5},actor);
 const bytes=Buffer.from('hello');
 const request={headers:{'content-type':'application/octet-stream','content-length':'5'},async *[Symbol.asyncIterator](){yield bytes;}};
 await jobs.part(fileId,a.id,'0',request,actor,async()=>actor);await jobs.start(fileId,a.id,{},actor);
 for(let i=0;i<100&&!scratch;i++)await new Promise(resolve=>setTimeout(resolve,1));
 await jobs.close();assert.equal(aborted,true);await assert.rejects(stat(inputPath),{code:'ENOENT'});await assert.rejects(stat(scratch),{code:'ENOENT'});assert.deepEqual(await readdir(directory),[]);
 const restarted=await createGstIntakeJobs({gst,temporaryRoot:directory,scope});
 await assert.rejects(restarted.get(fileId,a.id,actor),error=>error.status===404);await restarted.close();
});
test('role is revalidated after the raw request is read and before any byte write',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'gst-role-race-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 const jobs=await createGstIntakeJobs({gst,temporaryRoot:directory,scope});t.after(()=>jobs.close());
 const job=await jobs.create(fileId,{revision:1,name:'source.txt',relativePath:'source.txt',size:5},actor);
 const request={headers:{'content-type':'application/octet-stream'},async *[Symbol.asyncIterator](){yield Buffer.from('hello');}};
 await assert.rejects(jobs.part(fileId,job.id,'0',request,actor,async()=>({...actor,role:'staff'})),error=>error.status===403);
 assert.equal((await jobs.get(fileId,job.id,actor)).receivedBytes,0);
 const root=(await readdir(directory))[0], path=join(directory,root,`upload-${job.id}`,'source.bytes');assert.equal((await readFile(path)).length,0);
});
test('failed app initialization closes its intake manager and removes the private upload root',async t=>{
 const {createApp}=await import('../server/index.mjs');
 const directory=await mkdtemp(join(tmpdir(),'gst-init-close-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 const temporaryRoot=join(directory,'private');
 await assert.rejects(createApp({dbPath:join(directory,'book.sqlite'),seed:false,gstIntakeTemporaryRoot:temporaryRoot,inventoryTarget:'https://example.invalid'}),/private loopback/);
 assert.deepEqual(await readdir(temporaryRoot),[]);
});
test('completed extraction payload capacity is bounded and cancellation releases retained results',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'gst-result-capacity-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 const original=Buffer.from('hello'),text='x'.repeat(256*1024);
 const source=(path,data,body)=>({path,name:path.split('/').at(-1),mime:'text/plain',size:data.length,digest:hash(data),kind:'text',text:body,tables:[],warnings:[]});
 const documents=[source('source.txt',original,'hello'),...Array.from({length:70},(_,i)=>source(`member-${i}.txt`,Buffer.from(text),text))];
 const jobs=await createGstIntakeJobs({gst,temporaryRoot:directory,scope,extract:async()=>({documents})});t.after(()=>jobs.close());
 async function run(){const job=await jobs.create(fileId,{revision:1,name:'source.txt',relativePath:'source.txt',size:5},actor);await jobs.part(fileId,job.id,'0',{headers:{'content-type':'application/octet-stream'},async *[Symbol.asyncIterator](){yield original;}},actor,async()=>actor);await jobs.start(fileId,job.id,{},actor);for(let i=0;i<100;i++){const result=await jobs.get(fileId,job.id,actor);if(['complete','failed'].includes(result.state))return result;await new Promise(resolve=>setTimeout(resolve,1));}throw new Error('Synthetic capacity worker did not finish');}
 const a=await run(),b=await run(),c=await run(),overflow=await run();
 assert.equal(a.state,'complete');assert.equal(b.state,'complete');assert.equal(c.state,'complete');assert.equal(overflow.state,'failed');assert.equal(overflow.result.documents.length,1);assert.equal(overflow.result.documents[0].digest,hash(original));
 await jobs.cancel(fileId,a.id,{},actor);assert.equal((await jobs.get(fileId,a.id,actor)).result,undefined);assert.equal((await run()).state,'complete');
});

test('cleanup failure stays explicit and noncommittable until a retry actually deletes source bytes',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'gst-cleanup-failure-'));let inputPath,jobRoot,commits=0;
 const jobs=await createGstIntakeJobs({gst:{...gst,commitIntake:async()=>{commits++;return {committed:true};}},temporaryRoot:directory,scope,extract:async input=>{inputPath=input.path;jobRoot=dirname(input.path);await chmod(jobRoot,0o500);return {documents:[{path:'source.txt',name:'source.txt',mime:'text/plain',size:0,digest:hash(Buffer.alloc(0)),kind:'text',text:'',tables:[],warnings:[]}]};}});
 t.after(async()=>{if(jobRoot)await chmod(jobRoot,0o700).catch(()=>{});await jobs.close().catch(()=>{});await rm(directory,{recursive:true,force:true});});
 const job=await jobs.create(fileId,{revision:1,name:'source.txt',relativePath:'source.txt',size:0},actor);await jobs.start(fileId,job.id,{},actor);
 let state;for(let i=0;i<100;i++){state=await jobs.get(fileId,job.id,actor);if(!['running','cleaning'].includes(state.state))break;await new Promise(resolve=>setTimeout(resolve,2));}
 assert.equal(state.state,'cleanup_failed');assert.match(state.error,/cleanup/i);assert.equal(state.result,undefined);assert.equal((await readFile(inputPath)).length,0);
 await assert.rejects(jobs.commit(fileId,job.id,{revision:1},actor),error=>error.status===409);assert.equal(commits,0);
 await chmod(jobRoot,0o700);state=await jobs.start(fileId,job.id,{},actor);assert.equal(state.state,'complete');await assert.rejects(stat(inputPath),{code:'ENOENT'});
 assert.deepEqual(await jobs.commit(fileId,job.id,{revision:1},actor),{committed:true});assert.equal(commits,1);
});
test('cancelling workers retain job slots and declared-byte reservations until actual cleanup finishes',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'gst-cancel-capacity-'));let release,noticeAbort,workerStarted;
 const started=new Promise(resolve=>{workerStarted=resolve;}),aborted=new Promise(resolve=>{noticeAbort=resolve;}),gate=new Promise(resolve=>{release=resolve;});
 const jobs=await createGstIntakeJobs({gst,temporaryRoot:directory,scope,extract:async(input,{signal})=>{signal.addEventListener('abort',noticeAbort,{once:true});workerStarted();await gate;throw new Error('Synthetic cancellation settled');}});
 let cancelling;t.after(async()=>{release();await cancelling?.catch(()=>{});await jobs.close();await rm(directory,{recursive:true,force:true});});
 const active=await jobs.create(fileId,{revision:1,name:'source.txt',relativePath:'source.txt',size:1},actor);
 await jobs.part(fileId,active.id,'0',{headers:{'content-type':'application/octet-stream'},async *[Symbol.asyncIterator](){yield Buffer.from('x');}},actor,async()=>actor);await jobs.start(fileId,active.id,{},actor);await started;
 for(const size of [96*1024*1024,96*1024*1024,64*1024*1024-1,...Array(12).fill(0)])await jobs.create(fileId,{revision:1,name:'idle.txt',relativePath:'idle.txt',size},actor);
 cancelling=jobs.cancel(fileId,active.id,{},actor);await aborted;
 await assert.rejects(jobs.create(fileId,{revision:1,name:'new.txt',relativePath:'new.txt',size:1},actor),error=>error.status===409);
 const root=join(directory,`opentin-gst-intake-${hash(scope).slice(0,24)}`);assert.equal((await readdir(root)).length,16);
 release();assert.equal((await cancelling).state,'cancelled');await jobs.create(fileId,{revision:1,name:'new.txt',relativePath:'new.txt',size:1},actor);assert.equal((await readdir(root)).length,16);
});
test('startup surfaces marked orphan cleanup failure and safely retries after permission restoration',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'gst-orphan-cleanup-failure-')),root=join(directory,`opentin-gst-intake-${hash(scope).slice(0,24)}`),orphan=join(root,`upload-${randomUUID()}`);
 await mkdir(orphan,{recursive:true,mode:0o700});await writeFile(join(orphan,'lease.json'),JSON.stringify({kind:'opentin-gst-intake-v1',pid:2147483647}));await writeFile(join(orphan,'source.bytes'),'Synthetic only');await chmod(orphan,0o500);
 let jobs;t.after(async()=>{await chmod(orphan,0o700).catch(()=>{});await jobs?.close();await rm(directory,{recursive:true,force:true});});
 await assert.rejects(async()=>{jobs=await createGstIntakeJobs({gst,temporaryRoot:directory,scope});},error=>error.status===503&&/cleanup/i.test(error.message));
 assert.equal(await readFile(join(orphan,'source.bytes'),'utf8'),'Synthetic only');await chmod(orphan,0o000);
 await assert.rejects(async()=>{jobs=await createGstIntakeJobs({gst,temporaryRoot:directory,scope});},error=>error.status===503&&/cleanup/i.test(error.message));
 await chmod(orphan,0o700);jobs=await createGstIntakeJobs({gst,temporaryRoot:directory,scope});await assert.rejects(stat(orphan),{code:'ENOENT'});
});
test('expiry retains failed cleanup across TTL sweeps until the private bytes are actually removed',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'gst-expiry-cleanup-'));let now=new Date('2026-10-29T18:00:00Z');
 const jobs=await createGstIntakeJobs({gst,temporaryRoot:directory,scope,clock:()=>now});
 const job=await jobs.create(fileId,{revision:1,name:'source.txt',relativePath:'source.txt',size:1},actor),path=join(directory,`opentin-gst-intake-${hash(scope).slice(0,24)}`,`upload-${job.id}`);
 t.after(async()=>{await chmod(path,0o700).catch(()=>{});await jobs.close();await rm(directory,{recursive:true,force:true});});
 await chmod(path,0o500);now=new Date(now.getTime()+31*60*1000);assert.equal((await jobs.get(fileId,job.id,actor)).state,'cleanup_failed');
 now=new Date(now.getTime()+31*60*1000);assert.equal((await jobs.get(fileId,job.id,actor)).state,'cleanup_failed');assert.ok((await stat(join(path,'source.bytes'))).isFile());
 await assert.rejects(jobs.commit(fileId,job.id,{revision:1},actor),error=>error.status===409);
 await chmod(path,0o700);assert.equal((await jobs.get(fileId,job.id,actor)).state,'expired');await assert.rejects(stat(path),{code:'ENOENT'});
});
