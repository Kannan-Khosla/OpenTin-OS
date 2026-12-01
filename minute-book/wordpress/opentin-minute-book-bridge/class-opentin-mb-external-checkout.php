<?php
/** Native counter commerce; FastAPI exclusively owns reservations and physical stock. */
defined( 'ABSPATH' ) || exit;
require_once __DIR__ . '/class-opentin-mb-wcpay-capture.php';

final class OpenTin_MB_External_Checkout {
    const TABLE = 'opentin_mb_external_sales';
    private static $creating = '';

    private static function fail( $code, $message, $status = 409 ) { throw new OpenTin_MB_Error( $code, $message, $status ); }
    private static function table() { global $wpdb; return $wpdb->prefix . self::TABLE; }
    public static function install() {
        global $wpdb;
        $table = self::table(); $charset = $wpdb->get_charset_collate();
        dbDelta( "CREATE TABLE {$table} (
            sale_id varchar(36) NOT NULL,
            request_hash varchar(64) NOT NULL,
            owner_id bigint(20) unsigned NOT NULL,
            order_id bigint(20) unsigned NOT NULL DEFAULT 0,
            payload longtext NOT NULL,
            created_at datetime NOT NULL,
            PRIMARY KEY (sale_id),
            UNIQUE KEY order_id_nonzero (order_id,sale_id)
        ) {$charset};" );
    }
    public static function boot() {
        add_action( 'rest_api_init', array( __CLASS__, 'routes' ) );
        add_action( 'woocommerce_before_order_object_save', array( __CLASS__, 'guard_order' ), 90 );
        add_action( 'woocommerce_before_order_item_object_save', array( __CLASS__, 'guard_item' ), 90 );
        add_action( 'woocommerce_before_delete_order_item', array( __CLASS__, 'guard_delete' ), 90 );
        add_filter( 'wcpay_api_request_params', array( __CLASS__, 'provider_guard' ), PHP_INT_MAX, 3 );
        foreach ( array( 'woocommerce_can_reduce_order_stock', 'woocommerce_can_restore_order_stock', 'woocommerce_can_restock_refunded_items' ) as $hook ) add_filter( $hook, array( __CLASS__, 'allow_native_stock' ), PHP_INT_MAX, 2 );
    }
    public static function routes() {
        foreach ( array( '/status' => array( 'GET', 'status' ), '/catalogue' => array( 'GET', 'catalogue' ), '/quote' => array( 'POST', 'quote' ), '/prepare' => array( 'POST', 'prepare' ), '/sales/(?P<saleId>[a-f0-9-]{36})' => array( 'GET', 'get_sale' ), '/sales/(?P<saleId>[a-f0-9-]{36})/admit' => array( 'POST', 'admit' ), '/sales/(?P<saleId>[a-f0-9-]{36})/payment-evidence' => array( 'GET', 'payment_evidence' ), '/sales/(?P<saleId>[a-f0-9-]{36})/complete' => array( 'POST', 'complete' ), '/sales/(?P<saleId>[a-f0-9-]{36})/cancel' => array( 'POST', 'cancel' ) ) as $path => $route ) {
            register_rest_route( 'wc/v3', '/minute-book/commerce-v2' . $path, array( 'methods' => $route[0], 'permission_callback' => array( 'OpenTin_Minute_Book_Bridge', 'permission' ), 'callback' => static function ( $request ) use ( $route ) {
                try { $response = new WP_REST_Response( call_user_func( array( __CLASS__, $route[1] ), $request ) ); $response->header( 'Cache-Control', 'private, no-store' ); return $response; }
                catch ( OpenTin_MB_Error $e ) { return new WP_Error( 'opentin_mb_' . $e->slug, $e->getMessage(), array( 'status' => $e->http_status ) ); }
                catch ( Throwable $e ) { return new WP_Error( 'opentin_mb_needs_attention', 'This sale requires reconciliation; retain its existing reservation and sale ID.', array( 'status' => 503 ) ); }
            } ) );
        }
    }
    private static function fields( $value, $allowed, $required = array() ) {
        if ( ! is_array( $value ) || array_diff( array_keys( $value ), $allowed ) || array_diff( $required, array_keys( $value ) ) ) self::fail( 'invalid_request', 'Use the exact supported commerce fields.', 400 );
    }
    private static function uuid( $value ) { if ( ! is_string( $value ) || ! preg_match( '/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/D', $value ) ) self::fail( 'invalid_request', 'Use a canonical sale or instance UUID.', 400 ); return $value; }
    private static function id( $value ) { if ( ! is_string( $value ) || ! preg_match( '/^[1-9][0-9]{0,9}$/D', $value ) || strlen( $value ) > 10 || (int) $value > 2147483647 ) self::fail( 'invalid_request', 'Use a real positive ID.', 400 ); return $value; }
    private static function integer( $value, $max = 100000000, $min = 0 ) { if ( ! is_int( $value ) || $value < $min || $value > $max ) self::fail( 'invalid_request', 'Use a bounded whole amount or quantity.', 400 ); return $value; }
    private static function cents( $native ) {
        $decimal = wc_format_decimal( $native, 2 );
        if ( ! is_string( $decimal ) || ! preg_match( '/^(0|[1-9][0-9]{0,6})\.[0-9]{2}$/D', $decimal ) ) self::fail( 'native_mismatch', 'A native CAD amount is unsupported.' );
        return self::integer( (int) str_replace( '.', '', $decimal ) );
    }
    private static function decimal( $native ) {
        $value = wc_format_decimal( $native, 6 );
        if ( ! is_string( $value ) || ! preg_match( '/^(0|[1-9][0-9]{0,6})\.[0-9]{6}$/D', $value ) || (float) $value > 1000000 ) self::fail( 'native_mismatch', 'A native tax amount is unsupported.' );
        return $value;
    }
    private static function ordered( $value ) {
        if ( ! is_array( $value ) ) return $value;
        if ( $value && array_keys( $value ) !== range( 0, count( $value ) - 1 ) ) ksort( $value, SORT_STRING );
        foreach ( $value as &$child ) $child = self::ordered( $child ); unset( $child ); return $value;
    }
    public static function canonical( $value ) {
        return json_encode( self::ordered( $value ), JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_LINE_TERMINATORS | JSON_THROW_ON_ERROR );
    }
    public static function commerce_hash( $seal ) { return hash( 'sha256', "opentin.checkout-commerce:v2\n" . self::canonical( $seal ) ); }
    private static function config( $required = true ) {
        $c = get_option( 'opentin_mb_external_checkout', array( 'enabled' => false ) );
        try {
            self::fields( $c, array( 'enabled', 'authority', 'commerceInstanceId', 'environment', 'paymentMode', 'accountId' ), array( 'enabled', 'authority', 'commerceInstanceId', 'environment', 'paymentMode', 'accountId' ) );
            self::fields( $c['authority'], array( 'system', 'instanceId', 'generation' ), array( 'system', 'instanceId', 'generation' ) );
            self::uuid( $c['authority']['instanceId'] ); self::uuid( $c['commerceInstanceId'] ); self::integer( $c['authority']['generation'], 2147483647, 1 );
            $mode_matches = ( 'prod' === $c['paymentMode'] && 'production' === $c['environment'] && 'production' === wp_get_environment_type() )
                || ( 'test' === $c['paymentMode'] && in_array( $c['environment'], array( 'local_test', 'local', 'development', 'staging' ), true ) && in_array( wp_get_environment_type(), array( 'local', 'development', 'staging' ), true ) );
            if ( true !== $c['enabled'] || 'opentin-fastapi' !== $c['authority']['system'] || ! $mode_matches
                || ! is_string( $c['accountId'] ) || ! preg_match( '/^acct_[A-Za-z0-9_]{1,100}$/D', $c['accountId'] )
                || 'CAD' !== get_woocommerce_currency() || 'CA' !== WC()->countries->get_base_country() || 2 !== wc_get_price_decimals() ) throw new RuntimeException();
            return $c;
        } catch ( Throwable $e ) { if ( $required ) self::fail( 'not_ready', 'External counter commerce is disabled or its server configuration is unsupported.', 503 ); return null; }
    }
    public static function status() {
        $c = self::config( false ); $payments = false;
        if ( $c ) try { OpenTin_MB_WCPay_Capture::context( $c ); $payments = true; } catch ( Throwable $e ) {}
        return array( 'version' => '0.2.0', 'checkoutContractVersion' => 2, 'stockMode' => 'external_fastapi', 'currency' => get_woocommerce_currency(), 'storeCountry' => WC()->countries->get_base_country(), 'taxBasis' => 'store_base_address',
            'authority' => $c['authority'] ?? null, 'commerceInstanceId' => $c['commerceInstanceId'] ?? null, 'environment' => $c['environment'] ?? null, 'paymentAccountId' => $c['accountId'] ?? null,
            'wooPayments' => array( 'enabled' => $payments, 'testMode' => $c ? 'test' === $c['paymentMode'] : true ), 'inventory' => array( 'authority' => 'opentin-fastapi', 'ready' => (bool) $c, 'selectionMode' => 'location', 'mappingRequired' => true ),
            'capabilities' => array( 'catalogue' => (bool) $c, 'quote' => (bool) $c, 'createSales' => (bool) $c, 'completeSales' => (bool) $c, 'cancelSales' => (bool) $c, 'receivingReferences' => false, 'financialEvents' => false ) );
    }
    public static function server_config() { return self::config(); }
    public static function provider_guard( $params, $api, $method ) {
        if ( 'POST' !== $method || 'intentions' !== $api ) return $params;
        $order = wc_get_order( absint( $params['metadata']['order_id'] ?? 0 ) );
        if ( ! self::is_external( $order ) ) return $params;
        return self::lock( $order->get_meta( OpenTin_Minute_Book_Bridge::SALE_META, true ), static function () use ( $order, $params ) {
            $row = self::row( $order->get_meta( OpenTin_Minute_Book_Bridge::SALE_META, true ) );
            if ( ! $row ) self::fail( 'payment_unverified', 'The native payment requires its exact sale journal.' );
            $native = self::resolve( $row ); $config = self::active( $row ); self::assert_native( $row, $native ); OpenTin_MB_WCPay_Capture::context( $config );
            if ( ! empty( $row['data']['cancellation'] ) || empty( $row['data']['attachment'] ) || 'card' !== $row['data']['request']['method']
                || ! in_array( $native->get_status(), array( 'pending', 'failed' ), true ) || $native->get_date_paid()
                || ( $params['amount'] ?? null ) !== $row['data']['commerce']['totals']['totalCents'] || 'cad' !== ( $params['currency'] ?? null )
                || ( $params['metadata']['order_key'] ?? null ) !== $native->get_order_key() || ( 'test' === $config['paymentMode'] ) !== ( $params['test_mode'] ?? null ) )
                self::fail( 'payment_unverified', 'The native payment is closed or differs from its sealed sale.' );
            // Persist before provider HTTP: a timeout must retain stock, never imply non-payment.
            $row['data']['providerAttempted'] = true; self::save( $row ); return $params;
        } );
    }
    public static function cancel( $request ) {
        $sale = self::uuid( $request->get_param( 'saleId' ) ); self::fields( $request->get_json_params(), array(), array() );
        return self::lock( $sale, static function () use ( $sale ) {
            $row = self::owned( $sale ); $order = self::resolve( $row ); self::active( $row ); self::assert_native( $row, $order );
            if ( 1 !== ( $row['data']['providerGuardVersion'] ?? null ) || empty( $row['data']['attachment'] ) || 'card' !== $row['data']['request']['method']
                || ! empty( $row['data']['providerAttempted'] ) || ! empty( $row['data']['intentId'] ) || ! empty( $row['data']['receipt'] )
                || $order->get_date_paid() || $order->is_paid() || $order->get_transaction_id() || $order->get_meta( '_intent_id', true )
                || (float) $order->get_total_refunded() !== 0.0 || $order->get_refunds() ) self::fail( 'payment_unverified', 'A payment may exist. Retain this sale for reconciliation; no stock was released.' );
            if ( empty( $row['data']['cancellation'] ) ) {
                $row['data']['cancellation'] = self::ordered( array( 'contract' => 'opentin.checkout-cancellation', 'version' => 1, 'saleId' => $sale,
                    'wooOrderId' => (string) $order->get_id(), 'commerceManifestHash' => self::commerce_hash( $row['data']['commerce'] ),
                    'state' => 'cancelled', 'unpaidVerified' => true, 'providerAttempted' => false, 'intentId' => null, 'transactionId' => null ) );
                self::save( $row );
            }
            $order->set_status( 'cancelled' ); $order->save();
            return array( 'cancellation' => $row['data']['cancellation'], 'sale' => self::view( $row, $order ) );
        } );
    }
    private static function product( $id ) {
        $p = wc_get_product( (int) self::id( $id ) );
        if ( ! $p || ! in_array( $p->get_type(), array( 'simple', 'variation' ), true ) || $p->is_virtual() || $p->is_downloadable()
            || 'publish' !== $p->get_status() || ! $p->is_purchasable() || ! $p->managing_stock() || $p->get_stock_managed_by_id() !== $p->get_id()
            || $p->get_meta( '_opentin_bundle_id', true ) || has_term( 'wholesale', 'product_cat', $p->is_type( 'variation' ) ? $p->get_parent_id() : $p->get_id() )
            || self::cents( $p->get_price() ) < 1 ) self::fail( 'unsupported_product', 'Select a purchasable self-managed physical retail product with a positive native price.' );
        return $p;
    }
    public static function catalogue( $request ) {
        self::config(); $page = $request->get_param( 'page' ) ?? 1;
        if ( ! preg_match( '/^[1-9][0-9]{0,4}$/D', (string) $page ) ) self::fail( 'invalid_request', 'Use a positive page.', 400 );
        $query = wc_get_products( array( 'status' => 'publish', 'type' => array( 'simple', 'variation' ), 'limit' => 100, 'page' => (int) $page, 'paginate' => true, 'orderby' => 'ID', 'order' => 'ASC' ) );
        $products = array(); foreach ( $query->products as $candidate ) {
            $p = $candidate; $reason = ''; $price = 0;
            try { self::product( (string) $p->get_id() ); $price = self::cents( $p->get_price() ); }
            catch ( OpenTin_MB_Error $e ) { $reason = $e->getMessage(); }
            $products[] = array( 'id' => (string) $p->get_id(), 'name' => wp_specialchars_decode( $p->get_name(), ENT_QUOTES ), 'sku' => (string) $p->get_sku(), 'priceCents' => $price, 'stock' => 0, 'category' => 'Products', 'stockOwnerId' => $reason ? '0' : (string) $p->get_stock_managed_by_id(), 'bucketInitialized' => false, 'type' => $p->get_type(), 'realAvailable' => 0, 'fakeAvailable' => 0, 'supported' => '' === $reason, 'disabledReason' => $reason, 'selectionMode' => 'location', 'locations' => array() );
        }
        return array( 'products' => $products, 'totalPages' => max( 1, (int) ceil( $query->total / 100 ) ), 'total' => (int) $query->total, 'page' => (int) $page, 'perPage' => 100, 'currency' => 'CAD', 'asOf' => gmdate( DATE_ATOM ) );
    }
    private static function items( $values ) {
        if ( ! is_array( $values ) || ! $values || count( $values ) > 100 || array_keys( $values ) !== range( 0, count( $values ) - 1 ) ) self::fail( 'invalid_request', 'Choose between one and 100 native lines.', 400 );
        $seen = array(); foreach ( $values as $v ) {
            self::fields( $v, array( 'productId', 'quantity', 'locationId' ), array( 'productId', 'quantity', 'locationId' ) );
            self::id( $v['productId'] ); self::id( $v['locationId'] ); self::integer( $v['quantity'], 1000, 1 );
            $key = $v['productId'] . ':' . $v['locationId']; if ( isset( $seen[$key] ) ) self::fail( 'invalid_request', 'Each selected product/location needs one line.', 400 ); $seen[$key] = true;
        } return $values;
    }
    private static function address() { return array( 'country' => WC()->countries->get_base_country(), 'state' => WC()->countries->get_base_state(), 'postcode' => WC()->countries->get_base_postcode(), 'city' => WC()->countries->get_base_city() ); }
    private static function setup_order( $order, $items ) {
        $order->set_currency( 'CAD' ); $order->set_status( 'pending' ); $order->set_created_via( 'opentin-minute-book' ); $order->set_customer_id( 0 );
        $order->set_address( self::address(), 'billing' ); $order->set_address( self::address(), 'shipping' ); $order->set_prices_include_tax( wc_prices_include_tax() );
        foreach ( $items as $i => $input ) {
            $p = self::product( $input['productId'] ); $line = new WC_Order_Item_Product(); $line->set_product( $p ); $line->set_quantity( $input['quantity'] );
            $price = wc_get_price_excluding_tax( $p, array( 'qty' => $input['quantity'], 'order' => $order ) ); $line->set_subtotal( $price ); $line->set_total( $price );
            $line->update_meta_data( '_opentin_mb_sale_line_id', 'line-' . ( $i + 1 ) ); $order->add_item( $line );
        }
    }
    private static function quote_for( $items ) {
        $order = new class extends WC_Order { public function save() { return 0; } };
        self::setup_order( $order, $items ); $order->calculate_totals( true );
        $lines = array(); $taxes = array(); foreach ( array_values( $order->get_items() ) as $i => $line ) {
            $p = $line->get_product(); $net = self::cents( $line->get_subtotal() ); $tax = self::cents( $line->get_total_tax() );
            $lines[] = array_merge( $items[$i], array( 'name' => wp_specialchars_decode( $p->get_name(), ENT_QUOTES ), 'sku' => (string) $p->get_sku(), 'stockOwnerId' => (string) $p->get_stock_managed_by_id(), 'unitPriceCents' => self::cents( $p->get_price() ), 'lineSubtotalCents' => $net, 'lineTaxCents' => $tax, 'lineTotalCents' => $net + $tax ) ); $taxes[] = self::line_taxes( $line );
        }
        $quote = array( 'currency' => 'CAD', 'taxBasis' => 'store_base_address', 'subtotalCents' => self::cents( $order->get_subtotal() ), 'taxCents' => self::cents( $order->get_total_tax() ), 'totalCents' => self::cents( $order->get_total() ), 'items' => $lines );
        $quote['roundingAdjustmentCents'] = $quote['totalCents'] - array_sum( array_column( $lines, 'lineTotalCents' ) );
        if ( $quote['totalCents'] < 1 || $quote['totalCents'] !== $quote['subtotalCents'] + $quote['taxCents'] || abs( $quote['roundingAdjustmentCents'] ) > count( $lines ) ) self::fail( 'native_mismatch', 'Native counter totals cannot be represented.' );
        $quote['quoteFingerprint'] = hash_hmac( 'sha256', self::canonical( array( $quote, self::tax_context( $order ), $taxes ) ), wp_salt( 'auth' ) );
        return $quote;
    }
    public static function quote( $request ) {
        self::config(); $body = $request->get_json_params(); self::fields( $body, array( 'items' ), array( 'items' ) );
        $quote = self::quote_for( self::items( $body['items'] ) ); set_transient( 'opentin_mb_v2_q_' . get_current_user_id() . '_' . $quote['quoteFingerprint'], true, 300 );
        return array_merge( $quote, array( 'expiresAt' => gmdate( DATE_ATOM, time() + 300 ), 'asOf' => gmdate( DATE_ATOM ) ) );
    }
    private static function row( $sale ) {
        global $wpdb; $row = $wpdb->get_row( $wpdb->prepare( 'SELECT * FROM ' . self::table() . ' WHERE sale_id = %s', $sale ), ARRAY_A );
        if ( $wpdb->last_error ) self::fail( 'needs_attention', 'The external sale journal is unavailable.' );
        if ( $row ) { $row['data'] = json_decode( $row['payload'], true ); if ( ! is_array( $row['data'] ) ) self::fail( 'needs_attention', 'The external journal is invalid.' ); }
        return $row;
    }
    private static function save( &$row ) {
        global $wpdb; if ( false === $wpdb->update( self::table(), array( 'order_id' => $row['order_id'], 'payload' => self::canonical( $row['data'] ) ), array( 'sale_id' => $row['sale_id'] ) ) ) self::fail( 'needs_attention', 'The external sale could not be saved. Retain its ID.' );
    }
    private static function lock( $sale, $callback ) {
        global $wpdb; self::uuid( $sale ); $name = 'opentin_mb_v2_' . $sale;
        if ( '1' !== (string) $wpdb->get_var( $wpdb->prepare( 'SELECT GET_LOCK(%s,5)', $name ) ) ) self::fail( 'sale_busy', 'Retry the existing sale ID.' );
        try { return $callback(); } finally { $wpdb->get_var( $wpdb->prepare( 'SELECT RELEASE_LOCK(%s)', $name ) ); }
    }
    private static function owned( $sale ) {
        $row = self::row( $sale ); if ( ! $row ) self::fail( 'not_found', 'No external sale is recorded for this ID.', 404 );
        if ( (int) $row['owner_id'] !== get_current_user_id() && ! current_user_can( 'manage_options' ) ) self::fail( 'forbidden', 'This sale belongs to another operator.', 403 ); return $row;
    }
    private static function input( $value ) {
        self::fields( $value, array( 'saleId', 'items', 'method', 'quoteFingerprint', 'cashReceivedCents', 'reference' ), array( 'saleId', 'items', 'method', 'quoteFingerprint' ) );
        self::uuid( $value['saleId'] ); $value['items'] = self::items( $value['items'] );
        if ( ! in_array( $value['method'], array( 'card', 'cash', 'etransfer' ), true ) || ! is_string( $value['quoteFingerprint'] ) || ! preg_match( '/^[a-f0-9]{64}$/D', $value['quoteFingerprint'] ) ) self::fail( 'invalid_request', 'Select a native tender and a current quote.', 400 );
        if ( isset( $value['reference'] ) && ( ! is_string( $value['reference'] ) || strlen( $value['reference'] ) > 120 || preg_match( '/[\x00-\x1f\x7f]/', $value['reference'] ) ) ) self::fail( 'invalid_request', 'Use a bounded payment reference.', 400 );
        if ( 'etransfer' === $value['method'] && ! strlen( trim( $value['reference'] ?? '' ) ) ) self::fail( 'invalid_request', 'Record the confirmed transfer reference.', 400 );
        if ( 'cash' === $value['method'] ) self::integer( $value['cashReceivedCents'] ?? null, 100000000, 1 ); elseif ( isset( $value['cashReceivedCents'] ) ) self::fail( 'invalid_request', 'Cash received is only valid for cash.', 400 );
        return $value;
    }
    private static function reservation( $proof, $input, $config ) {
        if ( ! is_array( $proof ) || 'opentin.checkout-reservation' !== ( $proof['contract'] ?? null ) || 2 !== ( $proof['version'] ?? null ) || 'reserved' !== ( $proof['state'] ?? null ) || 'counter' !== ( $proof['origin'] ?? null )
            || $input['saleId'] !== ( $proof['saleId'] ?? null ) || 'checkout:' . $input['saleId'] . ':reserve' !== ( $proof['proofId'] ?? null )
            || self::canonical( $config['authority'] ) !== self::canonical( $proof['authority'] ?? null ) || $config['commerceInstanceId'] !== ( $proof['commerceInstanceId'] ?? null ) || $config['environment'] !== ( $proof['environment'] ?? null )
            || ! is_string( $proof['stockManifestHash'] ?? null ) || ! preg_match( '/^[a-f0-9]{64}$/D', $proof['stockManifestHash'] ) || ! is_array( $proof['lines'] ?? null ) || count( $proof['lines'] ) !== count( $input['items'] ) ) self::fail( 'reservation_conflict', 'A complete matching v2 Inventory reservation is required.' );
        self::id( $proof['localOrderId'] ?? null ); $bindings = array(); $locals = array();
        foreach ( $proof['lines'] as $binding ) {
            $key = $binding['saleLineId'] ?? null;
            if ( ! is_string( $key ) || ! preg_match( '/^line-([1-9][0-9]{0,2})$/D', $key, $m ) || isset( $bindings[$key] ) || ! isset( $input['items'][(int) $m[1] - 1] ) ) self::fail( 'reservation_conflict', 'Reservation line identity is ambiguous.' );
            $selected = $input['items'][(int) $m[1] - 1]; $p = self::product( $selected['productId'] ); $local = self::id( $binding['localOrderItemId'] ?? null );
            if ( isset( $locals[$local] ) || ( $binding['wooProductId'] ?? null ) !== (string) ( $p->is_type( 'variation' ) ? $p->get_parent_id() : $p->get_id() )
                || ( $binding['wooVariationId'] ?? null ) !== ( $p->is_type( 'variation' ) ? (string) $p->get_id() : null ) || ( $binding['wooStockOwnerId'] ?? null ) !== (string) $p->get_stock_managed_by_id() || ( $binding['quantity'] ?? null ) !== $selected['quantity']
                || ! is_array( $binding['segments'] ?? null ) || ! $binding['segments'] ) self::fail( 'reservation_conflict', 'Native product/quantity and reservation bindings differ.' );
            $sum = 0; $segment_ids = array(); foreach ( $binding['segments'] as $segment ) {
                self::id( $segment['inventoryItemLocationId'] ?? null ); $allocation = self::id( $segment['allocationLineId'] ?? null );
                if ( isset( $segment_ids[$allocation] ) || $segment['inventoryItemLocationId'] !== $selected['locationId'] ) self::fail( 'reservation_conflict', 'The selected physical location differs.' );
                $segment_ids[$allocation] = true; $sum += self::integer( $segment['quantity'] ?? null, 1000, 1 );
            }
            if ( $sum !== $selected['quantity'] ) self::fail( 'reservation_conflict', 'Reservation segments do not cover the native line.' );
            $bindings[$key] = $binding; $locals[$local] = true;
        } return $bindings;
    }
    private static function tagged_orders( $sale, $limit ) {
        $query = array( 'limit' => $limit, 'type' => 'shop_order', 'return' => 'objects' );
        if ( \Automattic\WooCommerce\Utilities\OrderUtil::custom_orders_table_usage_is_enabled() ) {
            $query['meta_query'] = array( array( 'key' => OpenTin_Minute_Book_Bridge::SALE_META, 'value' => $sale, 'compare' => '=' ) );
        } else {
            // WC_Order_Data_Store_CPT ignores the HPOS-only meta_query argument.
            $query['meta_key'] = OpenTin_Minute_Book_Bridge::SALE_META;
            $query['meta_value'] = $sale;
        }
        $orders = wc_get_orders( $query );
        if ( ! is_array( $orders ) ) self::fail( 'needs_attention', 'Native sale lookup could not be verified.' );
        foreach ( $orders as $order ) if ( ! ( $order instanceof WC_Order ) || $order->get_meta( OpenTin_Minute_Book_Bridge::SALE_META, true ) !== $sale ) self::fail( 'needs_attention', 'Native sale lookup returned an unrelated order.' );
        return $orders;
    }
    private static function resolve( &$row ) {
        $order = $row['order_id'] ? wc_get_order( $row['order_id'] ) : null;
        if ( ! $order ) {
            $orders = self::tagged_orders( $row['sale_id'], 2 );
            if ( count( $orders ) !== 1 ) self::fail( 'needs_attention', 'Order creation is uncertain. Retain this claim; do not create a replacement.' );
            $order = reset( $orders );
            if ( ! self::is_external( $order ) ) self::fail( 'native_mismatch', 'The tagged native order is not externally owned.' );
            $row['order_id'] = $order->get_id(); self::save( $row );
        }
        if ( ! self::is_external( $order ) || $order->get_meta( OpenTin_Minute_Book_Bridge::SALE_META, true ) !== $row['sale_id'] ) self::fail( 'native_mismatch', 'The native order association differs.' );
        return $order;
    }
    public static function prepare( $request ) {
        $body = $request->get_json_params(); self::fields( $body, array( 'request', 'reservation' ), array( 'request', 'reservation' ) ); $input = self::input( $body['request'] );
        return self::lock( $input['saleId'], static function () use ( $input, $body ) {
            global $wpdb; $hash = hash( 'sha256', self::canonical( $body ) ); $row = self::row( $input['saleId'] );
            if ( $row ) { $row = self::owned( $input['saleId'] ); if ( ! hash_equals( $row['request_hash'], $hash ) ) self::fail( 'sale_conflict', 'This sale already belongs to different request or reservation details.' ); $order = self::resolve( $row ); }
            else {
                $config = self::config(); if ( 'card' === $input['method'] ) OpenTin_MB_WCPay_Capture::context( $config );
                self::reservation( $body['reservation'], $input, $config );
                if ( ! get_transient( 'opentin_mb_v2_q_' . get_current_user_id() . '_' . $input['quoteFingerprint'] ) ) self::fail( 'quote_expired', 'Request a new quote; retain any existing Inventory reservation.' );
                $quote = self::quote_for( $input['items'] ); if ( ! hash_equals( $input['quoteFingerprint'], $quote['quoteFingerprint'] ) ) self::fail( 'quote_changed', 'The native quote changed; retain the reservation for reconciliation.' );
                if ( 'cash' === $input['method'] && $input['cashReceivedCents'] < $quote['totalCents'] ) self::fail( 'invalid_request', 'Cash received must cover the total.', 400 );
                if ( self::tagged_orders( $input['saleId'], 1 ) ) self::fail( 'needs_attention', 'A tagged order already exists without this journal claim.' );
                $row = array( 'sale_id' => $input['saleId'], 'request_hash' => $hash, 'owner_id' => get_current_user_id(), 'order_id' => 0, 'created_at' => current_time( 'mysql', true ), 'payload' => self::canonical( array( 'request' => $input, 'reservation' => $body['reservation'], 'config' => $config, 'wordpressEnvironment' => wp_get_environment_type(), 'quote' => $quote, 'providerGuardVersion' => 1 ) ) );
                if ( false === $wpdb->insert( self::table(), $row ) ) self::fail( 'needs_attention', 'The durable claim could not be confirmed. Retain this sale ID.' );
                $row = self::row( $input['saleId'] ); self::$creating = $input['saleId'];
                try {
                    $order = new WC_Order();
                    $order->update_meta_data( OpenTin_Minute_Book_Bridge::SALE_META, $input['saleId'] ); $order->update_meta_data( '_opentin_mb_sale_id', $input['saleId'] );
                    $order->update_meta_data( '_opentin_mb_inventory_authority', $config['authority'] ); $order->update_meta_data( '_opentin_mb_stock_mode', 'external_fastapi' );
                    $order->update_meta_data( '_opentin_mb_environment', $config['environment'] ); $order->update_meta_data( '_opentin_mb_payment_mode', $config['paymentMode'] ); $order->update_meta_data( '_opentin_mb_commerce_instance_id', $config['commerceInstanceId'] ); $order->update_meta_data( '_opentin_sales_channel', 'retail' );
                    $order->set_payment_method( self::gateway( $input['method'] ) ); self::setup_order( $order, $input['items'] );
                    $order->calculate_totals( true ); $order->save(); $row['order_id'] = $order->get_id(); self::save( $row );
                } finally { self::$creating = ''; }
            }
            if ( ! isset( $row['data']['commerce'] ) ) { $row['data']['commerce'] = self::capture( $row, $order ); self::save( $row ); }
            self::assert_native( $row, $order ); return array( 'sale' => self::view( $row, $order ), 'commerce' => $row['data']['commerce'] );
        } );
    }
    private static function gateway( $method ) { return array( 'card' => 'woocommerce_payments', 'cash' => 'opentin_mb_cash', 'etransfer' => 'opentin_mb_etransfer' )[$method]; }
    private static function rates( $values ) {
        if ( ! is_array( $values ) ) self::fail( 'native_mismatch', 'Native tax arrays are missing.' ); ksort( $values, SORT_NUMERIC ); $rates = array();
        foreach ( $values as $id => $amount ) $rates[] = array( 'rateId' => self::id( (string) $id ), 'amount' => self::decimal( $amount ) ); return $rates;
    }
    private static function line_taxes( $line ) { $taxes = $line->get_taxes(); return array( 'subtotal' => self::rates( $taxes['subtotal'] ?? null ), 'total' => self::rates( $taxes['total'] ?? null ) ); }
    private static function tax_context( $order ) {
        $location = $order->get_taxable_location();
        $keys = array( 'country', 'state', 'postcode', 'city' ); $jurisdictions = array(); $native_location = array(); foreach ( $keys as $key ) $native_location[$key] = (string) $location[$key];
        foreach ( array( 'billing', 'shipping' ) as $kind ) { $address = $order->get_address( $kind ); $j = array(); foreach ( $keys as $key ) $j[$key] = (string) ( $address[$key] ?? '' ); $jurisdictions[$kind] = $j; }
        return array( 'basis' => 'store_base_address', 'pricesIncludeTax' => (bool) $order->get_prices_include_tax(), 'roundAtSubtotal' => 'yes' === get_option( 'woocommerce_tax_round_at_subtotal', 'no' ), 'taxableLocation' => $native_location, 'billingJurisdiction' => $jurisdictions['billing'], 'shippingJurisdiction' => $jurisdictions['shipping'] );
    }
    private static function capture( $row, $order ) {
        $data = $row['data']; $input = $data['request'];
        if ( $order->get_meta( OpenTin_Minute_Book_Bridge::SALE_META, true ) !== $row['sale_id'] || $order->get_meta( '_opentin_mb_sale_id', true ) !== $row['sale_id']
            || self::canonical( $order->get_meta( '_opentin_mb_inventory_authority', true ) ) !== self::canonical( $data['config']['authority'] )
            || 'external_fastapi' !== $order->get_meta( '_opentin_mb_stock_mode', true ) || $order->get_meta( '_opentin_mb_environment', true ) !== $data['config']['environment']
            || $order->get_meta( '_opentin_mb_commerce_instance_id', true ) !== $data['config']['commerceInstanceId'] ) self::fail( 'native_mismatch', 'Native commerce ownership metadata changed.' );
        $res = $data['reservation']; $bindings = self::reservation( $res, $input, $data['config'] ); $lines = array(); $seen = array(); $sum = 0;
        foreach ( $order->get_items() as $item ) {
            $key = $item->get_meta( '_opentin_mb_sale_line_id', true ); $binding = $bindings[$key] ?? null; $p = $item->get_product();
            if ( ! $binding || isset( $seen[$key] ) || ! $p || $item->get_quantity() != $binding['quantity'] || (string) $item->get_product_id() !== $binding['wooProductId'] || ( $item->get_variation_id() ? (string) $item->get_variation_id() : null ) !== $binding['wooVariationId'] || (string) $p->get_stock_managed_by_id() !== $binding['wooStockOwnerId'] ) self::fail( 'native_mismatch', 'Native line identities or quantities changed.' );
            $seen[$key] = true; $taxes = self::line_taxes( $item ); $subtotal_tax = $item->get_subtotal_tax();
            $net = self::cents( $item->get_total() ); $tax = self::cents( $item->get_total_tax() ); $sum += $net + $tax;
            $lines[] = array( 'saleLineId' => $key, 'localOrderItemId' => $binding['localOrderItemId'], 'wooOrderItemId' => self::id( (string) $item->get_id() ), 'wooProductId' => $binding['wooProductId'], 'wooVariationId' => $binding['wooVariationId'], 'wooStockOwnerId' => $binding['wooStockOwnerId'], 'quantity' => $binding['quantity'], 'taxClass' => (string) $item->get_tax_class(), 'subtotalCents' => self::cents( $item->get_subtotal() ), 'totalCents' => $net, 'subtotalTaxCents' => self::cents( $subtotal_tax ), 'taxCents' => $tax, 'taxes' => $taxes );
        }
        if ( count( $seen ) !== count( $bindings ) || count( $order->get_items( 'shipping' ) ) || count( $order->get_items( 'fee' ) ) || count( $order->get_items( 'coupon' ) ) ) self::fail( 'native_mismatch', 'Native counter line coverage or extra lines changed.' );
        usort( $lines, static function ( $a, $b ) { return strcmp( $a['saleLineId'], $b['saleLineId'] ); } ); $tax_lines = array();
        foreach ( $order->get_items( 'tax' ) as $tax ) $tax_lines[] = array( 'wooOrderItemId' => self::id( (string) $tax->get_id() ), 'rateId' => self::id( (string) $tax->get_rate_id() ), 'tax' => self::decimal( $tax->get_tax_total() ), 'shippingTax' => self::decimal( $tax->get_shipping_tax_total() ) );
        usort( $tax_lines, static function ( $a, $b ) { return (int) $a['wooOrderItemId'] <=> (int) $b['wooOrderItemId']; } );
        $totals = array( 'subtotalCents' => self::cents( $order->get_subtotal() ), 'discountCents' => self::cents( $order->get_discount_total() ), 'discountTaxCents' => self::cents( $order->get_discount_tax() ), 'shippingCents' => self::cents( $order->get_shipping_total() ), 'shippingTaxCents' => self::cents( $order->get_shipping_tax() ), 'cartTaxCents' => self::cents( $order->get_cart_tax() ), 'taxCents' => self::cents( $order->get_total_tax() ), 'feeCents' => 0, 'totalCents' => self::cents( $order->get_total() ), 'roundingAdjustmentCents' => self::cents( $order->get_total() ) - $sum );
        $q = $data['quote']; foreach ( array( 'subtotalCents', 'taxCents', 'totalCents', 'roundingAdjustmentCents' ) as $key ) if ( $totals[$key] !== $q[$key] ) self::fail( 'native_mismatch', 'The final native quote differs.' );
        foreach ( array( 'discountCents', 'discountTaxCents', 'shippingCents', 'shippingTaxCents' ) as $key ) if ( $totals[$key] !== 0 ) self::fail( 'native_mismatch', 'Counter extras are unsupported.' );
        return array( 'contract' => 'opentin.checkout-commerce', 'version' => 2, 'stockMode' => 'external_fastapi', 'origin' => 'counter', 'saleId' => $row['sale_id'], 'authority' => $res['authority'], 'commerceInstanceId' => $res['commerceInstanceId'], 'environment' => $res['environment'], 'stockManifestHash' => $res['stockManifestHash'], 'reservationProofId' => $res['proofId'], 'localOrderId' => $res['localOrderId'], 'wooOrderId' => self::id( (string) $order->get_id() ), 'createdVia' => $order->get_created_via(), 'paymentMethod' => $order->get_payment_method(), 'paymentMode' => $order->get_meta( '_opentin_mb_payment_mode', true ), 'currency' => $order->get_currency(), 'totals' => $totals, 'taxContext' => self::tax_context( $order ), 'lines' => $lines, 'taxLines' => $tax_lines, 'shippingLines' => array(), 'feeLines' => array(), 'couponLines' => array(), 'tenderMethod' => $input['method'], 'quoteFingerprint' => $input['quoteFingerprint'] );
    }
    private static function assert_native( $row, $order ) {
        if ( self::canonical( $row['data']['commerce'] ) !== self::canonical( self::capture( $row, $order ) ) ) self::fail( 'native_mismatch', 'The immutable native commerce seal changed.' );
    }
    private static function active( $row ) { $config = self::config(); if ( self::canonical( $config ) !== self::canonical( $row['data']['config'] ) || wp_get_environment_type() !== $row['data']['wordpressEnvironment'] ) self::fail( 'authority_changed', 'The server composition changed. Retain this sale.' ); return $config; }
    private static function attachment( $row, $proof ) {
        $c = $row['data']['commerce']; $expected = array( 'contract' => 'opentin.checkout-attachment', 'version' => 2, 'proofId' => 'checkout:' . $row['sale_id'] . ':attach', 'operation' => 'attach', 'origin' => 'counter', 'paymentVerified' => false, 'payableAdmission' => false, 'state' => 'attached_reserved', 'saleId' => $row['sale_id'], 'authority' => $c['authority'], 'commerceInstanceId' => $c['commerceInstanceId'], 'environment' => $c['environment'], 'stockManifestHash' => $c['stockManifestHash'], 'commerceManifestHash' => self::commerce_hash( $c ), 'reservationProofId' => $c['reservationProofId'], 'localOrderId' => $c['localOrderId'], 'wooOrderId' => $c['wooOrderId'] );
        foreach ( $expected as $key => $value ) if ( self::canonical( $proof[$key] ?? null ) !== self::canonical( $value ) ) self::fail( 'attachment_conflict', 'Inventory attachment does not match this exact native seal.' );
        $lines = array_map( static function ( $line ) { return array_intersect_key( $line, array_flip( array( 'saleLineId', 'localOrderItemId', 'wooOrderItemId' ) ) ); }, $c['lines'] );
        $actual = $proof['lines'] ?? null; if ( ! is_array( $actual ) ) self::fail( 'attachment_conflict', 'Attachment line bindings are missing.' );
        usort( $actual, static function ( $a, $b ) { return strcmp( $a['saleLineId'] ?? '', $b['saleLineId'] ?? '' ); } );
        if ( self::canonical( $lines ) !== self::canonical( $actual ) ) self::fail( 'attachment_conflict', 'Attachment line bindings differ.' );
    }
    public static function admit( $request ) {
        $body = $request->get_json_params(); self::fields( $body, array( 'attachment' ), array( 'attachment' ) ); $sale = self::uuid( $request->get_param( 'saleId' ) );
        return self::lock( $sale, static function () use ( $sale, $body ) {
            $row = self::owned( $sale ); $order = self::resolve( $row ); self::assert_native( $row, $order ); self::attachment( $row, $body['attachment'] );
            if ( isset( $row['data']['attachment'] ) && self::canonical( $row['data']['attachment'] ) !== self::canonical( $body['attachment'] ) ) self::fail( 'attachment_conflict', 'The saved attachment is immutable.' );
            self::active( $row ); $row['data']['attachment'] = $body['attachment']; self::save( $row );
            if ( 'card' !== $row['data']['request']['method'] && ! $order->get_date_paid() ) { $order->update_meta_data( '_opentin_mb_payment_recorded', $row['data']['request']['method'] ); $order->save(); $order->payment_complete( 'MB-' . strtoupper( $row['data']['request']['method'] ) . '-' . $sale ); $order = wc_get_order( $order->get_id() ); }
            if ( 'card' !== $row['data']['request']['method'] ) self::receipt( $row, $order );
            return self::view( $row, $order );
        } );
    }
    private static function receipt( &$row, $order ) {
        self::assert_native( $row, $order ); $config = self::active( $row ); $c = $row['data']['commerce']; $input = $row['data']['request'];
        if ( empty( $row['data']['attachment'] ) || ! $order->get_date_paid() || ! $order->is_paid() || (float) $order->get_total_refunded() !== 0.0 || $order->get_refunds() !== array() ) self::fail( 'payment_unverified', 'Confirm a paid, attached, unrefunded native sale.' );
        if ( 'card' === $input['method'] ) {
            $id = $row['data']['intentId'] ?? null; if ( ! $id ) self::fail( 'payment_unverified', 'No journaled native intent is available.' );
            $receipt = OpenTin_MB_WCPay_Capture::read( $order, $c, $config, $id );
        } else {
            if ( $input['method'] !== $order->get_meta( '_opentin_mb_payment_recorded', true ) || $order->get_transaction_id() !== 'MB-' . strtoupper( $input['method'] ) . '-' . $row['sale_id'] ) self::fail( 'payment_unverified', 'Recorded tender evidence differs.' );
            $receipt = array( 'kind' => 'cash' === $input['method'] ? 'recorded_cash' : 'recorded_etransfer', 'receiptId' => 'recorded:' . $row['sale_id'], 'wooOrderId' => $c['wooOrderId'], 'currency' => 'CAD', 'amountCents' => $c['totals']['totalCents'], 'paidAt' => $order->get_date_paid()->date( DATE_ATOM ), 'paymentStatus' => 'paid', 'paymentVerified' => true, 'refundedCents' => 0, 'refunds' => array(), 'recordedMethod' => $input['method'] );
            if ( 'cash' === $input['method'] ) { $receipt['cashReceivedCents'] = $input['cashReceivedCents']; $receipt['changeCents'] = $input['cashReceivedCents'] - $c['totals']['totalCents']; } else $receipt['reference'] = $input['reference'];
        }
        $receipt = self::ordered( $receipt );
        if ( isset( $row['data']['receipt'] ) && self::canonical( $receipt ) !== self::canonical( $row['data']['receipt'] ) ) self::fail( 'payment_unverified', 'The current capture differs from the first accepted receipt.' );
        if ( ! isset( $row['data']['receipt'] ) ) { $row['data']['receipt'] = $receipt; self::save( $row ); }
        return $row['data']['receipt'];
    }
    public static function payment_evidence( $request ) {
        $sale = self::uuid( $request->get_param( 'saleId' ) ); return self::lock( $sale, static function () use ( $sale ) { $row = self::owned( $sale ); $order = self::resolve( $row ); return self::receipt( $row, $order ); } );
    }
    private static function view( $row, $order, $attention = false ) {
        $input = $row['data']['request']; $q = $row['data']['quote']; $attached = ! empty( $row['data']['attachment'] ); $receipt = $row['data']['receipt'] ?? null; $complete = ! empty( $row['data']['handoff'] );
        $refunded = self::cents( $order->get_total_refunded() ); $verified = ! $attention && (bool) $receipt && ! $refunded && ! $order->get_refunds() && $order->is_paid();
        $status = ! empty( $row['data']['cancellation'] ) ? 'cancelled' : ( $attention ? 'needs_attention' : ( $refunded ? ( $refunded >= $q['totalCents'] ? 'refunded' : 'partially_refunded' ) : ( $verified ? 'paid' : ( in_array( $order->get_status(), array( 'failed', 'cancelled', 'refunded' ), true ) ? 'needs_attention' : 'pending' ) ) ) );
        return array_merge( array_intersect_key( $q, array_flip( array( 'currency', 'subtotalCents', 'taxCents', 'totalCents', 'items', 'roundingAdjustmentCents' ) ) ), array( 'saleId' => $row['sale_id'], 'orderId' => (string) $order->get_id(), 'orderNumber' => (string) $order->get_order_number(), 'method' => $input['method'], 'paymentStatus' => $status, 'paymentVerified' => $verified, 'fulfillmentStatus' => $complete ? 'completed' : ( $attached ? 'reserved' : 'unallocated' ), 'refunds' => array(), 'refundedCents' => $refunded, 'orderAdminUrl' => $order->get_edit_order_url(), 'paymentUrl' => $attached && 'card' === $input['method'] && ! $receipt && self::needs_payment( true, $order ) ? $order->get_checkout_payment_url() : null, 'reference' => $attached ? ( 'card' === $input['method'] ? $order->get_transaction_id() : ( $input['reference'] ?? '' ) ) : '', 'createdAt' => $order->get_date_created()->date( DATE_ATOM ), 'lastError' => '', 'cashReceivedCents' => $attached && 'cash' === $input['method'] ? $input['cashReceivedCents'] : null, 'changeCents' => $attached && 'cash' === $input['method'] ? $input['cashReceivedCents'] - $q['totalCents'] : null ) );
    }
    public static function get_sale( $request ) {
        $sale = self::uuid( $request->get_param( 'saleId' ) );
        return self::lock( $sale, static function () use ( $sale ) {
            $row = self::owned( $sale ); $order = self::resolve( $row ); self::assert_native( $row, $order ); $attention = false;
            if ( ! empty( $row['data']['attachment'] ) && $order->is_paid() ) {
                try { self::receipt( $row, $order ); } catch ( Throwable $e ) { $attention = true; }
            }
            return self::view( $row, $order, $attention );
        } );
    }
    public static function complete( $request ) {
        $body = $request->get_json_params(); self::fields( $body, array( 'handoff' ), array( 'handoff' ) ); $sale = self::uuid( $request->get_param( 'saleId' ) );
        return self::lock( $sale, static function () use ( $sale, $body ) {
            $row = self::owned( $sale ); $order = self::resolve( $row ); $proof = $body['handoff']; $c = $row['data']['commerce']; $receipt = self::receipt( $row, $order );
            self::fields( $proof, array( 'contract', 'version', 'proofId', 'saleId', 'localOrderId', 'wooOrderId', 'commerceManifestHash', 'state', 'pickId', 'fulfillmentId', 'stockMovementIds', 'auditEventIds', 'paymentReceiptId' ), array( 'pickId', 'fulfillmentId', 'stockMovementIds', 'auditEventIds' ) );
            foreach ( array( 'contract' => 'opentin.checkout-handoff', 'version' => 1, 'proofId' => 'checkout:' . $sale . ':handoff', 'saleId' => $sale, 'localOrderId' => $c['localOrderId'], 'wooOrderId' => $c['wooOrderId'], 'commerceManifestHash' => self::commerce_hash( $c ), 'state' => 'completed', 'paymentReceiptId' => $receipt['receiptId'] ) as $key => $value ) if ( ( $proof[$key] ?? null ) !== $value ) self::fail( 'handoff_conflict', 'A matching completed Inventory handoff is required.' );
            self::id( $proof['pickId'] ); self::id( $proof['fulfillmentId'] ); foreach ( array( 'stockMovementIds', 'auditEventIds' ) as $key ) { if ( ! is_array( $proof[$key] ) || ! $proof[$key] || count( $proof[$key] ) > 1000 || count( array_unique( $proof[$key] ) ) !== count( $proof[$key] ) ) self::fail( 'handoff_conflict', 'Inventory effect identities are incomplete.' ); foreach ( $proof[$key] as $id ) self::id( $id ); }
            if ( isset( $row['data']['handoff'] ) && self::canonical( $row['data']['handoff'] ) !== self::canonical( $proof ) ) self::fail( 'handoff_conflict', 'The completed handoff proof is immutable.' );
            $row['data']['handoff'] = $proof; self::save( $row ); $order->set_status( 'completed' ); $order->save(); return self::view( $row, $order );
        } );
    }
    public static function is_external( $order ) {
        if ( ! ( $order instanceof WC_Order ) ) return false; $authority = $order->get_meta( '_opentin_mb_inventory_authority', true );
        if ( is_string( $authority ) ) { $decoded = json_decode( $authority, true ); if ( is_array( $decoded ) ) $authority = $decoded; }
        return 'external_fastapi' === $order->get_meta( '_opentin_mb_stock_mode', true ) || 'opentin-fastapi' === $authority || ( is_array( $authority ) && 'opentin-fastapi' === ( $authority['system'] ?? null ) );
    }
    public static function allow_native_stock( $allowed, $order ) { return self::is_external( $order ) ? false : $allowed; }
    public static function needs_payment( $needs, $order ) {
        if ( ! self::is_external( $order ) ) return $needs;
        try {
            $row = self::row( $order->get_meta( OpenTin_Minute_Book_Bridge::SALE_META, true ) ); if ( ! $row || empty( $row['data']['attachment'] ) || isset( $row['data']['receipt'] ) || isset( $row['data']['handoff'] ) || isset( $row['data']['cancellation'] ) ) return false;
            self::active( $row ); self::assert_native( $row, $order ); OpenTin_MB_WCPay_Capture::context( $row['data']['config'] );
            return $needs && 'card' === $row['data']['request']['method'] && 'pending' === $order->get_status() && ! $order->get_date_paid() && 0.0 === (float) $order->get_total_refunded() && ! $order->get_refunds();
        } catch ( Throwable $e ) { return false; }
    }
    public static function guard_order( $order ) {
        if ( ! self::is_external( $order ) || self::$creating === $order->get_meta( OpenTin_Minute_Book_Bridge::SALE_META, true ) ) return;
        $sale = $order->get_meta( OpenTin_Minute_Book_Bridge::SALE_META, true );
        self::lock( $sale, static function () use ( $sale, $order ) {
            $row = self::row( $sale );
            if ( ! $row || ! isset( $row['data']['commerce'] ) || (int) $row['order_id'] !== $order->get_id() ) self::fail( 'native_mismatch', 'External orders require their durable association.' );
            self::assert_native( $row, $order ); $intent = $order->get_meta( '_intent_id', true );
            if ( $intent ) {
                if ( ! is_string( $intent ) || ! preg_match( '/^pi_[A-Za-z0-9_]{1,100}$/D', $intent ) || empty( $row['data']['attachment'] ) || ( isset( $row['data']['intentId'] ) && $intent !== $row['data']['intentId'] ) ) self::fail( 'payment_unverified', 'The native intent is outside its admitted sale or changed.' );
                if ( ! isset( $row['data']['intentId'] ) ) { $row['data']['intentId'] = $intent; self::save( $row ); }
            } elseif ( isset( $row['data']['intentId'] ) ) self::fail( 'payment_unverified', 'The journaled native intent cannot be removed.' );
        } );
    }
    public static function guard_item( $item ) {
        $order = wc_get_order( $item->get_order_id() ); if ( ! $order || ! self::is_external( $order ) || self::$creating === $order->get_meta( OpenTin_Minute_Book_Bridge::SALE_META, true ) ) return;
        $row = self::row( $order->get_meta( OpenTin_Minute_Book_Bridge::SALE_META, true ) ); if ( ! $row ) self::fail( 'native_mismatch', 'External lines require their journal.' );
        $order->add_item( $item ); self::assert_native( $row, $order );
    }
    public static function guard_delete( $id ) { $order = wc_get_order( wc_get_order_id_by_order_item_id( $id ) ); if ( self::is_external( $order ) ) self::fail( 'native_mismatch', 'External order lines cannot be deleted.' ); }
}
