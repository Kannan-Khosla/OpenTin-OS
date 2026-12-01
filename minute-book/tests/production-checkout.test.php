<?php
/** Production-mode semantics on offline native-shaped doubles. No merchant credentials or HTTP. */
require __DIR__ . '/external-checkout.test.php';

$cfg['enabled'] = true;
$cfg['environment'] = 'production';
$cfg['paymentMode'] = 'prod';
$GLOBALS['environment'] = 'production';
$GLOBALS['test_mode'] = false;
$GLOBALS['options']['opentin_mb_external_checkout'] = $cfg;
$res['environment'] = 'production';

$context = OpenTin_MB_WCPay_Capture::context($cfg);
check($context['mode'] === 'prod', 'production context uses the actual live native mode');
$status = OpenTin_MB_External_Checkout::status();
check($status['wooPayments']['enabled'] && $status['wooPayments']['testMode'] === false, 'production status reports live mode accurately');
[$input, $reservation] = external_intent(70, 'card');
$prepared = OpenTin_MB_External_Checkout::prepare(request(['request'=>$input, 'reservation'=>$reservation]));
$commerce = $prepared['commerce'];
check($commerce['paymentMode'] === 'prod' && $commerce['environment'] === 'production', 'live native order freezes the production seal');
OpenTin_MB_External_Checkout::admit(request(['attachment'=>external_attachment($commerce)], ['saleId'=>$input['saleId']]));
$order = wc_get_order($commerce['wooOrderId']);
$order->update_meta_data('_intent_id', 'pi_production_fixture');
$order->update_meta_data('_wcpay_mode', 'live');
$order->payment_complete('pi_production_fixture');
$GLOBALS['provider']['id'] = 'pi_production_fixture';
$GLOBALS['provider']['metadata']['order_id'] = $commerce['wooOrderId'];
$GLOBALS['provider']['charges']['data'][0]['payment_intent'] = 'pi_production_fixture';
$receipt = OpenTin_MB_External_Checkout::payment_evidence(request(null, ['saleId'=>$input['saleId']]));
check($receipt['frozenMode'] === 'prod' && $receipt['observedMode'] === 'prod' && $receipt['modeContext']['mode'] === 'prod', 'live capture receipt preserves independent production context');

$GLOBALS['test_mode'] = true;
error_is('payment_unverified', fn()=>OpenTin_MB_External_Checkout::payment_evidence(request(null, ['saleId'=>$input['saleId']])), 'native mode change blocks live receipt replay');
$GLOBALS['test_mode'] = false;
$alter = function($params) { $params['test_mode'] = true; return $params; };
add_filter('wcpay_api_request_params', $alter, 20, 3);
error_is('payment_unverified', fn()=>OpenTin_MB_External_Checkout::payment_evidence(request(null, ['saleId'=>$input['saleId']])), 'filtered test-mode request cannot verify live capture');
remove_filter('wcpay_api_request_params', $alter, 20);
$GLOBALS['environment'] = 'staging';
check(!OpenTin_MB_External_Checkout::status()['inventory']['ready'], 'production configuration is rejected on a staging installation');
$GLOBALS['environment'] = 'production';
$GLOBALS['options']['opentin_mb_external_checkout']['enabled'] = false;
check(!OpenTin_MB_External_Checkout::status()['inventory']['ready'], 'production stays explicitly disabled by default');
echo "Production checkout: offline live-mode acceptance assertions passed. No payment executed.\n";
