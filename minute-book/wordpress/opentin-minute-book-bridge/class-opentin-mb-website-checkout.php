<?php
/** Synchronous stock admission; native Woo still owns checkout and payment. */
defined( 'ABSPATH' ) || exit;

final class OpenTin_MB_Website_Checkout {
    public static function boot() {
        add_action( 'woocommerce_checkout_order_created', array( __CLASS__, 'admit' ), 5 );
        add_action( 'woocommerce_store_api_checkout_order_processed', array( __CLASS__, 'admit' ), 5 );
        add_action( 'woocommerce_before_pay_action', array( __CLASS__, 'admit' ), 5 );
        foreach ( array( 'woocommerce_can_reduce_order_stock', 'woocommerce_can_restore_order_stock', 'woocommerce_can_restock_refunded_items' ) as $hook )
            add_filter( $hook, array( __CLASS__, 'allow_native_stock' ), PHP_INT_MAX, 2 );
        add_filter( 'woocommerce_hold_stock_for_checkout', array( __CLASS__, 'allow_native_holds' ), PHP_INT_MAX );
    }
    private static function enabled() { return true === get_option( 'opentin_os_website_enabled', false ); }
    public static function allow_native_stock( $allowed, $order ) { return self::enabled() ? false : $allowed; }
    public static function allow_native_holds( $allowed ) { return self::enabled() ? false : $allowed; }
    private static function unavailable() { throw new RuntimeException( 'Inventory availability could not be confirmed. Payment has not been admitted; please retry this order.' ); }

    public static function admit( $order ) {
        if ( ! self::enabled() || OpenTin_MB_External_Checkout::is_external( $order ) ) return;
        if ( ! ( $order instanceof WC_Order ) || $order->get_id() < 1 || ! in_array( $order->get_status(), array( 'pending', 'checkout-draft' ), true ) ) self::unavailable();
        if ( ! defined( 'OPENTIN_OS_URL' ) || ! defined( 'OPENTIN_OS_WEBSITE_KEY' ) || ! is_string( OPENTIN_OS_WEBSITE_KEY ) || strlen( OPENTIN_OS_WEBSITE_KEY ) < 32 || strlen( OPENTIN_OS_WEBSITE_KEY ) > 1024 ) self::unavailable();
        $url = parse_url( OPENTIN_OS_URL );
        if ( ! is_array( $url ) || 'https' !== ( $url['scheme'] ?? '' ) || empty( $url['host'] ) || array_intersect( array_keys( $url ), array( 'user', 'pass', 'query', 'fragment' ) ) || ! in_array( $url['path'] ?? '', array( '', '/' ), true ) ) self::unavailable();
        $config = OpenTin_MB_External_Checkout::server_config();
        $lines = array();
        foreach ( $order->get_items() as $item ) {
            $product = $item->get_product(); $quantity = $item->get_quantity();
            if ( ! $product || ! in_array( $product->get_type(), array( 'simple', 'variation' ), true ) || $product->is_virtual() || $product->is_downloadable()
                || ! $product->managing_stock() || $product->get_stock_managed_by_id() !== $product->get_id()
                || ! is_numeric( $quantity ) || (float) $quantity !== (float) (int) $quantity || $quantity < 1 || $quantity > 1000 || $item->get_id() < 1 ) self::unavailable();
            $lines[] = array( 'wooOrderItemId' => (string) $item->get_id(), 'wooProductId' => (string) $item->get_product_id(),
                'wooVariationId' => $item->get_variation_id() ? (string) $item->get_variation_id() : null,
                'wooStockOwnerId' => (string) $product->get_stock_managed_by_id(), 'quantity' => (int) $quantity );
        }
        if ( ! $lines || count( $lines ) > 100 ) self::unavailable();
        usort( $lines, static function ( $a, $b ) { return (int) $a['wooOrderItemId'] <=> (int) $b['wooOrderItemId']; } );
        $body = wp_json_encode( array( 'expectedAuthority' => $config['authority'], 'commerceInstanceId' => $config['commerceInstanceId'],
            'environment' => $config['environment'], 'wooOrderId' => (string) $order->get_id(), 'lines' => $lines ) );
        if ( ! is_string( $body ) || strlen( $body ) > 65536 ) self::unavailable();
        $timestamp = time(); $nonce = wp_generate_uuid4(); $path = '/api/commerce/website/reserve';
        $message = "opentin-website:v1\n{$timestamp}\n{$nonce}\nPOST\n{$path}\n" . hash( 'sha256', $body );
        $response = wp_remote_post( rtrim( OPENTIN_OS_URL, '/' ) . $path, array( 'timeout' => 10, 'redirection' => 0,
            'limit_response_size' => 65537, 'sslverify' => true, 'headers' => array( 'Content-Type' => 'application/json',
                'X-OpenTin-Website-Signature' => $timestamp . ':' . $nonce . ':' . hash_hmac( 'sha256', $message, OPENTIN_OS_WEBSITE_KEY ) ), 'body' => $body ) );
        if ( is_wp_error( $response ) || 200 !== wp_remote_retrieve_response_code( $response ) ) self::unavailable();
        $raw = wp_remote_retrieve_body( $response );
        if ( ! is_string( $raw ) || strlen( $raw ) > 65536 ) self::unavailable();
        $proof = json_decode( $raw, true );
        if ( ! is_array( $proof ) || 'reserved' !== ( $proof['state'] ?? null ) || 'website:' . $order->get_id() . ':reserve' !== ( $proof['proofId'] ?? null )
            || (string) $order->get_id() !== ( $proof['wooOrderId'] ?? null ) || $config['commerceInstanceId'] !== ( $proof['commerceInstanceId'] ?? null )
            || $config['environment'] !== ( $proof['environment'] ?? null ) || OpenTin_MB_External_Checkout::canonical( $config['authority'] ) !== OpenTin_MB_External_Checkout::canonical( $proof['authority'] ?? null ) ) self::unavailable();
        $order->update_meta_data( '_opentin_os_website_reservation', $proof );
        $order->save();
    }
}
