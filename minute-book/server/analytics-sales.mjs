import {createHash,createHmac} from 'node:crypto';

export const analyticsSalesKey=secret=>createHmac('sha256',secret).update('opentin-analytics-sales-read-v1').digest('hex');

const ranges=new Set([7,28,90]);
const timezone='America/Edmonton';
const source='woocommerce';
const note='WooCommerce paid order cohorts by order-created date (America/Edmonton), including counter orders once. Product totals after discounts, excluding tax, shipping and fees. Refunds are attributed to the original order period, not the refund payment date. Flagged WooPayments test orders are excluded.';
const invalid=()=>{throw Error('Sales source failed validation.');};
const check=value=>{if(!value)invalid();};
const id=value=>Number.isSafeInteger(value)&&value>0;
const day=value=>new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'}).format(value);
const shift=(value,amount)=>new Date(Date.parse(value+'T12:00:00Z')+amount*86400000).toISOString().slice(0,10);
function cents(value) {
  check(typeof value==='string'&&/^-?\d{1,12}(?:\.\d{1,2})?$/.test(value));
  const [whole,fraction='']=value.replace('-','').split('.');
  const result=(Number(whole)*100+Number(fraction.padEnd(2,'0')))*(value.startsWith('-')?-1:1);
  check(Number.isSafeInteger(result));return result;
}
function stamp(value) {
  check(typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(value));
  const parsed=new Date(value+'Z');
  check(Number.isFinite(+parsed)&&parsed.toISOString().slice(0,19)===value);
  return parsed;
}
const clean=value=>typeof value==='string'&&value.length<=200&&!/[\x00-\x1f\x7f]/.test(value);
const missing=(summary,reason)=>({status:'unavailable',source,summary,reason,unblock:'Review the source order data in WooCommerce, then refresh Analytics. No transactions are created by reporting.'});
export const unavailableSales=(reason='Sales reporting is disabled. Enable the read-only reporting connection after configuring the store credentials.')=>({status:'unavailable',summary:'Sales reporting unavailable',reason});

