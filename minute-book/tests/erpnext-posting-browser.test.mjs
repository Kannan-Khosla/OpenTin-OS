import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdir} from 'node:fs/promises';
import {createApp} from '../server/index.mjs';
import {fixtureERPNextPosting} from './erpnext-posting-fixture.mjs';

test('owner confirms ERPNext posting on mobile, tablet and desktop without rendering failures',{
  skip:process.env.OPENTIN_BROWSER_TESTS!=='1',timeout:120000
},async t=>{
  const require=createRequire(new URL('../../Opentin%20Inventory/frontend/package.json',import.meta.url));
  const {chromium}=require('@playwright/test');
  const upstream=fixtureERPNextPosting(),setupToken='Offline browser posting setup token 2030';
  const app=await createApp({...upstream.options,dbPath:':memory:',seed:false,setupToken,erpnextFinancialWritesEnabled:true});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  t.after(()=>app.close());
  const origin=`http://127.0.0.1:${app.server.address().port}`;
  let cookie='';
  async function api(path,body){
    const response=await fetch(origin+'/api/'+path,{method:body===undefined?'GET':'POST',headers:{Cookie:cookie,
      ...(body===undefined?{}:{Origin:origin,'Content-Type':'application/json','X-Minute-Book':'1'})},...(body===undefined?{}:{body:JSON.stringify(body)})});
    cookie=response.headers.get('set-cookie')?.split(';')[0]||cookie;
    const value=await response.json();assert.equal(response.status,200,JSON.stringify(value));return value;
  }
  await api('auth/setup',{username:'browser-posting-owner',displayName:'Offline owner',password:'Invented local browser password 2030',setupToken});
  await api('accounting/connection/start',{});
  await api('accounting/mappings',{revision:0,expenseAccountId:'Office Expense - OF',paymentAccountId:'Bank - OF',purchaseItemId:'OpenTin service',salesItemId:'OpenTin service'});
  const shots=new URL('../../artifacts/production-local-2026-11-30/screens/',import.meta.url);await mkdir(shots,{recursive:true});
  const browser=await chromium.launch({headless:true});t.after(()=>browser.close());
  for(const width of [320,768,1024,1440]){
    const description='Offline browser expense '+width;
    const saved=await api('accounting/documents',{workspace:'store',kind:'expense',date:'2026-11-30',description,netCents:1000,taxCents:50,
      partyId:'Fixture Supplier',paymentAccountId:'Bank - OF',taxCodeId:'purchase:GST 5% - OF',lines:[],classificationReviewed:true,taxReviewed:true});
    await api(`accounting/documents/${saved.document.id}/approve`,{revision:saved.document.revision});
    const context=await browser.newContext({viewport:{width,height:950}});context.setDefaultTimeout(5000);await context.route('**/*',route=>{
      const url=new URL(route.request().url());return url.origin===origin||url.protocol==='data:'?route.continue():route.abort();
    });
    const page=await context.newPage(),errors=[];page.on('pageerror',error=>errors.push(error.message));
    await page.goto(origin+'/#accounting');
    await page.getByLabel('Username',{exact:true}).fill('browser-posting-owner');
    await page.getByLabel('Password',{exact:true}).fill('Invented local browser password 2030');
    await page.getByRole('button',{name:'Sign in',exact:true}).click();
    await page.getByLabel('Workspace',{exact:true}).selectOption('store');
    await page.getByRole('tab',{name:'Review drafts',exact:true}).click();
    await page.getByRole('button',{name:description,exact:false}).click();
    const post=page.getByRole('button',{name:'Post to ERPNext',exact:true});
    await post.waitFor({timeout:8000});assert.equal(await post.isEnabled(),true);
    const before=upstream.writes.length;
    await post.click();
    const confirm=page.getByRole('group',{name:'Confirm ERPNext posting',exact:true});await confirm.waitFor();
    assert.equal(upstream.writes.length,before,'opening confirmation must not post');
    await page.screenshot({path:new URL(`confirm-${width}.png`,shots).pathname,fullPage:true});
    await confirm.getByRole('button',{name:'Keep reviewing',exact:true}).click();
    assert.equal(upstream.writes.length,before,'cancelling confirmation must not post');
    await post.click();await confirm.getByRole('button',{name:'Confirm post to ERPNext',exact:true}).click();
    await page.getByText(/Posted to ERPNext · LOCAL-/).waitFor();
    assert.equal(upstream.writes.length,before+2);
    await page.evaluate(()=>document.fonts.ready);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true,'page must fit its viewport');
    assert.deepEqual(errors,[]);
    await page.screenshot({path:new URL(`posted-${width}.png`,shots).pathname,fullPage:true});
    await context.close();
  }
});
