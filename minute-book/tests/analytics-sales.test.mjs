import test from 'node:test';
import assert from 'node:assert/strict';
import {buildSalesReport,createSalesReporter} from '../server/analytics-sales.mjs';
import {salesOrder,salesRefund,salesPage,salesNow} from './fixtures/analytics-sales.mjs';

const options={days:7,now:salesNow};
const build=(orders,refunds={})=>buildSalesReport(orders,refunds,options);

test('sales reporting counts Woo website and counter orders once, with exact product cents and comparisons',()=>{
  const a=salesOrder(1,{refunds:[{id:101,total:'-10.55'}]});
  const b=salesOrder(2,{meta_data:[{key:'_wcpay_mode',value:'prod'},{key:'_opentin_mb_sale_id',value:'invented-counter-sale'}]});
  const old=salesOrder(3,{customer_id:1,billing:a.billing,date_created_gmt:'2026-11-18T18:00:00'});
  const r=build([a,b,old],{1:[salesRefund(101,1)]});
  assert.equal(r.status,'available');
  assert.deepEqual(r.window,{start:'2026-11-23',end:'2026-11-29'});
  assert.equal(r.revenue.gross_sales.value,40.20);
  assert.equal(r.revenue.refunds.value,10.05);
  assert.equal(r.revenue.net_sales.value,30.15);
  assert.equal(r.revenue.net_sales.previous,20.10);
  assert.equal(r.revenue.average_order_value.value,15.08);
  assert.equal(r.orders.orders.value,2);
  assert.equal(r.orders.items_per_order.value,2);
  assert.equal(r.orders.orders_trend.value.length,7);
  assert.equal(r.revenue.revenue_trend.value.find(x=>x.day==='2026-11-26').value,30.15);
  assert.equal(r.customers.customers.value,2);
  assert.equal(r.customers.new_customers.value,1);
  assert.equal(r.customers.returning_customers.value,1);
  assert.equal(r.customers.repeat_purchase_rate.value,.5);
  assert.equal(r.topProducts.value[0].revenue,30.15);
  assert.equal(r.topProducts.value[0].units,3);
  assert.deepEqual(r.ordersByProvince.value,[{label:'CA-AB',value:2}]);
  const text=JSON.stringify(r);
  for(const secret of ['example.invalid','billing','customer_id','invented-counter-sale','_wcpay_mode'])assert.equal(text.includes(secret),false);
});

test('pending, failed, cancelled, on-hold and WooPayments test orders do not become sales',()=>{
  const rows=['pending','failed','cancelled','on-hold','checkout-draft'].map((status,i)=>salesOrder(i+1,{status}));
  rows.push(salesOrder(10,{meta_data:[{key:'_wcpay_mode',value:'test'}]}));
  const r=build(rows);
  assert.equal(r.orders.orders.value,0);
  assert.equal(r.revenue.net_sales.value,0);
  assert.equal(r.revenue.average_order_value.status,'unavailable');
  assert.equal(r.orders.items_per_order.status,'unavailable');
  assert.equal(r.customers.repeat_purchase_rate.status,'unavailable');
});

test('fully refunded paid orders remain in counts and become zero net sales',()=>{
  const order=salesOrder(1,{status:'refunded',refunds:[{id:101,total:'-21.11'}]});
  const refund=salesRefund(101,1,{amount:'21.11',line_items:[{...salesRefund(101,1).line_items[0],quantity:-2,total:'-20.10',total_tax:'-1.01'}]});
  const r=build([order],{1:[refund]});
  assert.equal(r.orders.orders.value,1);
  assert.equal(r.revenue.net_sales.value,0);
  assert.equal(r.topProducts.value[0].units,0);
});

