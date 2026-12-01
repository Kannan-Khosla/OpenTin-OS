<?php
/** Local cancellation never releases an order once a provider attempt may exist. */
require __DIR__ . '/external-checkout.test.php';
$cfg['enabled']=true;$GLOBALS['options']['opentin_mb_external_checkout']=$cfg;
function pending_external($number){
    [$input,$reservation]=external_intent($number,'card');
    $prepared=OpenTin_MB_External_Checkout::prepare(request(['request'=>$input,'reservation'=>$reservation]));
    OpenTin_MB_External_Checkout::admit(request(['attachment'=>external_attachment($prepared['commerce'])],['saleId'=>$input['saleId']]));
    return $prepared['commerce'];
}
$commerce=pending_external(80);
$cancelled=OpenTin_MB_External_Checkout::cancel(request([],['saleId'=>$commerce['saleId']]));
check($cancelled['cancellation']['unpaidVerified']===true&&$cancelled['sale']['paymentStatus']==='cancelled','unattempted card sale closes with a bound unpaid proof');
check($cancelled['sale']['paymentUrl']===null,'cancelled order cannot expose another payment link');
check(OpenTin_MB_External_Checkout::cancel(request([],['saleId'=>$commerce['saleId']]))===$cancelled,'native cancellation replay is stable');
$params=['amount'=>3150,'currency'=>'cad','test_mode'=>true,'metadata'=>['order_id'=>$commerce['wooOrderId'],'order_key'=>'wc_order_example']];
error_is('payment_unverified',fn()=>OpenTin_MB_External_Checkout::provider_guard($params,'intentions','POST'),'late native provider attempt is blocked before HTTP');
$other=pending_external(81);$params['metadata']['order_id']=$other['wooOrderId'];
check(OpenTin_MB_External_Checkout::provider_guard($params,'intentions','POST')===$params,'native provider admission preserves the exact request');
error_is('payment_unverified',fn()=>OpenTin_MB_External_Checkout::cancel(request([],['saleId'=>$other['saleId']])),'unknown provider outcome retains reservation');
error_is('payment_unverified',fn()=>OpenTin_MB_External_Checkout::cancel(request([],['saleId'=>id(1)])),'paid sale cannot be cancelled as unpaid');
check($GLOBALS['inventory_calls']===[],'PHP cancellation never changes physical stock');
echo "Counter cancellation and provider-attempt admission assertions passed offline.\n";
