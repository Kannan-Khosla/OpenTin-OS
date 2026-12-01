<?php
/** Native-shaped website checkout admission; remote stock server is an offline double. */
require __DIR__ . '/external-checkout.test.php';
require_once __DIR__ . '/../wordpress/opentin-minute-book-bridge/class-opentin-mb-website-checkout.php';
define('OPENTIN_OS_URL','https://os.example.invalid');
define('OPENTIN_OS_WEBSITE_KEY','invented-local-website-secret-with-no-merchant-access');
function wp_generate_uuid4(){return id(333);}
function wp_remote_post($url,$args){
    $GLOBALS['website_calls'][]=[$url,$args];
    if(!empty($GLOBALS['website_fail']))return ['response'=>['code'=>503],'body'=>'{}'];
    $body=json_decode($args['body'],true);
    return ['response'=>['code'=>200],'body'=>json_encode(['state'=>'reserved','proofId'=>'website:'.$body['wooOrderId'].':reserve',
        'wooOrderId'=>$body['wooOrderId'],'localOrderId'=>'42','authority'=>$body['expectedAuthority'],
        'commerceInstanceId'=>$body['commerceInstanceId'],'environment'=>$body['environment']])];
}
$GLOBALS['website_calls']=[];
$cfg['enabled']=true;$GLOBALS['options']['opentin_mb_external_checkout']=$cfg;
$order=wc_get_order(101);$order->id=1700;$order->meta=[];$order->created_via='checkout';$order->status='pending';$order->paid=null;$order->transaction='';$order->save();
OpenTin_MB_Website_Checkout::admit($order);
check(!$GLOBALS['website_calls'],'website integration is disabled by default');
$GLOBALS['options']['opentin_os_website_enabled']=true;
OpenTin_MB_Website_Checkout::admit($order);
check(count($GLOBALS['website_calls'])===1,'website reserves stock before payment');
[$url,$args]=$GLOBALS['website_calls'][0];
check($url==='https://os.example.invalid/api/commerce/website/reserve'&&$args['redirection']===0,'stock admission uses the exact HTTPS endpoint without redirects');
$body=json_decode($args['body'],true);
check($body['wooOrderId']==='1700'&&$body['lines'][0]['wooProductId']==='1','native Woo IDs and quantities reach inventory');
[$timestamp,$nonce,$mac]=explode(':',$args['headers']['X-OpenTin-Website-Signature']);
$message="opentin-website:v1\n$timestamp\n$nonce\nPOST\n/api/commerce/website/reserve\n".hash('sha256',$args['body']);
check(hash_equals(hash_hmac('sha256',$message,OPENTIN_OS_WEBSITE_KEY),$mac),'website signs exact request bytes and endpoint');
check(!OpenTin_MB_Website_Checkout::allow_native_stock(true,$order),'Woo must not deduct or restore canonical Inventory stock');
$GLOBALS['website_fail']=true;
try {OpenTin_MB_Website_Checkout::admit($order);check(false,'unavailable stock service must block checkout');}
catch(RuntimeException $e){check($order->get_date_paid()===null,'failed stock admission never records payment');}
$GLOBALS['options']['opentin_os_website_enabled']=false;
check(OpenTin_MB_Website_Checkout::allow_native_stock(true,$order),'disabled bridge preserves normal Woo behavior');
echo "Website checkout admission assertions passed. No network or payment executed.\n";
