import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';

test('the local checkout launcher cannot inherit another database or hosted origin', {timeout:25000}, async t => {
  const root=await mkdtemp('/private/tmp/opentin-checkout-isolation-');
  const child=spawn(process.execPath,['development/run-local-checkout.mjs'],{cwd:new URL('../',import.meta.url),env:{PATH:process.env.PATH,HOME:process.env.HOME,TMPDIR:'/private/tmp',NODE_ENV:'test',
    OPENTIN_LOCAL_CHECKOUT_DIR:root,DATABASE_URL:'postgresql://do-not-connect@127.0.0.1:1/never_open',MINUTE_BOOK_PUBLIC_ORIGIN:'https://should-not-be-used.example.invalid',MINUTE_BOOK_ACCOUNTING_PROVIDER:'not-a-real-provider'}});
  const ended=new Promise(resolve=>child.once('exit',resolve));let output='';
  child.stdout.on('data',data=>{output+=data;});child.stderr.on('data',data=>{output+=data;});
  t.after(async()=>{if(child.exitCode===null){child.kill('SIGTERM');await ended;}await rm(root,{recursive:true,force:true});});
  const ready=await Promise.race([new Promise(resolve=>child.stdout.on('data',()=>{if(output.includes('OpenTin local checkout ready:'))resolve(true);})),ended.then(()=>false)]);
  assert.ok(ready,'The isolated launcher should start despite deliberately invalid inherited database/hosted settings. '+output.slice(-1000));
  const runtime=JSON.parse(await readFile(root+'/runtime.json','utf8'));
  assert.equal(runtime.storage,'sqlite');assert.equal(runtime.integrations,'disabled');
  assert.equal((await fetch(runtime.url+'/api/health')).status,200);
});