export function buildSalesReport(orders,refundsByOrder,{days=28,now=new Date()}={}) {
  check(ranges.has(days)&&Number.isFinite(+now)&&Array.isArray(orders));
  const end=shift(day(now),-1),start=shift(end,1-days);
  const previousEnd=shift(start,-1),previousStart=shift(start,-days);
  const window={start,end},compareWindow={start:previousStart,end:previousEnd};
  const seen=new Set(),refundIds=new Set(),paid=[],accountForEmail=new Map();
  let identitiesComplete=true;
  for(const order of orders) {
    check(order&&id(order.id)&&!seen.has(order.id));seen.add(order.id);
    check(Array.isArray(order.meta_data));
    const modes=order.meta_data.filter(x=>x.key==='_wcpay_mode').map(x=>x.value);
    check(modes.length<=1);
    if(modes[0]==='test'||!['processing','completed','refunded'].includes(order.status))continue;
    if(order.payment_method==='woocommerce_payments')check(modes[0]==='prod');
    check(order.currency==='CAD');
    const created=day(stamp(order.date_created_gmt));
    if(created>end)continue;
    if(order.status==='refunded')stamp(order.date_paid_gmt);
    check(Array.isArray(order.line_items)&&order.line_items.length>0&&Array.isArray(order.refunds));
    const lines=new Map();
    let moneyComplete=true;
    for(const line of order.line_items) {
      check(id(line.id)&&!lines.has(line.id)&&Number.isSafeInteger(line.product_id)&&line.product_id>=0
        &&Number.isSafeInteger(line.variation_id)&&line.variation_id>=0&&clean(line.name)
        &&Number.isSafeInteger(line.quantity)&&line.quantity>0);
      const total=cents(line.total);check(total>=0);
      lines.set(line.id,{key:line.product_id?`${line.product_id}:${line.variation_id}`:`manual:${order.id}:${line.id}`,name:line.name,
        units:line.quantity,gross:total,refund:0,refundedUnits:0});
    }
    const expected=new Map();
    for(const refund of order.refunds) {
      check(id(refund.id)&&!expected.has(refund.id));
      const amount=cents(refund.total);check(amount<=0);expected.set(refund.id,-amount);
    }
    const refunds=created<previousStart?[]:refundsByOrder[order.id]||[];
    check(Array.isArray(refunds)&&(created<previousStart||refunds.length===expected.size));
    for(const refund of refunds) {
      check(id(refund.id)&&expected.has(refund.id)&&!refundIds.has(refund.id));refundIds.add(refund.id);
      const amount=cents(refund.amount);check(amount>=0&&amount===expected.get(refund.id));
      check(Array.isArray(refund.line_items));
      let allocated=0;
      for(const line of refund.line_items) {
        check(Array.isArray(line.meta_data));
        const parents=line.meta_data.filter(x=>x.key==='_refunded_item_id');
        check(parents.length===1);
        const original=lines.get(Number(parents[0].value));check(original);
        const total=cents(line.total),tax=cents(line.total_tax);
        check(total<=0&&tax<=0&&Number.isSafeInteger(line.quantity)&&line.quantity<=0);
        allocated-=total+tax;original.refund-=total;original.refundedUnits-=line.quantity;
        check(original.refund<=original.gross&&original.refundedUnits<=original.units);
      }
      for(const kind of ['shipping_lines','fee_lines']) {
        check(refund[kind]===undefined||Array.isArray(refund[kind]));
        for(const line of refund[kind]||[]) {
          const total=cents(line.total),tax=cents(line.total_tax);check(total<=0&&tax<=0);allocated-=total+tax;
        }
      }
      check(allocated<=amount);
      if(allocated!==amount)moneyComplete=false;
    }
    const email=typeof order.billing?.email==='string'?order.billing.email.trim().toLowerCase():'';
    const hash=value=>createHash('sha256').update(value).digest('hex');
    const emailKey=email&&email.length<=254&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)?hash(`email:${email}`):null;
    const accountKey=id(order.customer_id)?hash(`account:${order.customer_id}`):null;
    if(emailKey&&accountKey){
      if(accountForEmail.has(emailKey)&&accountForEmail.get(emailKey)!==accountKey)identitiesComplete=false;
      accountForEmail.set(emailKey,accountKey);
    }
    const buyer=accountKey||emailKey;
    const {country,state}=order.billing||{};
    const province=typeof country==='string'&&/^[A-Z]{2}$/.test(country)&&typeof state==='string'&&/^[A-Z0-9 -]{1,30}$/.test(state)?`${country}-${state}`:'Not recorded';
    paid.push({created,buyer,guest:!accountKey,moneyComplete,province,lines:[...lines.values()]});
  }
  for(const order of paid)if(order.guest&&accountForEmail.has(order.buyer))order.buyer=accountForEmail.get(order.buyer);
  const available=(value,period=window,previous,previousPeriod=compareWindow)=>({status:'available',source,provenance:'observed',
    as_of:day(now),period,note,value,...(previous===undefined?{}:{previous,previous_period:previousPeriod})});
  function aggregate(period) {
    const selected=paid.filter(x=>x.created>=period.start&&x.created<=period.end);
    const history=paid.filter(x=>x.created<=period.end),buyers=new Map();
    for(const order of history)if(order.buyer){const values=buyers.get(order.buyer)||[];values.push(order.created);buyers.set(order.buyer,values);}
    const currentBuyers=new Set(selected.map(x=>x.buyer).filter(Boolean));
    let gross=0,refunds=0,units=0;
    const products=new Map(),provinces=new Map(),netDays=new Map(),orderDays=new Map();
    for(let date=period.start;date<=period.end;date=shift(date,1)){netDays.set(date,0);orderDays.set(date,0);}
    for(const order of selected) {
      provinces.set(order.province,(provinces.get(order.province)||0)+1);
      orderDays.set(order.created,orderDays.get(order.created)+1);
      for(const line of order.lines) {
        gross+=line.gross;refunds+=line.refund;units+=line.units;
        const product=products.get(line.key)||{name:line.name,brand:'Not recorded',units:0,cents:0};
        product.units+=line.units-line.refundedUnits;product.cents+=line.gross-line.refund;products.set(line.key,product);
        netDays.set(order.created,netDays.get(order.created)+line.gross-line.refund);
      }
    }
    check([gross,refunds,units,...netDays.values()].every(Number.isSafeInteger));
    const count=selected.length,newBuyers=[...currentBuyers].filter(key=>buyers.get(key).every(date=>date>=period.start)).length;
    return {moneyComplete:selected.every(x=>x.moneyComplete),gross_sales:gross/100,refunds:refunds/100,net_sales:(gross-refunds)/100,
      average_order_value:count?Math.round((gross-refunds)/count)/100:null,orders:count,items_per_order:count?units/count:null,
      revenue_trend:[...netDays].map(([day,value])=>({day,value:value/100})),
      orders_trend:[...orderDays].map(([day,value])=>({day,value})),
      customers:currentBuyers.size,new_customers:newBuyers,returning_customers:currentBuyers.size-newBuyers,
      repeat_purchase_rate:buyers.size?[...buyers.values()].filter(x=>x.length>1).length/buyers.size:null,
      topProducts:[...products.values()].sort((a,b)=>b.cents-a.cents||a.name.localeCompare(b.name)).slice(0,20).map(({cents,...rest})=>({...rest,revenue:cents/100})),
      ordersByProvince:[...provinces].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0])).map(([label,value])=>({label,value}))};
  }
  const current=aggregate(window),previous=aggregate(compareWindow);
  const customerComplete=identitiesComplete&&paid.every(x=>x.buyer!==null);
  const metrics=keys=>Object.fromEntries(keys.map(key=>[key,current[key]===null
    ?missing('No denominator yet','There are no qualifying paid orders or customers for this ratio in the selected period.')
    :available(current[key],window,previous[key]===null?undefined:previous[key])]));
  const revenue=metrics(['gross_sales','refunds','net_sales','average_order_value','revenue_trend']);
  revenue.revenue_by_channel={...missing('GA4 attribution not connected','Sales orders do not identify the purchasing visit’s traffic channel. A verified GA4 purchase-revenue report is required.'),source:'ga4'};
  const customers=metrics(['customers','new_customers','returning_customers','repeat_purchase_rate']);
  let topProducts=available(current.topProducts);
  if(!previous.moneyComplete)for(const key of ['refunds','net_sales','average_order_value','revenue_trend']){
    delete revenue[key].previous;delete revenue[key].previous_period;
  }
  if(!current.moneyComplete) {
    const gap=missing('Refund allocation needs review','At least one refund is not fully itemized between products, tax, shipping and fees. Product net sales cannot be verified from an amount-only refund.');
    for(const key of ['refunds','net_sales','average_order_value','revenue_trend'])revenue[key]=gap;
    topProducts=gap;
  }
  if(!customerComplete)for(const key of Object.keys(customers))customers[key]=missing('Buyer identity incomplete','Some paid orders lack both a usable billing email and a customer account ID. Unique and lifetime customer counts are withheld.');
  return {status:'available',asOf:now.toISOString(),timezone,rangeDays:days,window,compareWindow,
    revenue,orders:metrics(['orders','items_per_order','orders_trend']),customers,topProducts,
    ordersByProvince:available(current.ordersByProvince),
    detail:`Read-only WooCommerce sales reporting, refreshed at ${now.toISOString()}. ${note}`};
}