test('dates use Edmonton and complete calendar days, with refunds attributed to original order cohorts',()=>{
  // A historical date keeps the DST boundary independent of future timezone-rule changes.
  const rows=[salesOrder(1,{date_created_gmt:'2025-11-23T06:59:59'}),
    salesOrder(2,{date_created_gmt:'2025-11-23T07:00:00'}),
    salesOrder(3,{date_created_gmt:'2025-11-30T06:59:59'}),
    salesOrder(4,{date_created_gmt:'2025-11-30T07:00:00'})];
  const r=buildSalesReport(rows,{},{days:7,now:new Date('2025-11-30T18:00:00Z')});
  assert.equal(r.orders.orders.value,2);
  assert.equal(r.orders.orders.previous,1);
  assert.equal(r.orders.orders_trend.value[0].value,1);
  assert.equal(r.orders.orders_trend.value.at(-1).value,1);
});

test('guest buyers match normalized billing email without exposing identities',()=>{
  const r=build([salesOrder(1,{customer_id:0,billing:{email:' Guest@Example.invalid ',country:'CA',state:'AB'}}),
    salesOrder(2,{customer_id:0,billing:{email:'guest@example.invalid',country:'CA',state:'AB'}})]);
  assert.equal(r.customers.customers.value,1);
  assert.equal(r.customers.repeat_purchase_rate.value,1);
});

test('a guest purchase and account purchase by the same buyer do not inflate customer counts',()=>{
  const billing={email:'buyer@example.invalid',country:'CA',state:'AB'};
  const r=build([salesOrder(1,{customer_id:0,billing}),salesOrder(2,{customer_id:7,billing}),
    salesOrder(3,{customer_id:7,billing:{...billing,email:''}})]);
  assert.equal(r.customers.customers.value,1);
});

test('a product name change does not split the same Woo product into two best sellers',()=>{
  const second=salesOrder(2);second.line_items[0].name='Renamed synthetic product';
  const r=build([salesOrder(1),second]);
  assert.equal(r.topProducts.value.length,1);assert.equal(r.topProducts.value[0].units,4);
});

test('an unitemized refund outside both reporting windows does not hide current product sales',()=>{
  const old=salesOrder(2,{date_created_gmt:'2020-01-01T18:00:00',refunds:[{id:101,total:'-10.55'}]});
  const r=build([salesOrder(1),old]);
  assert.equal(r.revenue.net_sales.value,20.1);
});

test('missing buyer identity withholds customer figures rather than inventing unique buyers',()=>{
  const r=build([salesOrder(1,{customer_id:0,billing:{country:'CA',state:'AB'}})]);
  assert.equal(r.orders.orders.value,1);
  assert.equal(r.customers.customers.status,'unavailable');
});

test('amount-only refunds withhold product money and rankings but preserve verified order counts',()=>{
  const r=build([salesOrder(1,{refunds:[{id:101,total:'-10.55'}]})],{1:[salesRefund(101,1,{line_items:[]})]});
  assert.equal(r.orders.orders.value,1);
  assert.equal(r.revenue.net_sales.status,'unavailable');
  assert.match(r.revenue.net_sales.reason,/itemized/i);
  assert.equal(r.topProducts.status,'unavailable');
});

for(const [name,change] of [
  ['mixed currency',{currency:'USD'}],['invalid date',{date_created_gmt:'2026-02-30T18:00:00'}],
  ['unknown payment environment',{meta_data:[]}],
  ['invalid product precision',{line_items:[{...salesOrder(1).line_items[0],total:'1.001'}]}],
  ['negative product sales',{line_items:[{...salesOrder(1).line_items[0],total:'-1.00'}]}],
  ['missing product quantities',{line_items:[{...salesOrder(1).line_items[0],quantity:null}]}],
])test(`invalid source fails closed: ${name}`,()=>assert.throws(()=>build([salesOrder(1,change)])));

test('duplicate order/refund IDs and refund overages fail rather than double count',()=>{
  assert.throws(()=>build([salesOrder(1),salesOrder(1)]));
  const order=salesOrder(1,{refunds:[{id:101,total:'-10.55'}]});
  assert.throws(()=>build([order],{1:[salesRefund(101,1),salesRefund(101,1)]}));
  assert.throws(()=>build([order],{1:[salesRefund(101,1,{line_items:[{...salesRefund(101,1).line_items[0],total:'-100.00'}]})]}));
});

