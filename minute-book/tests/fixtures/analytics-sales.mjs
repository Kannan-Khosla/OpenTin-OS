// Invented WooCommerce REST responses. Never customer/store exports.
export const salesNow = new Date('2026-11-30T18:00:00Z');
export function salesOrder(id, overrides = {}) {
  return {id, status:'completed', currency:'CAD', date_created_gmt:'2026-11-26T18:00:00',
    date_paid_gmt:'2026-11-26T18:05:00', payment_method:'woocommerce_payments',
    customer_id:id, billing:{email:`fixture-${id}@example.invalid`,country:'CA',state:'AB'},
    meta_data:[{key:'_wcpay_mode',value:'prod'}],
    line_items:[{id:id*10,product_id:1,variation_id:0,name:'Synthetic product',quantity:2,total:'20.10',total_tax:'1.01'}],
    refunds:[], ...overrides};
}
export function salesRefund(id, orderId, overrides = {}) {
  return {id,amount:'10.55',date_created_gmt:'2026-11-28T18:00:00',
    line_items:[{id:id*10,product_id:1,variation_id:0,name:'Synthetic product',quantity:-1,total:'-10.05',total_tax:'-0.50',
      meta_data:[{key:'_refunded_item_id',value:orderId*10}]}],shipping_lines:[],fee_lines:[], ...overrides};
}
export function salesPage(items) { return {items,total:items.length,totalPages:items.length?1:0}; }
