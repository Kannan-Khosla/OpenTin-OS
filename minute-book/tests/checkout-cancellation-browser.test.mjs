import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdir} from 'node:fs/promises';
import {createApp} from '../server/index.mjs';

test('counter cancellation confirms once, preserves an uncertain reservation and fits four viewports',{
  skip:process.env.OPENTIN_BROWSER_TESTS!=='1',timeout:60000,
},async t=>{
  const require=createRequire(new URL('../../Opentin%20Inventory/frontend/package.json',import.meta.url));
  const {chromium}=require('@playwright/test');
  const app=await createApp({dbPath:':memory:',seed:false,setupToken:'Invented local cancellation setup'});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));t.after(()=>app.close());
  const origin=`http://127.0.0.1:${app.server.address().port}`;
  const setup=await fetch(origin+'/api/auth/setup',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json','X-Minute-Book':'1'},
    body:JSON.stringify({username:'cancellation-owner',displayName:'Local owner',password:'Invented cancellation password 2030',setupToken:'Invented local cancellation setup'})});
  assert.equal(setup.status,200);
  const browser=await chromium.launch({headless:true});t.after(()=>browser.close());
  const shots=new URL('../../artifacts/production-local-2026-11-30/screens/',import.meta.url);await mkdir(shots,{recursive:true});
  for(const width of [320,768,1024,1440]){
    let requests=0,cancelled=false;
    const transaction={id:'b1111111-1111-4111-8111-111111111111',source:'woocommerce',type:'sale',channel:'counter',
      description:'Offline cancellation fixture',method:'card',amountCents:1050,wooOrderId:'9001',paymentStatus:'pending',
      paymentVerified:false,fulfillmentStatus:'reserved',date:'2026-11-30'};
    const context=await browser.newContext({viewport:{width,height:950}});context.setDefaultTimeout(6000);
    await context.route('**/*',async route=>{
      const url=new URL(route.request().url());
      if(url.origin!==origin&&url.protocol!=='data:')return route.abort();
      if(url.pathname==='/api/state'){
        const response=await route.fetch(),state=await response.json();
        state.connection={...state.connection,connected:true,capabilities:{...state.connection?.capabilities,cancelSales:true}};
        return route.fulfill({response,json:state});
      }
      if(url.pathname==='/api/sales/open')return route.fulfill({json:{transactions:cancelled?[]:[transaction],page:1,pageSize:20,total:cancelled?0:1}});
      if(url.pathname===`/api/sales/${transaction.id}/cancel`){
        assert.equal(route.request().method(),'POST');requests++;
        if(width===320)return route.fulfill({status:409,json:{error:'A payment attempt may have started. Stock is retained for reconciliation.'}});
        cancelled=true;
        return route.fulfill({json:{transaction:{...transaction,paymentStatus:'cancelled',fulfillmentStatus:'unallocated'}}});
      }
      return route.continue();
    });
    const page=await context.newPage(),errors=[];page.on('pageerror',error=>errors.push(error.message));
    await page.goto(origin+'/#checkout');
    await page.getByLabel('Username',{exact:true}).fill('cancellation-owner');
    await page.getByLabel('Password',{exact:true}).fill('Invented cancellation password 2030');
    await page.getByRole('button',{name:'Sign in',exact:true}).click();
    await page.getByLabel('Workspace',{exact:true}).selectOption('store');
    await page.getByRole('button',{name:/Order #9001/}).click();
    const dialog=page.getByRole('dialog');
    await dialog.getByRole('button',{name:'Cancel unpaid sale',exact:true}).click();
    const confirm=dialog.getByRole('group',{name:'Confirm unpaid cancellation',exact:true});await confirm.waitFor();
    assert.equal(requests,0);
    await confirm.getByRole('button',{name:'Keep sale open',exact:true}).click();assert.equal(requests,0);
    await dialog.getByRole('button',{name:'Cancel unpaid sale',exact:true}).click();
    await confirm.getByRole('button',{name:'Confirm unpaid cancellation',exact:true}).click();
    if(width===320){
      await dialog.getByRole('alert').filter({hasText:'Stock is retained for reconciliation.'}).waitFor();
      await dialog.getByText('Stock reserved',{exact:true}).waitFor();
    }else{
      await page.getByText('Unpaid sale cancelled. Stock reservation released.',{exact:true}).waitFor();
      await page.getByText('All counter sales are up to date.',{exact:true}).waitFor();
      assert.equal(await dialog.count(),0);
    }
    assert.equal(requests,1);assert.deepEqual(errors,[]);
    await page.evaluate(()=>document.fonts.ready);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
    await page.screenshot({path:new URL(`cancel-${width}.png`,shots).pathname,fullPage:true});
    await context.close();
  }
});
