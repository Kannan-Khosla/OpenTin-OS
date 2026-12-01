<?php
/** Read-only, explicitly pinned WooPayments capture adapter. No capture/create/cancel calls. */
defined( 'ABSPATH' ) || exit;

final class OpenTin_MB_WCPay_Capture {
    private static function fail() { throw new OpenTin_MB_Error( 'payment_unverified', 'Native WooPayments capture could not be verified. Retain this sale for reconciliation.', 409 ); }

    public static function context( $config ) {
        if ( ! defined( 'WCPAY_VERSION_NUMBER' ) || '11.3.0' !== WCPAY_VERSION_NUMBER || ! defined( 'WC_VERSION' ) || '11.3.1' !== WC_VERSION
            || ! class_exists( '\WCPay\Core\Server\Request\Get_Intention' ) || ! class_exists( 'WC_Payments_API_Payment_Intention' )
            || ! is_callable( array( 'WC_Payments', 'mode' ) ) || ! is_callable( array( 'WC_Payments', 'get_account_service' ) ) ) self::fail();
        if ( ! in_array( $config['paymentMode'], array( 'test', 'prod' ), true ) || ( 'test' === $config['paymentMode'] ) !== WC_Payments::mode()->is_test()
            || $config['accountId'] !== WC_Payments::get_account_service()->get_stripe_account_id() ) self::fail();
        return array( 'siteId' => $config['commerceInstanceId'], 'accountId' => $config['accountId'], 'mode' => $config['paymentMode'], 'authenticated' => true );
    }

    private static function empty_refunds( $refunds ) {
        return is_array( $refunds ) && isset( $refunds['total_count'], $refunds['has_more'], $refunds['data'] )
            && 0 === $refunds['total_count'] && false === $refunds['has_more'] && array() === $refunds['data'];
    }