test('reporter stays offline when disabled and sanitizes failures instead of retaining stale figures',async()=>{
  let calls=0;
  const woo={getSettings:async()=>({consumerKeyConfigured:true,consumerSecretConfigured:true,settingsRevision:'one'}),salesPage:async()=>{calls++;throw Error('private key or provider text');}};
  const off=createSalesReporter({woo,enabled:false,clock:()=>salesNow});
  assert.equal((await off(7)).status,'unavailable');assert.equal(calls,0);
  const on=createSalesReporter({woo,enabled:true,clock:()=>salesNow});
  const r=await on(7);assert.equal(r.status,'unavailable');assert.equal(calls,1);
  assert.equal(JSON.stringify(r).includes('private key'),false);
});

test('reporter reads every bounded page, pins settings, caches aggregates only and invalidates on revision',async()=>{
  let revision='one',calls=0;
  const woo={getSettings:async()=>({consumerKeyConfigured:true,consumerSecretConfigured:true,settingsRevision:revision}),
    salesPage:async(page,orderId,expected)=>{calls++;assert.equal(expected,revision);return salesPage([salesOrder(1)]);}};
  const read=createSalesReporter({woo,enabled:true,clock:()=>salesNow});
  assert.equal((await read(7)).orders.orders.value,1);
  await read(7);assert.equal(calls,1);
  revision='two';await read(7);assert.equal(calls,2);
  await assert.rejects(()=>read(13));
});

test('pagination includes the last order and refund details without accepting incomplete pages',async()=>{
  const rows=Array.from({length:101},(_,i)=>salesOrder(i+1));
  rows[0].refunds=[{id:201,total:'-10.55'}];
  let calls=0;
  const woo={getSettings:async()=>({consumerKeyConfigured:true,consumerSecretConfigured:true,settingsRevision:'one'}),
    salesPage:async(page,orderId)=>{calls++;return orderId?salesPage([salesRefund(201,1)]):{items:rows.slice((page-1)*100,page*100),total:101,totalPages:2};}};
  const report=await createSalesReporter({woo,enabled:true,clock:()=>salesNow})(7);
  assert.equal(report.orders.orders.value,101);assert.equal(report.revenue.net_sales.value,2020.05);assert.equal(calls,3);
  for(const bad of [{items:rows.slice(0,99),total:101,totalPages:2},{items:[],total:10001,totalPages:101},
    {items:rows.slice(0,100),total:101,totalPages:1}]) {
    woo.salesPage=async()=>bad;
    assert.equal((await createSalesReporter({woo,enabled:true,clock:()=>salesNow})(7)).status,'unavailable');
  }
});

test('expired data is withheld on failure, retry recovers, and changed settings cannot reuse an in-flight report',async()=>{
  let now=+salesNow,fail=false,revision='one',rotate=false;
  const woo={getSettings:async()=>({consumerKeyConfigured:true,consumerSecretConfigured:true,settingsRevision:revision}),
    salesPage:async()=>{if(rotate)revision='two';if(fail)throw Error('private remote detail');return salesPage([salesOrder(1)]);}};
  const read=createSalesReporter({woo,enabled:true,clock:()=>new Date(now)});
  assert.equal((await read(7)).status,'available');
  now+=600001;fail=true;
  assert.equal((await read(7)).status,'unavailable');
  fail=false;assert.equal((await read(7)).status,'available');
  now+=600001;rotate=true;assert.equal((await read(7)).status,'unavailable');
});

test('settings storage failures become a safe unavailable report',async()=>{
  const read=createSalesReporter({enabled:true,woo:{getSettings:async()=>{throw Error('private settings details');}}});
  const result=await read(7);assert.equal(result.status,'unavailable');assert.equal(JSON.stringify(result).includes('private settings'),false);
});