export function createSalesReporter({woo,enabled=false,clock=()=>new Date()}) {
  let cache,pending;
  return async function report(days=28) {
    if(!ranges.has(days))throw Error('Choose a 7, 28 or 90 day reporting range.');
    if(!enabled)return unavailableSales();
    let settings;
    try{settings=await woo.getSettings();}catch{cache=undefined;return unavailableSales('Sales connection settings could not be read. Check the saved connection and retry.');}
    if(!settings.consumerKeyConfigured||!settings.consumerSecretConfigured||typeof woo.salesPage!=='function')
      return unavailableSales('Sales reporting is not connected. Save approved WooCommerce credentials in Books → Settings; reporting reads orders only.');
    const now=clock(),revision=settings.settingsRevision,key=`${revision}:${day(now)}:${days}`;
    if(cache?.key===key&&+now-cache.at<600000)return cache.value;
    if(pending?.key===key)return pending.promise;
    const load=async()=>{
      try {
        const deadline=Date.now()+25000;let requests=0;
        async function pages(orderId) {
          const items=[],seen=new Set();let total,totalPages;
          for(let page=1;page<=(totalPages||1);page++) {
            check(Date.now()<deadline&&++requests<=200);
            const result=await woo.salesPage(page,orderId,revision);
            check(result&&Array.isArray(result.items)&&result.items.length<=100
              &&Number.isSafeInteger(result.total)&&result.total>=0&&result.total<=10000
              &&Number.isSafeInteger(result.totalPages)&&result.totalPages===Math.ceil(result.total/100));
            if(page===1){total=result.total;totalPages=result.totalPages;}
            check(total===result.total&&totalPages===result.totalPages
              &&result.items.length===Math.min(100,Math.max(0,total-(page-1)*100)));
            for(const item of result.items){check(item&&id(item.id)&&!seen.has(item.id));seen.add(item.id);items.push(item);}
          }
          check(items.length===total);return items;
        }
        const orders=await pages(),refunds={};
        const earliest=shift(day(now),-days*2),latest=shift(day(now),-1);
        for(const order of orders)if(['processing','completed','refunded'].includes(order.status)&&order.refunds?.length
          &&!order.meta_data?.some(x=>x.key==='_wcpay_mode'&&x.value==='test')
          &&day(stamp(order.date_created_gmt))>=earliest&&day(stamp(order.date_created_gmt))<=latest)refunds[order.id]=await pages(order.id);
        check((await woo.getSettings()).settingsRevision===revision);
        const value=buildSalesReport(orders,refunds,{days,now:clock()});
        cache={key,at:+now,value};return value;
      }catch {
        cache=undefined;
        return unavailableSales('WooCommerce sales could not be verified. Check the saved read permission, CAD currency, payment-mode metadata, pagination and source order/refund data, then refresh. No partial or stale totals are shown.');
      }
    };
    const promise=load();pending={key,promise};
    try{return await promise;}finally{if(pending?.promise===promise)pending=undefined;}
  };
}