    public static function read( $order, $seal, $config, $intent_id ) {
        $context = self::context( $config );
        if ( ! is_string( $intent_id ) || ! preg_match( '/^pi_[A-Za-z0-9_]{1,100}$/D', $intent_id )
            || $intent_id !== $order->get_meta( '_intent_id', true ) || $intent_id !== $order->get_transaction_id()
            || 'woocommerce_payments' !== $order->get_payment_method() || ! $order->get_date_paid() || ! $order->is_paid()
            || 'CAD' !== $order->get_currency() || ( 'prod' === $config['paymentMode'] ? 'live' : 'test' ) !== $order->get_meta( '_wcpay_mode', true )
            || ! in_array( $order->get_status(), array( 'processing', 'completed' ), true )
            || (float) $order->get_total_refunded() !== 0.0 || array() !== $order->get_refunds() ) self::fail();
        $endpoint = 'intentions/' . $intent_id;
        $raw = null; $params_seen = 0; $response_seen = 0;
        // These observers see the final filtered request and the raw HTTP response before
        // 11.3.0's model drops all but the last charge. They never retain raw provider data.
        $observe_params = static function ( $params, $api, $method ) use ( $endpoint, $config, &$params_seen ) {
            if ( $api !== $endpoint || 'GET' !== $method ) return $params;
            if ( ! is_array( $params ) || ( 'test' === $config['paymentMode'] ) !== ( $params['test_mode'] ?? null ) ) self::fail();
            ++$params_seen;
            return $params;
        };
        $observe_response = static function ( $response, $method, $url, $api ) use ( $endpoint, &$raw, &$response_seen ) {
            if ( $api !== $endpoint || 'GET' !== $method ) return $response;
            if ( is_wp_error( $response ) || 200 !== wp_remote_retrieve_response_code( $response )
                || ! is_string( $url ) || 0 !== strpos( $url, 'https://public-api.wordpress.com/wpcom/v2/sites/' ) || false === strpos( $url, '/wcpay/' . $endpoint ) ) self::fail();
            $body = wp_remote_retrieve_body( $response );
            if ( ! is_string( $body ) || strlen( $body ) > 1048576 ) self::fail();
            $raw = json_decode( $body, true ); ++$response_seen;
            return $response;
        };
        add_filter( 'wcpay_api_request_params', $observe_params, PHP_INT_MAX, 3 );
        add_filter( 'wcpay_api_request_response', $observe_response, PHP_INT_MAX, 4 );
        try {
            $request = \WCPay\Core\Server\Request\Get_Intention::create( $intent_id );
            if ( $endpoint !== $request->get_api() || 'GET' !== $request->get_method() ) self::fail();
            $request->set_hook_args( $order );
            $intent = $request->send();
        } finally {
            remove_filter( 'wcpay_api_request_params', $observe_params, PHP_INT_MAX );
            remove_filter( 'wcpay_api_request_response', $observe_response, PHP_INT_MAX );
        }
        if ( 1 !== $params_seen || 1 !== $response_seen || ! is_array( $raw ) || ! ( $intent instanceof WC_Payments_API_Payment_Intention ) ) self::fail();
        self::context( $config ); // Detect a concurrent mode/account switch during the read.
        $amount = $seal['totals']['totalCents'];
        if ( ! is_int( $amount ) || $amount < 1 || $amount > 100000000
            || ( $raw['id'] ?? null ) !== $intent_id || ( $raw['amount'] ?? null ) !== $amount
            || 'cad' !== ( $raw['currency'] ?? null ) || 'succeeded' !== ( $raw['status'] ?? null )
            || $intent->get_id() !== $intent_id || $intent->get_amount() !== $amount || 'CAD' !== $intent->get_currency() || 'succeeded' !== $intent->get_status()
            || ( $raw['metadata']['order_id'] ?? null ) !== (string) $order->get_id()
            || ( $raw['metadata']['order_key'] ?? null ) !== $order->get_order_key() ) self::fail();
        $charges = $raw['charges'] ?? null;
        if ( ! is_array( $charges ) || 1 !== ( $charges['total_count'] ?? null ) || false !== ( $charges['has_more'] ?? null )
            || ! is_array( $charges['data'] ?? null ) || array_keys( $charges['data'] ) !== array( 0 ) ) self::fail();
        $charge = $charges['data'][0]; $typed = $intent->get_charge();
        if ( ! is_array( $charge ) || ! ( $typed instanceof WC_Payments_API_Charge )
            || ! is_string( $charge['id'] ?? null ) || ! preg_match( '/^ch_[A-Za-z0-9_]{1,100}$/D', $charge['id'] )
            || $typed->get_id() !== $charge['id'] || ( $charge['payment_intent'] ?? null ) !== $intent_id
            || $typed->get_payment_intent() !== $intent_id || 'cad' !== ( $charge['currency'] ?? null ) || 'cad' !== $typed->get_currency()
            || ( $charge['amount'] ?? null ) !== $amount || ( $charge['amount_captured'] ?? null ) !== $amount || $typed->get_amount_captured() !== $amount
            || true !== ( $charge['captured'] ?? null ) || true !== $typed->is_captured()
            || true !== ( $charge['paid'] ?? null ) || true !== $typed->get_paid()
            || 'succeeded' !== ( $charge['status'] ?? null ) || 'succeeded' !== $typed->get_status()
            || 0 !== ( $charge['amount_refunded'] ?? null ) || 0 !== $typed->get_amount_refunded()
            || false !== ( $charge['refunded'] ?? null ) || false !== $typed->get_refunded()
            || ! self::empty_refunds( $charge['refunds'] ?? null ) || ! self::empty_refunds( $typed->get_refunds() ) ) self::fail();
        return array(
            'kind' => 'woopayments_captured', 'adapterVersion' => 'woopayments-11.3.0',
            'receiptId' => 'wcpay:' . $seal['saleId'] . ':' . hash( 'sha256', $charge['id'] ), 'wooOrderId' => (string) $order->get_id(),
            'currency' => 'CAD', 'amountCents' => $amount, 'paidAt' => $order->get_date_paid()->date( DATE_ATOM ),
            'paymentStatus' => 'paid', 'paymentVerified' => true, 'refundedCents' => 0, 'refunds' => array(),
            'intentId' => $intent_id, 'transactionId' => $intent_id, 'chargeIntentId' => $intent_id, 'intentStatus' => 'succeeded',
            'requestedAmountCents' => $amount, 'capturedAmountCents' => $amount, 'chargeId' => $charge['id'],
            'chargeCurrency' => 'CAD', 'chargeCaptured' => true, 'chargePaid' => true, 'chargeStatus' => 'succeeded',
            'initialRefundAmountCents' => 0, 'initialRefunded' => false, 'initialRefunds' => array(), 'modeContext' => $context,
            'frozenMode' => $config['paymentMode'], 'observedMode' => $context['mode'], 'frozenEnvironment' => $seal['environment'], 'currentEnvironment' => $config['environment'],
        );
    }
}
