import {expect,test} from '@playwright/test';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';

const origin=process.env.OPENTIN_E2E_OS_URL;
const username=process.env.OPENTIN_E2E_OS_USERNAME,password=process.env.OPENTIN_E2E_OS_PASSWORD;
const enabled=process.env.OPENTIN_E2E_ANALYTICS_SALES==='1'&&origin&&username&&password;
const control=process.env.OPENTIN_E2E_SALES_CONTROL_DIR;
if(control&&!control.startsWith('/private/tmp/opentin-sales-preview-'))throw Error('Sales scenario controls must be private disposable fixtures.');
if(origin&&!['127.0.0.1','localhost'].includes(new URL(origin).hostname))throw Error('Sales acceptance requires an isolated localhost fixture.');

test.describe('Analytics sales connector',()=>{
  test.skip(!enabled,'Requires the synthetic local sales fixture and private local account.');
  let context;
  test.beforeAll(async({browser})=>{
    context=await browser.newContext({colorScheme:'light'});
    await context.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
    const page=await context.newPage();await page.goto(origin+'/');
    await page.getByLabel('Username',{exact:true}).fill(username);
    await page.getByLabel('Password',{exact:true}).fill(password);
    await page.getByRole('button',{name:'Sign in',exact:true}).click();
    await expect(page.locator('.os-books')).toBeVisible();await page.close();
  });
  test.afterAll(async()=>context?.close());

  async function reconnect(page){
    await page.goto(origin+'/#connections');
    await page.getByRole('button',{name:'Save connection',exact:true}).click();
    await expect(page.getByText('Connection saved on the server. Open Analytics to check read-only sales reporting.',{exact:true})).toBeVisible();
  }

  for(const width of [320,390,768,1440])for(const slug of ['', 'revenue','orders','customers','products','geography','performance','sources']){
    test(`${width}px verified sales ${slug||'overview'}`,async()=>{
      const page=await context.newPage(),errors=[],failed=[];
      page.on('pageerror',error=>errors.push(error.message));
      page.on('console',message=>{if(['error','warning'].includes(message.type()))errors.push(message.text());});
      page.on('requestfailed',request=>failed.push(new URL(request.url()).pathname));
      try{
        await page.setViewportSize({width,height:width<768?844:900});
        const response=await page.goto(origin+`/analytics/${slug}?range=7`);
        expect(response.status()).toBe(200);await expect(page.locator('h1').first()).toBeVisible();
        await expect(page.getByLabel('Username',{exact:true})).toHaveCount(0);
        if(slug===''||slug==='revenue')await expect(page.locator('[id="revenue.net_sales"] .tile-value')).toHaveText('$30.15');
        if(slug==='revenue')await expect(page.locator('[id="revenue.average_order_value"] .tile-value')).toHaveText('$15.08');
        if(slug==='orders')await expect(page.locator('[id="orders.orders"] .tile-value')).toHaveText('2');
        if(slug==='customers')await expect(page.locator('[id="customers.customers"] .tile-value')).toHaveText('2');
        if(slug==='products')await expect(page.locator('[id="products.top_products"]')).toContainText('Synthetic product');
        if(slug==='geography')await expect(page.locator('[id="geography.orders_by_province"]')).toContainText('CA-AB');
        if(slug==='sources')await expect(page.locator('.conn').filter({has:page.getByRole('heading',{name:'WooCommerce orders',exact:true})})).toContainText('Read-only WooCommerce sales reporting');
        await page.evaluate(()=>document.fonts.ready);
        await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
        expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width+1);
        expect(await page.evaluate(()=>document.body.scrollWidth)).toBeLessThanOrEqual(width+1);
        await expect(page.locator('[aria-busy="true"]:visible,.loading-state:visible')).toHaveCount(0);
        expect(errors).toEqual([]);expect(failed).toEqual([]);
      }finally{await page.close();}
    });
  }

  for(const width of [390,1440])test(`${width}px ranges, comparisons, chart tables and refresh agree with the backend`,async()=>{
    const page=await context.newPage();try{
      await page.setViewportSize({width,height:900});await page.goto(origin+'/analytics/revenue?range=7');
      for(const [days,amount,orders] of [[7,'$30.15',2],[28,'$50.25',3],[90,'$50.25',3]]){
        await page.getByRole('group',{name:'Reporting range'}).getByRole('link',{name:`${days} days`,exact:true}).click();
        await expect(page).toHaveURL(new RegExp(`/analytics/revenue${days===28?'$':`\\?range=${days}$`}`));
        await expect(page.locator('[id="revenue.net_sales"] .tile-value')).toHaveText(amount);
        const response=await context.request.get(origin+`/analytics/api/payload.json?range=${days}`);
        expect(response.status()).toBe(200);const payload=await response.json();
        expect(payload.orders.orders.value).toBe(orders);expect(payload.meta.range_days).toBe(days);
        expect(payload.revenue.revenue_trend.value).toHaveLength(days);
        expect(JSON.stringify(payload)).not.toMatch(/fixture-\d+@|customer_id|consumerSecret|consumerKey|Bearer /);
      }
      const card=page.locator('[id="revenue.revenue_trend"]');
      await card.getByText('View as table',{exact:true}).click();await expect(card.getByRole('table')).toBeVisible();
      expect(await card.getByRole('row').count()).toBe(91);
      await page.getByRole('link',{name:'Refresh',exact:true}).click();
      await expect(page.locator('[id="revenue.net_sales"] .tile-value')).toHaveText('$50.25');
    }finally{await page.close();}
  });

  for(const width of [390,1440])test(`${width}px empty, refund-allocation, failure and recovery states`,async()=>{
    test.skip(!control,'Requires the private synthetic-provider controls.');
    const page=await context.newPage();
    await page.setViewportSize({width,height:900});
    try{
      for(const scenario of ['empty','unitemized','failure','normal']){
        await writeFile(join(control,'scenario.txt'),scenario,{mode:0o600});await reconnect(page);
        await page.goto(origin+'/analytics/revenue?range=7');
        await page.getByRole('button',{name:'Setup',exact:true}).click();
        const tile=page.locator('[id="revenue.net_sales"]');
        if(scenario==='empty'){
          await expect(tile.locator('.tile-value')).toHaveText('$0.00');
          await expect(page.locator('[id="revenue.average_order_value"]')).toContainText('No denominator yet');
        }else if(scenario==='normal')await expect(tile.locator('.tile-value')).toHaveText('$30.15');
        else{
          await expect(tile.locator('.tile-na')).toHaveText('No figure yet');
          await tile.getByText('Why, and how to fix it',{exact:true}).click();
          await expect(tile).toContainText(scenario==='unitemized'?'not fully itemized':'check the saved store credentials');
        }
      }
      expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width+1);
    }finally{
      await writeFile(join(control,'scenario.txt'),'normal',{mode:0o600});await reconnect(page);await page.close();
    }
  });

  test('workspace traversal and refreshed deep links preserve the shared sign-in',async()=>{
    const page=await context.newPage();try{
      await page.setViewportSize({width:390,height:844});await page.goto(origin+'/analytics/orders?range=7');
      const modules=page.getByRole('navigation',{name:'OpenTin OS workspaces'});
      await modules.getByRole('link',{name:'Inventory',exact:true}).click();await expect(page.locator('.os-inventory')).toBeVisible();
      await page.goto(origin+'/analytics/orders?range=7');await page.reload();
      await expect(page.locator('[id="orders.orders"] .tile-value')).toHaveText('2');
      const anonymous=await context.browser().newContext();try{
        const response=await anonymous.request.get(origin+'/analytics/api/payload.json?range=7');expect(response.status()).toBe(401);
      }finally{await anonymous.close();}
    }finally{await page.close();}
  });

  test('read-only connection setup works while commerce actions remain disabled',async()=>{
    const page=await context.newPage();try{
      await page.goto(origin+'/#connections');
      await expect(page.getByLabel('Store address',{exact:true})).toBeEnabled();
      await expect(page.getByRole('button',{name:'Save connection',exact:true})).toBeEnabled();
      await expect(page.getByRole('button',{name:'Test connection',exact:true})).toBeDisabled();
      await expect(page.getByRole('button',{name:'Refresh products & orders',exact:true})).toBeDisabled();
      await expect(page.getByText('Reporting only',{exact:true})).toBeVisible();
    }finally{await page.close();}
  });
});
