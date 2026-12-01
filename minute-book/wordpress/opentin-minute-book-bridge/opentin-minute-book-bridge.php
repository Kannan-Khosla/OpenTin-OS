<?php
/**
 * Plugin Name: OpenTin Minute Book Bridge
 * Description: Scoped WooCommerce quotes, payment links and existing Inventory OS handoffs for Minute Book.
 * Version: 0.2.0
 * Requires PHP: 7.4
 * Requires Plugins: woocommerce
 */

defined( 'ABSPATH' ) || exit;

require_once __DIR__ . '/class-opentin-mb-os-inventory.php';
require_once __DIR__ . '/class-opentin-mb-financial-events.php';
require_once __DIR__ . '/class-opentin-mb-external-checkout.php';
require_once __DIR__ . '/class-opentin-mb-website-checkout.php';

final class OpenTin_Minute_Book_Bridge {
    const VERSION = '0.2.0';
    const CAPABILITY = 'opentin_minute_book';
    const TABLE = 'opentin_minute_book_sales';
    const SALE_META = '_opentin_minute_book_sale_id';
    const CONTROLLER = 'OpenTin\\InventoryPreview\\Stock_Controller';
    private static $creating_sale = '';

    public static function install() {
        global $wpdb;
        require_once ABSPATH . 'wp-admin/includes/upgrade.php';
        $table = $wpdb->prefix . self::TABLE;
        $charset = $wpdb->get_charset_collate();
        dbDelta( "CREATE TABLE {$table} (
            sale_id varchar(36) NOT NULL,
            request_hash varchar(64) NOT NULL,
            request_json longtext NOT NULL,
            quote_json longtext NOT NULL,
            order_id bigint(20) unsigned NOT NULL DEFAULT 0,
            owner_id bigint(20) unsigned NOT NULL,
            manifest longtext NULL,
            last_error text NULL,
            created_at datetime NOT NULL,
            PRIMARY KEY (sale_id),
            KEY order_id (order_id)
        ) {$charset};" );
        OpenTin_MB_Financial_Events::install();
        OpenTin_MB_External_Checkout::install();
        add_role( 'opentin_minute_book_operator', 'Minute Book operator', array( 'read' => true, self::CAPABILITY => true ) );
        $administrator = get_role( 'administrator' );
        if ( $administrator ) $administrator->add_cap( self::CAPABILITY );
    }

    public static function boot() {
        OpenTin_MB_Financial_Events::boot();
        OpenTin_MB_External_Checkout::boot();
        OpenTin_MB_Website_Checkout::boot();
        add_action( 'rest_api_init', array( __CLASS__, 'routes' ) );
        add_action( 'woocommerce_before_order_object_save', array( __CLASS__, 'guard_order_save' ) );
        add_action( 'woocommerce_before_order_item_object_save', array( __CLASS__, 'guard_item_save' ) );
        add_action( 'woocommerce_before_delete_order_item', array( __CLASS__, 'guard_item_delete' ) );
        add_filter( 'woocommerce_prevent_adjust_line_item_product_stock', array( __CLASS__, 'prevent_native_adjustment' ), 100, 2 );
        add_filter( 'wc_order_is_editable', array( __CLASS__, 'editable' ), 100, 2 );
        add_filter( 'woocommerce_order_needs_payment', array( __CLASS__, 'needs_payment' ), 100, 2 );
        add_filter( 'woocommerce_available_payment_gateways', array( __CLASS__, 'payment_gateways' ), 1000 );
    }

    public static function routes() {
        $routes = array(
            '/status' => array( 'GET', 'status' ),
            '/catalogue' => array( 'GET', 'catalogue' ),
            '/records/receiving/(?P<id>[1-9][0-9]*)' => array( 'GET', 'receiving_reference' ),
            '/financial-events' => array( 'GET', 'financial_events' ),
            '/quote' => array( 'POST', 'quote' ),
            '/sales' => array( 'POST', 'sale' ),
            '/sales/(?P<saleId>[a-fA-F0-9-]{36})' => array( 'GET', 'get_sale' ),
            '/sales/(?P<saleId>[a-fA-F0-9-]{36})/complete' => array( 'POST', 'complete' ),
        );
        foreach ( $routes as $path => $route ) {
            register_rest_route( 'wc/v3', '/minute-book' . $path, array(
                'methods' => $route[0], 'permission_callback' => array( __CLASS__, 'permission' ),
                'callback' => static function ( $request ) use ( $route ) {
                    try {
                        $result = call_user_func( array( __CLASS__, $route[1] ), $request );
                        $response = new WP_REST_Response( $result );
                        $response->header( 'Cache-Control', 'private, no-store' );
                        return $response;
                    } catch ( OpenTin_MB_Error $error ) {
                        return new WP_Error( 'opentin_mb_' . $error->slug, $error->getMessage(), array( 'status' => $error->http_status ) );
                    } catch ( Throwable $error ) {
                        return new WP_Error( 'opentin_mb_needs_attention', 'The operation could not be verified. Reconcile this sale before retrying.', array( 'status' => 500 ) );
                    }
                },
            ) );
        }
    }

    public static function permission( $request ) {
        if ( ! is_ssl() || ! is_user_logged_in() || ! current_user_can( self::CAPABILITY ) ) {
            return new WP_Error( 'opentin_mb_forbidden', 'Use HTTPS and a Minute Book operator API key.', array( 'status' => 403 ) );
        }
        if ( $request->get_param( 'consumer_key' ) || $request->get_param( 'consumer_secret' ) ) {
            return new WP_Error( 'opentin_mb_forbidden', 'Send credentials in the Authorization header only.', array( 'status' => 403 ) );
        }
        return true;
    }

    public static function status() {
        $settings = get_option( 'woocommerce_woocommerce_payments_settings', array() );
        $test_mode = 'yes' === ( $settings['test_mode'] ?? 'no' );
        if ( is_callable( array( 'WC_Payments', 'mode' ) ) ) {
            $mode = WC_Payments::mode();
            if ( is_object( $mode ) && is_callable( array( $mode, 'is_test' ) ) ) $test_mode = (bool) $mode->is_test();
        }
        $legacy = defined( 'OPENTIN_INVENTORY_PREVIEW_VERSION' ) && class_exists( self::CONTROLLER );
        $new_requested = 'yes' === get_option( 'opentin_os_stock_authority', 'no' );
        $conflict = $legacy && $new_requested;
        $new_ready = ! $legacy && $new_requested && OpenTin_MB_OS_Inventory::ready();
        $authority = $conflict ? 'conflict' : ( $new_ready ? 'opentin-inventory-os' : ( $legacy ? 'opentin-inventory-preview' : 'unavailable' ) );
        $ready = ( $legacy || $new_ready ) && ! $conflict && 'yes' === get_option( 'woocommerce_manage_stock', 'no' );
        $commerce = function_exists( 'wc_get_product' ) && 'CAD' === get_woocommerce_currency() && 2 === wc_get_price_decimals() && 'CA' === WC()->countries->get_base_country();
        return array(
            'version' => self::VERSION, 'contractVersion' => 2, 'currency' => function_exists( 'get_woocommerce_currency' ) ? get_woocommerce_currency() : '',
            'storeCountry' => function_exists( 'WC' ) && WC()->countries ? WC()->countries->get_base_country() : '',
            'wooPayments' => array( 'enabled' => class_exists( 'WC_Payment_Gateway_WCPay' ) && 'yes' === ( $settings['enabled'] ?? 'no' ), 'testMode' => $test_mode ),
            'inventory' => array( 'authority' => $authority, 'ready' => $ready, 'selectionMode' => $new_ready ? 'location' : 'bucket', 'mappingRequired' => $new_requested && ! $new_ready && ! $conflict ),
            'capabilities' => array( 'catalogue' => ! $conflict && ( $legacy || $new_ready ), 'receivingReferences' => OpenTin_MB_OS_Inventory::available(), 'financialEvents' => OpenTin_MB_Financial_Events::ready(), 'quote' => $ready && $commerce, 'createSales' => $ready && $commerce, 'completeSales' => $ready && $commerce ),
            'financial' => OpenTin_MB_Financial_Events::status(),
            'taxBasis' => 'store_base_address',
        );
    }

    private static function ready() {
        $status = self::status();
        if ( ! $status['capabilities']['createSales'] ) self::error( 'not_ready', 'The bridge requires CAD, a Canadian store address and one initialized, compatible inventory authority.' );
    }

    private static function environment() {
        return function_exists( 'wp_get_environment_type' ) ? wp_get_environment_type() : 'production';
    }

    private static function test_environment( $environment ) {
        return in_array( $environment, array( 'local', 'development', 'staging' ), true );
    }

    private static function controller() {
        $authority = self::status()['inventory']['authority'];
        if ( 'opentin-inventory-os' === $authority ) return new OpenTin_MB_OS_Inventory();
        if ( 'opentin-inventory-preview' !== $authority ) self::error( 'not_ready', 'No single compatible inventory authority is available.' );
        if ( ! class_exists( self::CONTROLLER ) ) self::error( 'not_ready', 'The existing inventory controller is unavailable.' );
        $class = self::CONTROLLER;
        // The installed plugin owns its hooks. A second boot would register duplicate stock hooks.
        return new $class();
    }

    private static function error( $slug, $message, $status = 409 ) { throw new OpenTin_MB_Error( $slug, $message, $status ); }

    private static function fields( $data, $allowed ) {
        if ( ! is_array( $data ) || array_diff( array_keys( $data ), $allowed ) ) self::error( 'invalid_request', 'The request contains unsupported fields.', 400 );
    }

    private static function integer( $value, $maximum = 1000 ) {
        if ( ! is_int( $value ) || $value < 1 || $value > $maximum ) self::error( 'invalid_request', 'Use a positive whole-number quantity or amount within the allowed limit.', 400 );
        return $value;
    }

    private static function money( $value ) {
        $decimal = wc_format_decimal( $value, 2 );
        if ( ! preg_match( '/^\d{1,7}\.\d{2}$/D', $decimal ) ) self::error( 'unsupported_product', 'The amount is outside the supported CAD range.' );
        list( $whole, $fraction ) = explode( '.', $decimal );
        $cents = (int) $whole * 100 + (int) $fraction;
        if ( $cents > 100000000 ) self::error( 'unsupported_product', 'The amount is outside the supported CAD range.' );
        return $cents;
    }

    private static function uuid( $value ) {
        if ( ! is_string( $value ) || ! preg_match( '/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iD', $value ) ) self::error( 'invalid_request', 'Use a valid sale UUID.', 400 );
        return strtolower( $value );
    }

    private static function items( $items ) {
        if ( ! is_array( $items ) || ! $items || count( $items ) > 100 ) self::error( 'invalid_request', 'Choose between 1 and 100 products.', 400 );
        $result = array();
        foreach ( $items as $item ) {
            self::fields( $item, array( 'productId', 'quantity', 'bucket', 'locationId' ) );
            $id = $item['productId'] ?? null;
            if ( ! is_string( $id ) || ! preg_match( '/^[1-9]\d{0,17}$/D', $id ) || isset( $result[$id] ) ) self::error( 'invalid_request', 'Each product needs one unique WooCommerce product ID.', 400 );
            $selection = array();
            if ( isset( $item['locationId'] ) ) {
                if ( isset( $item['bucket'] ) || ! is_string( $item['locationId'] ) || ! preg_match( '/^[1-9][0-9]{0,14}$/D', $item['locationId'] ) ) self::error( 'invalid_request', 'Choose one valid inventory location without a legacy bucket.', 400 );
                $selection['locationId'] = $item['locationId'];
            } else {
                if ( ! in_array( $item['bucket'] ?? '', array( 'real', 'fake' ), true ) ) self::error( 'bucket_required', 'Choose Real or Fake stock for every product.', 400 );
                $selection['bucket'] = $item['bucket'];
            }
            $result[$id] = array_merge( array( 'productId' => $id, 'quantity' => self::integer( $item['quantity'] ?? null ) ), $selection );
        }
        ksort( $result, SORT_STRING );
        return array_values( $result );
    }

    private static function product( $product, $controller ) {
        $stock = $controller->product_payload( $product );
        $type = $product->get_type();
        $reason = '';
        if ( ! in_array( $type, array( 'simple', 'variation' ), true ) || $product->is_virtual() || $product->is_downloadable() || $product->get_meta( '_opentin_bundle_id', true ) ) $reason = 'Only individual physical simple products and stock-managed variations are supported; bundle plans need their own order contract.';
        elseif ( has_term( 'wholesale', 'product_cat', $product->is_type( 'variation' ) ? $product->get_parent_id() : $product->get_id() ) ) $reason = 'Wholesale products require the website wholesale order workflow; Minute Book currently supports retail sales only.';
        elseif ( 'publish' !== $product->get_status() || ! $product->is_purchasable() ) $reason = 'This product is not currently purchasable.';
        elseif ( empty( $stock['initialized'] ) || empty( $stock['bucketConsistent'] ) ) $reason = 'An opening count and consistent inventory buckets are required.';
        $price = 0;
        try { $price = self::money( $product->get_price() ); } catch ( OpenTin_MB_Error $error ) { $reason = $error->getMessage(); }
        if ( ! $price ) $reason = 'A positive WooCommerce price is required.';
        $categories = wp_get_post_terms( $product->is_type( 'variation' ) ? $product->get_parent_id() : $product->get_id(), 'product_cat', array( 'fields' => 'names' ) );
        return array(
            'id' => (string) $product->get_id(), 'name' => wp_specialchars_decode( $product->get_name(), ENT_QUOTES ), 'sku' => (string) $product->get_sku(),
            'priceCents' => $price, 'stock' => max( 0, (int) ( $stock['availableQuantity'] ?? 0 ) ), 'category' => ! is_wp_error( $categories ) && $categories ? (string) $categories[0] : 'Products',
            'stockOwnerId' => (string) ( $stock['managedProductId'] ?? 0 ), 'bucketInitialized' => ! empty( $stock['initialized'] ), 'type' => $type,
            'realAvailable' => max( 0, (int) ( $stock['realAvailableQuantity'] ?? 0 ) ), 'fakeAvailable' => max( 0, (int) ( $stock['fakeAvailableQuantity'] ?? 0 ) ),
            'supported' => '' === $reason, 'disabledReason' => $reason, 'selectionMode' => $stock['selectionMode'] ?? 'bucket', 'locations' => $stock['locations'] ?? array(),
        );
    }

    public static function catalogue( $request ) {
        $page = $request->get_param( 'page' ) ?? 1;
        $per_page = $request->get_param( 'per_page' ) ?? 100;
        if ( ! preg_match( '/^[1-9]\d{0,4}$/D', (string) $page ) || ! preg_match( '/^[1-9]\d{0,2}$/D', (string) $per_page ) || (int) $per_page > 100 ) self::error( 'invalid_request', 'Use a positive page and a page size up to 100.', 400 );
        $controller = self::controller();
        $query = wc_get_products( array( 'status' => 'publish', 'type' => array_unique( array_merge( array_keys( wc_get_product_types() ), array( 'variation' ) ) ), 'limit' => (int) $per_page, 'page' => (int) $page, 'paginate' => true, 'orderby' => 'ID', 'order' => 'ASC' ) );
        $controller->preload_bucket_states( array_map( static function ( $product ) { return $product->get_stock_managed_by_id(); }, $query->products ) );
        return array( 'products' => array_map( static function ( $product ) use ( $controller ) { return self::product( $product, $controller ); }, $query->products ), 'totalPages' => max( 1, (int) ceil( $query->total / (int) $per_page ) ), 'total' => (int) $query->total, 'page' => (int) $page, 'perPage' => (int) $per_page, 'currency' => get_woocommerce_currency(), 'asOf' => gmdate( DATE_ATOM ) );
    }

    public static function receiving_reference( $request ) {
        global $wpdb;
        $id = (string) $request->get_param( 'id' );
        if ( ! preg_match( '/^[1-9][0-9]{0,14}$/D', $id ) ) self::error( 'invalid_request', 'Use a valid receiving ID.', 400 );
        if ( ! OpenTin_MB_OS_Inventory::available() ) self::error( 'not_ready', 'Inventory receiving references are unavailable.' );
        $store = new \OpenTin\InventoryOS\Store();
        $row = $wpdb->get_row( $wpdb->prepare( "SELECT * FROM {$store->table('documents')} WHERE id=%d AND document_type IN ('receive_direct','receive_bulk','receive_scanner','purchase_order_receipt') AND status='posted' AND reversed_at IS NULL", (int) $id ), ARRAY_A );
        if ( $wpdb->last_error ) self::error( 'needs_attention', 'The receiving reference could not be read.' );
        if ( ! $row ) self::error( 'not_found', 'A posted receiving record was not found.', 404 );
        if ( 'CAD' !== get_woocommerce_currency() ) self::error( 'not_ready', 'Receiving expense references require a CAD store.' );
        $reference = array( 'id' => (string) $row['id'], 'number' => (string) $row['document_number'], 'supplier' => (string) $row['supplier'], 'currency' => 'CAD', 'receivedAt' => str_replace( ' ', 'T', $row['posted_at'] ?: $row['created_at'] ) . 'Z' );
        $cost = $wpdb->get_row( $wpdb->prepare( "SELECT COUNT(*) line_count,SUM(CASE WHEN unit_cost IS NULL THEN 1 ELSE 0 END) missing_cost,SUM(quantity*unit_cost) total_cost FROM {$store->table('document_lines')} WHERE document_id=%d", (int) $id ), ARRAY_A );
        if ( $wpdb->last_error ) self::error( 'needs_attention', 'The receiving costs could not be read.' );
        // A receiving valuation is only a suggestion; it never proves an expense was paid.
        if ( $cost && (int) $cost['line_count'] > 0 && 0 === (int) $cost['missing_cost'] && is_numeric( $cost['total_cost'] ) && (float) $cost['total_cost'] > 0 ) $reference['amountCents'] = self::money( $cost['total_cost'] );
        return array( 'reference' => $reference );
    }

    private static function address() {
        return array( 'country' => WC()->countries->get_base_country(), 'state' => WC()->countries->get_base_state(), 'postcode' => WC()->countries->get_base_postcode(), 'city' => WC()->countries->get_base_city() );
    }

    private static function build_quote( $items ) {
        self::ready();
        // Native Woo tax/rounding logic without saving an order or any of its unsaved items.
        $order = new class extends WC_Order { public function save() { return 0; } };
        $order->set_currency( 'CAD' );
        $order->set_created_via( 'opentin-minute-book' );
        $order->set_customer_id( 0 );
        $order->update_meta_data( '_opentin_sales_channel', 'retail' );
        $order->set_address( self::address(), 'billing' );
        $order->set_address( self::address(), 'shipping' );
        $order->set_prices_include_tax( wc_prices_include_tax() );
        $controller = self::controller();
        $lines = array();
        $stock_required = array();
        foreach ( $items as $input ) {
            $product = wc_get_product( (int) $input['productId'] );
            if ( ! $product ) self::error( 'unsupported_product', 'A selected product no longer exists.' );
            $view = self::product( $product, $controller );
            if ( ! $view['supported'] ) self::error( 'unsupported_product', $view['disabledReason'] );
            if ( 'location' === $view['selectionMode'] ) {
                $location = null; foreach ( $view['locations'] as $candidate ) { if ( $candidate['id'] === ( $input['locationId'] ?? null ) ) $location = $candidate; }
                if ( ! $location || isset( $input['bucket'] ) ) self::error( 'location_required', 'Choose the inventory location returned by the current catalogue.', 400 );
                $selection_id = 'location:' . $location['id']; $available = $location['available'];
            } else {
                if ( ! isset( $input['bucket'] ) || isset( $input['locationId'] ) ) self::error( 'bucket_required', 'The current inventory authority requires a Real/Fake choice.', 400 );
                $selection_id = 'bucket:' . $input['bucket']; $available = $view[$input['bucket'] . 'Available'];
            }
            $stock_key = $view['stockOwnerId'] . ':' . $selection_id;
            $stock_required[$stock_key] = ( $stock_required[$stock_key] ?? 0 ) + $input['quantity'];
            if ( $stock_required[$stock_key] > $available ) self::error( 'stock_shortage', 'There is not enough available stock in the selected inventory source.' );
            $line = new WC_Order_Item_Product();
            $line->set_product( $product );
            $line->set_quantity( $input['quantity'] );
            $subtotal = wc_get_price_excluding_tax( $product, array( 'qty' => $input['quantity'], 'order' => $order ) );
            $line->set_subtotal( $subtotal );
            $line->set_total( $subtotal );
            $order->add_item( $line );
            $lines[] = array( 'input' => $input, 'view' => $view, 'line' => $line );
        }
        $order->calculate_totals( true );
        $result = array( 'currency' => 'CAD', 'subtotalCents' => self::money( $order->get_subtotal() ), 'taxCents' => self::money( $order->get_total_tax() ), 'totalCents' => self::money( $order->get_total() ), 'taxBasis' => 'store_base_address', 'items' => array() );
        if ( $result['totalCents'] < 1 ) self::error( 'unsupported_product', 'A positive order total is required.' );
        $tax_detail = array();
        foreach ( $lines as $record ) {
            $line = $record['line']; $view = $record['view'];
            $subtotal = self::money( $line->get_subtotal() ); $tax = self::money( $line->get_total_tax() );
            $result['items'][] = array_merge( $record['input'], array( 'name' => $view['name'], 'sku' => $view['sku'], 'stockOwnerId' => $view['stockOwnerId'], 'unitPriceCents' => $view['priceCents'], 'lineSubtotalCents' => $subtotal, 'lineTaxCents' => $tax, 'lineTotalCents' => $subtotal + $tax ) );
            $tax_detail[] = array( 'subtotal' => $line->get_subtotal(), 'taxes' => $line->get_taxes(), 'taxClass' => $line->get_tax_class() );
        }
        $result['roundingAdjustmentCents'] = $result['totalCents'] - array_sum( array_column( $result['items'], 'lineTotalCents' ) );
        if ( $result['subtotalCents'] + $result['taxCents'] !== $result['totalCents'] || abs( $result['roundingAdjustmentCents'] ) > count( $result['items'] ) ) self::error( 'not_ready', 'The store tax calculation is outside the supported quote contract.' );
        $result['quoteFingerprint'] = hash_hmac( 'sha256', wp_json_encode( array( 'quote' => $result, 'address' => self::address(), 'taxes' => $tax_detail, 'pricesIncludeTax' => wc_prices_include_tax() ) ), wp_salt( 'auth' ) );
        return $result;
    }

    public static function quote( $request ) {
        $data = $request->get_json_params(); self::fields( $data, array( 'items' ) );
        $quote = self::build_quote( self::items( $data['items'] ?? null ) );
        set_transient( 'opentin_mb_q_' . get_current_user_id() . '_' . $quote['quoteFingerprint'], true, 300 );
        return array_merge( $quote, array( 'expiresAt' => gmdate( DATE_ATOM, time() + 300 ), 'asOf' => gmdate( DATE_ATOM ) ) );
    }

    private static function table() { global $wpdb; return $wpdb->prefix . self::TABLE; }

    private static function row( $sale_id ) {
        global $wpdb;
        $row = $wpdb->get_row( $wpdb->prepare( 'SELECT * FROM ' . self::table() . ' WHERE sale_id = %s', $sale_id ), ARRAY_A );
        if ( $wpdb->last_error ) self::error( 'needs_attention', 'The sale journal could not be read. Do not recreate the sale.' );
        return $row;
    }

    private static function order_row( $order_id ) {
        global $wpdb;
        if ( ! $order_id ) return null;
        $row = $wpdb->get_row( $wpdb->prepare( 'SELECT * FROM ' . self::table() . ' WHERE order_id = %d', $order_id ), ARRAY_A );
        if ( $wpdb->last_error ) self::error( 'needs_attention', 'The sale journal could not be read. Stop order work until it is available.' );
        return $row;
    }

    private static function update( $sale_id, $values ) {
        global $wpdb;
        if ( false === $wpdb->update( self::table(), $values, array( 'sale_id' => $sale_id ) ) ) self::error( 'needs_attention', 'The sale journal could not be saved. Reconcile this sale before retrying.' );
    }

    private static function lock( $name, $operation ) {
        global $wpdb;
        if ( '1' !== (string) $wpdb->get_var( $wpdb->prepare( 'SELECT GET_LOCK(%s, 5)', $name ) ) ) self::error( 'sale_busy', 'This sale is already being processed. Retry the same sale ID.' );
        try { return $operation(); }
        finally { $wpdb->get_var( $wpdb->prepare( 'SELECT RELEASE_LOCK(%s)', $name ) ); }
    }

    private static function own( $row ) {
        if ( (int) $row['owner_id'] !== get_current_user_id() && ! current_user_can( 'manage_options' ) ) self::error( 'forbidden', 'This sale belongs to another operator.', 403 );
    }

    private static function sale_input( $data ) {
        self::fields( $data, array( 'saleId', 'items', 'method', 'quoteFingerprint', 'cashReceivedCents', 'reference' ) );
        if ( ! in_array( $data['method'] ?? '', array( 'card', 'cash', 'etransfer' ), true ) ) self::error( 'invalid_request', 'Choose card, cash or e-transfer.', 400 );
        if ( ! is_string( $data['quoteFingerprint'] ?? null ) || ! preg_match( '/^[a-f0-9]{64}$/D', $data['quoteFingerprint'] ) ) self::error( 'invalid_request', 'Request a current quote first.', 400 );
        $reference = $data['reference'] ?? '';
        if ( ! is_string( $reference ) || strlen( $reference ) > 120 || preg_match( '/[\x00-\x1f\x7f]/', $reference ) ) self::error( 'invalid_request', 'Use a payment reference up to 120 characters.', 400 );
        $input = array( 'saleId' => self::uuid( $data['saleId'] ?? null ), 'items' => self::items( $data['items'] ?? null ), 'method' => $data['method'], 'quoteFingerprint' => $data['quoteFingerprint'], 'reference' => trim( $reference ) );
        if ( 'etransfer' === $input['method'] && '' === $input['reference'] ) self::error( 'invalid_request', 'Record the confirmed e-transfer reference.', 400 );
        if ( 'cash' === $input['method'] ) $input['cashReceivedCents'] = self::integer( $data['cashReceivedCents'] ?? null, 100000000 );
        elseif ( isset( $data['cashReceivedCents'] ) ) self::error( 'invalid_request', 'Cash received is only valid for a cash sale.', 400 );
        return $input;
    }

    public static function sale( $request ) {
        $input = self::sale_input( $request->get_json_params() );
        return self::lock( 'opentin_mb_' . $input['saleId'], static function () use ( $input ) {
            global $wpdb;
            $hash = hash( 'sha256', wp_json_encode( $input ) );
            $row = self::row( $input['saleId'] );
            if ( $row ) {
                self::own( $row );
                if ( ! hash_equals( $row['request_hash'], $hash ) ) self::error( 'sale_conflict', 'This sale ID already belongs to different details. Reconcile the original sale.' );
                $order = self::resolve_order( $row );
            } else {
                self::assert_no_orphan( $input['saleId'] );
                self::ready();
                $payments = self::status()['wooPayments'];
                if ( 'card' === $input['method'] && ( ! $payments['enabled'] || ( $payments['testMode'] && ! self::test_environment( self::environment() ) ) ) ) self::error( 'not_ready', 'Live card sales require enabled live WooPayments. Test card orders require an explicit staging, development or local WordPress environment.' );
                if ( ! get_transient( 'opentin_mb_q_' . get_current_user_id() . '_' . $input['quoteFingerprint'] ) ) self::error( 'quote_expired', 'The quote expired. Request a new quote before creating the sale.' );
                $quote = self::build_quote( $input['items'] );
                if ( ! hash_equals( $quote['quoteFingerprint'], $input['quoteFingerprint'] ) ) self::error( 'quote_changed', 'The WooCommerce price or tax changed. Review a new quote.' );
                if ( 'cash' === $input['method'] && $input['cashReceivedCents'] < $quote['totalCents'] ) self::error( 'invalid_request', 'Cash received must cover the quoted total.', 400 );
                // Freeze environment and gateway mode before any Woo write or later global mode switch.
                $quote['_bridgePaymentMode'] = 'card' === $input['method'] ? ( $payments['testMode'] ? 'test' : 'prod' ) : '';
                $quote['_bridgeEnvironment'] = self::environment();
                $quote['_inventoryAuthority'] = self::status()['inventory']['authority'];
                // Durable claim precedes every Woo write. An uncertain claim never creates another order.
                $inserted = $wpdb->insert( self::table(), array( 'sale_id' => $input['saleId'], 'request_hash' => $hash, 'request_json' => wp_json_encode( $input ), 'quote_json' => wp_json_encode( $quote ), 'order_id' => 0, 'owner_id' => get_current_user_id(), 'manifest' => '', 'last_error' => '', 'created_at' => current_time( 'mysql', true ) ) );
                if ( false === $inserted ) self::error( 'needs_attention', 'The sale claim could not be confirmed. Reconcile this sale ID.' );
                $row = self::row( $input['saleId'] );
                try { $order = self::create_order( $row, $input ); }
                catch ( Throwable $error ) {
                    self::update( $input['saleId'], array( 'last_error' => 'Order creation was interrupted. Review the existing sale claim and tagged Woo order.' ) );
                    self::error( 'needs_attention', 'Order creation could not be verified. Reconcile this sale ID; do not create a replacement.' );
                }
            }
            $row = self::row( $input['saleId'] );
            self::assert_immutable( $row, $order );
            $refunds = self::refund_evidence( $order );
            if ( in_array( $order->get_status(), array( 'cancelled', 'failed', 'refunded' ), true ) || $refunds['refundedCents'] > 0 ) return self::sale_view( $row, $order );
            try {
                if ( 'unallocated' === self::workflow( $order, $row ) ) self::inventory_action( 'allocate_order', $order, $row );
                $order = wc_get_order( $order->get_id() );
                if ( ! in_array( self::workflow( $order, $row ), array( 'reserved', 'picked', 'completed' ), true ) ) self::error( 'inventory_failure', 'The order exists, but its reservation cannot be verified.' );
                if ( 'card' !== $input['method'] && 'paid' !== self::payment_state( $row, $order ) ) {
                    if ( 'reserved' !== self::workflow( $order, $row ) ) self::error( 'inventory_failure', 'Reserve this sale before recording its payment.' );
                    $order->update_meta_data( '_opentin_mb_payment_recorded', $input['method'] );
                    $order->save();
                    $order->payment_complete( 'MB-' . strtoupper( $input['method'] ) . '-' . $input['saleId'] );
                    $order = wc_get_order( $order->get_id() );
                    if ( 'paid' !== self::payment_state( $row, $order ) ) self::error( 'needs_attention', 'The recorded payment state could not be confirmed.' );
                }
            } catch ( Throwable $error ) {
                self::update( $input['saleId'], array( 'last_error' => 'The order exists, but reservation or payment recording requires reconciliation.' ) );
                self::error( 'inventory_failure', 'The order exists. Reconcile its reservation and payment before retrying this sale.' );
            }
            self::update( $input['saleId'], array( 'last_error' => '' ) );
            return self::sale_view( self::row( $input['saleId'] ), $order );
        } );
    }

    private static function create_order( $row, $input ) {
        self::$creating_sale = $row['sale_id'];
        try {
            $order = new WC_Order();
            $order->set_status( 'pending' );
            $order->set_currency( 'CAD' );
            $order->set_created_via( 'opentin-minute-book' );
            $order->set_customer_id( 0 );
            $order->set_address( self::address(), 'billing' );
            $order->set_address( self::address(), 'shipping' );
            $order->set_prices_include_tax( wc_prices_include_tax() );
            $order->set_payment_method( 'card' === $input['method'] ? 'woocommerce_payments' : 'opentin_mb_' . $input['method'] );
            $order->set_payment_method_title( 'card' === $input['method'] ? 'WooPayments' : ( 'cash' === $input['method'] ? 'Cash · Minute Book' : 'Confirmed e-transfer · Minute Book' ) );
            $order->update_meta_data( self::SALE_META, $row['sale_id'] );
            $order->update_meta_data( '_opentin_sales_channel', 'retail' );
            $quote = json_decode( $row['quote_json'], true );
            $order->update_meta_data( '_opentin_mb_payment_mode', $quote['_bridgePaymentMode'] );
            $order->update_meta_data( '_opentin_mb_environment', $quote['_bridgeEnvironment'] );
            if ( isset( $quote['_inventoryAuthority'] ) ) $order->update_meta_data( '_opentin_mb_inventory_authority', $quote['_inventoryAuthority'] );
            foreach ( $input['items'] as $input_line ) {
                $product = wc_get_product( (int) $input_line['productId'] );
                if ( ! $product ) self::error( 'needs_attention', 'A product disappeared during order creation.' );
                $item = new WC_Order_Item_Product();
                $item->set_product( $product );
                $item->set_quantity( $input_line['quantity'] );
                $subtotal = wc_get_price_excluding_tax( $product, array( 'qty' => $input_line['quantity'], 'order' => $order ) );
                $item->set_subtotal( $subtotal ); $item->set_total( $subtotal );
                if ( isset( $input_line['locationId'] ) ) $item->update_meta_data( '_opentin_mb_location_id', $input_line['locationId'] );
                else $item->update_meta_data( '_opentin_mb_bucket', $input_line['bucket'] );
                $order->add_item( $item );
            }
            $order->calculate_totals( true );
            $order->save();
            self::update( $row['sale_id'], array( 'order_id' => $order->get_id() ) );
            self::seal( $row, $order );
            return $order;
        } finally { self::$creating_sale = ''; }
    }

    private static function resolve_order( $row ) {
        if ( $row['order_id'] ) {
            $order = wc_get_order( (int) $row['order_id'] );
            if ( ! $order ) self::error( 'needs_attention', 'The mapped WooCommerce order is missing. Do not recreate the sale.' );
        } else {
            $orders = wc_get_orders( array( 'limit' => 2, 'type' => 'shop_order', 'status' => array_keys( wc_get_order_statuses() ), 'meta_query' => array( array( 'key' => self::SALE_META, 'value' => $row['sale_id'], 'compare' => '=' ) ) ) );
            if ( 1 !== count( $orders ) ) self::error( 'needs_attention', 'An earlier order creation is ambiguous. Manual reconciliation is required before continuing.' );
            $order = $orders[0];
            self::update( $row['sale_id'], array( 'order_id' => $order->get_id() ) );
        }
        if ( ! $row['manifest'] ) self::seal( $row, $order );
        return $order;
    }

    private static function assert_no_orphan( $sale_id ) {
        global $wpdb;
        $orders = wc_get_orders( array( 'limit' => 1, 'type' => 'shop_order', 'status' => array_keys( wc_get_order_statuses() ), 'meta_query' => array( array( 'key' => self::SALE_META, 'value' => $sale_id, 'compare' => '=' ) ) ) );
        if ( $wpdb->last_error ) self::error( 'needs_attention', 'WooCommerce order lookup could not be verified. Do not recreate the sale.' );
        if ( $orders ) self::error( 'needs_attention', 'A tagged Woo order exists without its sale journal. Restore the journal before continuing.' );
    }

    private static function decimal_taxes( $taxes ) {
        foreach ( $taxes as &$rates ) {
            if ( ! is_array( $rates ) ) self::error( 'immutable_conflict', 'The order tax data is invalid.' );
            foreach ( $rates as &$amount ) $amount = wc_format_decimal( $amount, 6 );
            unset( $amount ); ksort( $rates );
        }
        unset( $rates ); ksort( $taxes ); return $taxes;
    }

    private static function tax_manifest( $item ) {
        return array( 'rate' => (int) $item->get_rate_id(), 'tax' => wc_format_decimal( $item->get_tax_total(), 6 ), 'shippingTax' => wc_format_decimal( $item->get_shipping_tax_total(), 6 ) );
    }

    private static function line_manifest( $item ) {
        $product = $item->get_product();
        $quantity = $item->get_quantity();
        if ( ! is_numeric( $quantity ) || (float) $quantity !== (float) (int) $quantity || $quantity < 1 || $quantity > 1000 ) self::error( 'immutable_conflict', 'The original whole-number order quantity changed.' );
        $selector = $item->get_meta( '_opentin_mb_location_id', true );
        $result = array( 'itemId' => (int) $item->get_id(), 'productId' => (string) ( $item->get_variation_id() ?: $item->get_product_id() ), 'stockOwnerId' => $product ? (string) $product->get_stock_managed_by_id() : '', 'quantity' => (int) $quantity, 'bucket' => (string) $item->get_meta( '_opentin_mb_bucket', true ), 'subtotalCents' => self::money( $item->get_subtotal() ), 'totalCents' => self::money( $item->get_total() ), 'taxCents' => self::money( $item->get_total_tax() ), 'taxes' => self::decimal_taxes( $item->get_taxes() ) );
        if ( '' !== (string) $selector ) { unset( $result['bucket'] ); $result['locationId'] = (string) $selector; }
        return $result;
    }

    private static function capture( $order ) {
        $lines = array();
        foreach ( $order->get_items( 'line_item' ) as $item ) $lines[(int) $item->get_id()] = self::line_manifest( $item );
        ksort( $lines );
        $taxes = array();
        foreach ( $order->get_items( 'tax' ) as $item ) $taxes[(int) $item->get_id()] = self::tax_manifest( $item );
        ksort( $taxes );
        return array( 'saleId' => (string) $order->get_meta( self::SALE_META, true ), 'createdVia' => $order->get_created_via(), 'paymentMode' => (string) $order->get_meta( '_opentin_mb_payment_mode', true ), 'environment' => (string) $order->get_meta( '_opentin_mb_environment', true ), 'currency' => $order->get_currency(), 'totalCents' => self::money( $order->get_total() ), 'subtotalCents' => self::money( $order->get_subtotal() ), 'taxCents' => self::money( $order->get_total_tax() ), 'shippingCents' => self::money( $order->get_shipping_total() ), 'discountCents' => self::money( $order->get_discount_total() ), 'extraLines' => count( $order->get_items( array( 'fee', 'shipping', 'coupon' ) ) ), 'lines' => $lines, 'taxes' => $taxes );
    }

    private static function seal( $row, $order ) {
        $manifest = self::capture( $order );
        $quote = json_decode( $row['quote_json'], true );
        $expected = array(); foreach ( $quote['items'] as $item ) $expected[$item['productId']] = $item;
        $valid = $manifest['saleId'] === $row['sale_id'] && 'opentin-minute-book' === $manifest['createdVia'] && 'CAD' === $manifest['currency'] && $manifest['totalCents'] === $quote['totalCents'] && $manifest['subtotalCents'] === $quote['subtotalCents'] && $manifest['taxCents'] === $quote['taxCents'] && 0 === $manifest['shippingCents'] && 0 === $manifest['discountCents'] && 0 === $manifest['extraLines'] && count( $manifest['lines'] ) === count( $expected );
        $valid = $valid && $manifest['paymentMode'] === $quote['_bridgePaymentMode'] && $manifest['environment'] === $quote['_bridgeEnvironment'];
        foreach ( $manifest['lines'] as $line ) {
            $item = $expected[$line['productId']] ?? null;
            $valid = $valid && $item && $item['quantity'] === $line['quantity'] && $item['stockOwnerId'] === $line['stockOwnerId'] && ( $item['bucket'] ?? null ) === ( $line['bucket'] ?? null ) && ( $item['locationId'] ?? null ) === ( $line['locationId'] ?? null ) && $item['lineSubtotalCents'] === $line['subtotalCents'] && $item['lineSubtotalCents'] === $line['totalCents'] && $item['lineTaxCents'] === $line['taxCents'];
            unset( $expected[$line['productId']] );
        }
        if ( ! $valid || $expected ) self::error( 'needs_attention', 'The created order does not match the accepted quote. Do not pay or fulfill it.' );
        self::update( $row['sale_id'], array( 'manifest' => wp_json_encode( $manifest ) ) );
    }

    private static function assert_immutable( $row, $order ) {
        $saved = json_decode( $row['manifest'] ?: 'null', true );
        if ( ! $saved || $saved !== self::capture( $order ) ) self::error( 'immutable_conflict', 'This order changed after its quote was sealed. Reconcile it before payment or handoff.' );
    }

    private static function allocations( $row ) {
        $manifest = json_decode( $row['manifest'], true ); $result = array();
        foreach ( $manifest['lines'] as $line ) $result[] = array( 'itemId' => $line['itemId'], 'productId' => (int) $line['productId'], 'managedProductId' => (int) $line['stockOwnerId'], 'realQuantity' => 'real' === $line['bucket'] ? $line['quantity'] : 0, 'fakeQuantity' => 'fake' === $line['bucket'] ? $line['quantity'] : 0 );
        return $result;
    }

    private static function matches_allocations( $actual, $row ) {
        if ( ! is_array( $actual ) ) return false;
        $normalized = array();
        foreach ( $actual as $line ) {
            if ( ! is_array( $line ) || ! isset( $line['itemId'], $line['productId'], $line['managedProductId'], $line['realQuantity'], $line['fakeQuantity'] ) ) return false;
            $id = (int) $line['itemId']; if ( isset( $normalized[$id] ) ) return false;
            $normalized[$id] = array_map( 'intval', array_intersect_key( $line, array_flip( array( 'itemId', 'productId', 'managedProductId', 'realQuantity', 'fakeQuantity' ) ) ) );
            ksort( $normalized[$id] );
        }
        $expected = array(); foreach ( self::allocations( $row ) as $line ) { $expected[$line['itemId']] = $line; ksort( $expected[$line['itemId']] ); }
        ksort( $normalized ); ksort( $expected ); return $normalized === $expected;
    }

    private static function workflow( $order, $row ) {
        $manifest = json_decode( $row['manifest'], true );
        $first = reset( $manifest['lines'] );
        if ( isset( $first['locationId'] ) ) return OpenTin_MB_OS_Inventory::available() ? ( new OpenTin_MB_OS_Inventory() )->workflow( $order, $manifest ) : 'needs_attention';
        $reservation = $order->get_meta( '_opentin_inventory_reservation', true );
        $picked = $order->get_meta( '_opentin_inventory_bucket_allocation', true );
        $pick_key = $order->get_meta( '_opentin_inventory_allocation_event', true );
        $complete_key = $order->get_meta( '_opentin_inventory_completed_event', true );
        $pick_valid = $pick_key && ! $reservation && $pick_key === ( $picked['eventKey'] ?? null ) && self::matches_allocations( $picked['lines'] ?? null, $row ) && self::applied_audit( $pick_key, 'pick_order', $order, $row );
        // A later refund/cancellation does not erase an audited handoff or prove a physical return.
        if ( $complete_key ) return in_array( $order->get_status(), array( 'completed', 'refunded', 'cancelled', 'failed' ), true ) && $pick_valid && self::applied_audit( $complete_key, 'complete_order', $order, $row ) ? 'completed' : 'needs_attention';
        if ( $pick_key ) return $pick_valid ? 'picked' : 'needs_attention';
        if ( $reservation ) return self::matches_allocations( $reservation['lines'] ?? null, $row ) && self::applied_audit( $reservation['eventKey'] ?? '', 'allocate_order', $order, $row ) ? 'reserved' : 'needs_attention';
        return 'completed' === $order->get_status() ? 'needs_attention' : 'unallocated';
    }

    private static function applied_audit( $event_key, $action, $order, $row ) {
        global $wpdb;
        if ( ! is_string( $event_key ) || ! preg_match( '/^[a-f0-9]{64}$/D', $event_key ) || ! defined( self::CONTROLLER . '::AUDIT_TABLE' ) ) return false;
        $table = $wpdb->prefix . constant( self::CONTROLLER . '::AUDIT_TABLE' );
        $event = $wpdb->get_row( $wpdb->prepare( "SELECT * FROM {$table} WHERE event_key = %s LIMIT 1", $event_key ), ARRAY_A );
        if ( $wpdb->last_error || ! $event || 'order' !== $event['entity_type'] || (int) $event['entity_id'] !== $order->get_id() || $action . '_applied' !== $event['action_name'] ) return false;
        $after = json_decode( $event['new_value'], true );
        if ( ! is_array( $after ) || (int) ( $after['orderId'] ?? 0 ) !== $order->get_id() ) return false;
        if ( 'complete_order' === $action ) return 'completed' === ( $after['orderStatus'] ?? null ) && false === ( $after['stockChanged'] ?? null );
        return self::matches_allocations( $after['lines'] ?? null, $row ) && ( 'pick_order' !== $action || empty( $after['remainingLines'] ) );
    }

    private static function payment_verified( $row, $order ) {
        $input = json_decode( $row['request_json'], true );
        $frozen_mode = (string) $order->get_meta( '_opentin_mb_payment_mode', true );
        $mode_verified = $frozen_mode === $order->get_meta( '_wcpay_mode', true ) && ( 'prod' === $frozen_mode || ( 'test' === $frozen_mode && self::test_environment( $order->get_meta( '_opentin_mb_environment', true ) ) && self::test_environment( self::environment() ) ) );
        $proof = 'card' === $input['method'] ? self::card_payment_verified( $order ) && $mode_verified : $input['method'] === $order->get_meta( '_opentin_mb_payment_recorded', true );
        return (bool) $order->get_date_paid() && $proof;
    }

    private static function card_payment_verified( $order ) {
        if ( OpenTin_MB_External_Checkout::is_external( $order ) ) return false;
        $intent_id = (string) $order->get_meta( '_intent_id', true );
        return 'woocommerce_payments' === $order->get_payment_method() && '' !== $intent_id && $intent_id === $order->get_transaction_id() && 'succeeded' === $order->get_meta( '_intention_status', true ) && 'cad' === strtolower( (string) $order->get_meta( '_wcpay_intent_currency', true ) );
    }

    /** Source identity is a sealed bridge journal association, never client-supplied metadata alone. */
    public static function financial_payment_evidence( $order ) {
        if ( ! ( $order instanceof WC_Order ) || ! $order->get_date_paid() || 'CAD' !== $order->get_currency() ) return null;
        $row = self::order_row( $order->get_id() );
        $sale_id = (string) $order->get_meta( self::SALE_META, true );
        $source = array( 'method' => 'card', 'channel' => 'website', 'sourceSaleId' => null );
        if ( $row || $sale_id || 'opentin-minute-book' === $order->get_created_via() ) {
            if ( ! $row || ! $sale_id || $sale_id !== $row['sale_id'] || 'opentin-minute-book' !== $order->get_created_via() ) self::error( 'financial_source_conflict', 'The financial source does not match the sealed Minute Book journal.' );
            self::assert_immutable( $row, $order );
            $input = json_decode( $row['request_json'], true );
            if ( ! in_array( $input['method'] ?? '', array( 'card', 'cash', 'etransfer' ), true ) || ! self::payment_verified( $row, $order ) ) return null;
            $source = array( 'method' => $input['method'], 'channel' => 'minute_book', 'sourceSaleId' => self::uuid( $sale_id ) );
        } elseif ( ! self::card_payment_verified( $order ) ) return null;
        // This accounting feed never mixes test gateway charges with live money.
        if ( 'card' === $source['method'] && 'prod' !== $order->get_meta( '_wcpay_mode', true ) ) return null;
        $amount = self::money( $order->get_total() );
        if ( ! $amount || abs( (float) $order->get_total() * 100 - $amount ) > 0.000001 ) self::error( 'financial_amount_invalid', 'The paid order amount must be a positive whole number of cents.' );
        return $source + array( 'amountCents' => $amount, 'currency' => 'CAD', 'paymentVerified' => true );
    }

    public static function financial_refund_evidence( $order ) { return self::refund_evidence( $order ); }

    public static function financial_events( $request ) { return OpenTin_MB_Financial_Events::feed( $request ); }

    private static function refund_evidence( $order ) {
        global $wpdb;
        $records = $order->get_refunds(); $refunds = array(); $seen = array(); $total = 0;
        if ( $wpdb->last_error ) self::error( 'financial_unavailable', 'The WooCommerce refund records could not be read. Retry this order.', 503 );
        if ( ! is_array( $records ) || count( $records ) > 1000 ) self::error( 'needs_attention', 'The WooCommerce refund records cannot be verified.' );
        foreach ( $records as $refund ) {
            if ( ! ( $refund instanceof WC_Order_Refund ) || $refund->get_parent_id() !== $order->get_id() || $refund->get_currency() !== $order->get_currency() ) self::error( 'needs_attention', 'A refund does not belong to this order and currency.' );
            $id = (string) $refund->get_id(); $date = $refund->get_date_created(); $raw = $refund->get_amount();
            if ( ! preg_match( '/^[1-9]\d{0,14}$/D', $id ) || $id === (string) $order->get_id() || isset( $seen[$id] ) || ! ( $date instanceof DateTimeInterface ) || ! is_numeric( $raw ) || ! is_finite( (float) $raw ) || (float) $raw < 0 ) self::error( 'needs_attention', 'The WooCommerce refund identity, date or amount is invalid.' );
            $seen[$id] = true;
            try { $amount = self::money( $raw ); } catch ( OpenTin_MB_Error $error ) { self::error( 'needs_attention', 'The WooCommerce refund amount is invalid.' ); }
            if ( abs( (float) $raw * 100 - $amount ) > 0.000001 ) self::error( 'needs_attention', 'The WooCommerce refund amount is not a whole number of cents.' );
            // Zero-value stock-only refunds do not move money and are not financial entries.
            if ( 0 === $amount ) continue;
            $total += $amount;
            if ( $total > self::money( $order->get_total() ) ) self::error( 'needs_attention', 'Refunds exceed the original sale amount.' );
            $reason = $refund->get_reason();
            if ( ! is_string( $reason ) ) self::error( 'needs_attention', 'The WooCommerce refund reason is invalid.' );
            $refunds[] = array( 'id' => $id, 'amountCents' => $amount, 'date' => $date->date( DATE_ATOM ), 'reason' => wp_html_excerpt( sanitize_textarea_field( $reason ), 500, '' ) );
        }
        $reported_raw = $order->get_total_refunded();
        try { $reported = self::money( $reported_raw ); } catch ( OpenTin_MB_Error $error ) { self::error( 'needs_attention', 'The WooCommerce refund total is invalid.' ); }
        if ( $reported !== $total || ! is_numeric( $reported_raw ) || ! is_finite( (float) $reported_raw ) || abs( (float) $reported_raw * 100 - $reported ) > 0.000001 ) self::error( 'needs_attention', 'Refund records do not match the WooCommerce refunded total.' );
        usort( $refunds, static function ( $a, $b ) { return strcmp( $a['date'], $b['date'] ) ?: ( (int) $a['id'] <=> (int) $b['id'] ); } );
        return array( 'refunds' => $refunds, 'refundedCents' => $total );
    }

    private static function payment_state( $row, $order, $refunds = null, $verified = null ) {
        $refunds = $refunds ?? self::refund_evidence( $order );
        $verified = $verified ?? self::payment_verified( $row, $order );
        if ( $refunds['refundedCents'] > 0 ) {
            if ( ! $verified || ( 'refunded' === $order->get_status() && $refunds['refundedCents'] !== self::money( $order->get_total() ) ) ) return 'needs_attention';
            return $refunds['refundedCents'] === self::money( $order->get_total() ) ? 'refunded' : 'partially_refunded';
        }
        if ( 'refunded' === $order->get_status() ) return 'needs_attention';
        if ( in_array( $order->get_status(), array( 'cancelled', 'failed' ), true ) ) return 'cancelled';
        if ( $order->is_paid() && $verified ) return 'paid';
        return $order->is_paid() || $verified ? 'needs_attention' : 'pending';
    }

    private static function sale_view( $row, $order ) {
        self::assert_immutable( $row, $order );
        $quote = json_decode( $row['quote_json'], true ); $input = json_decode( $row['request_json'], true );
        $refunds = self::refund_evidence( $order ); $verified = self::payment_verified( $row, $order );
        $payment = self::payment_state( $row, $order, $refunds, $verified ); $workflow = self::workflow( $order, $row );
        if ( in_array( $payment, array( 'cancelled', 'partially_refunded', 'refunded', 'needs_attention' ), true ) && 'reserved' === $workflow ) $workflow = 'needs_attention';
        return array_merge( array_intersect_key( $quote, array_flip( array( 'currency', 'subtotalCents', 'taxCents', 'totalCents', 'items', 'roundingAdjustmentCents' ) ) ), array(
            'saleId' => $row['sale_id'], 'orderId' => (string) $order->get_id(), 'orderNumber' => (string) $order->get_order_number(), 'method' => $input['method'], 'paymentStatus' => $payment, 'fulfillmentStatus' => $workflow,
            'paymentVerified' => $verified, 'refunds' => $refunds['refunds'], 'refundedCents' => $refunds['refundedCents'], 'orderAdminUrl' => $order->get_edit_order_url(),
            'paymentUrl' => 'card' === $input['method'] && 'pending' === $payment && 'reserved' === $workflow && $order->needs_payment() ? $order->get_checkout_payment_url() : null,
            'reference' => 'card' === $input['method'] ? $order->get_transaction_id() : $input['reference'], 'createdAt' => $order->get_date_created() ? $order->get_date_created()->date( DATE_ATOM ) : null,
            'lastError' => (string) $row['last_error'], 'cashReceivedCents' => $input['cashReceivedCents'] ?? null, 'changeCents' => 'cash' === $input['method'] ? $input['cashReceivedCents'] - $quote['totalCents'] : null,
        ) );
    }

    public static function get_sale( $request ) {
        $sale_id = self::uuid( $request->get_param( 'saleId' ) );
        return self::lock( 'opentin_mb_' . $sale_id, static function () use ( $sale_id ) {
            $row = self::row( $sale_id ); if ( ! $row ) { self::assert_no_orphan( $sale_id ); self::error( 'not_found', 'No sale claim or tagged order exists for this ID.', 404 ); }
            self::own( $row ); $order = self::resolve_order( $row );
            return self::sale_view( self::row( $sale_id ), $order );
        } );
    }

    private static function inventory_action( $action, $order, $row ) {
        if ( OpenTin_MB_External_Checkout::is_external( $order ) ) self::error( 'authority_changed', 'External orders use only the authenticated Inventory handoff.' );
        self::ready(); self::assert_immutable( $row, $order );
        $controller = self::controller();
        $manifest = json_decode( $row['manifest'], true ); $first = reset( $manifest['lines'] );
        if ( $controller instanceof OpenTin_MB_OS_Inventory ) {
            if ( ! isset( $first['locationId'] ) ) self::error( 'authority_changed', 'This sale belongs to the legacy stock authority. Reconcile it before cutover.' );
            $controller->action( $action, $order, $row ); return;
        }
        if ( isset( $first['locationId'] ) ) self::error( 'authority_changed', 'This sale belongs to the newer stock authority. Reconcile it before changing authority.' );
        $expected = array();
        foreach ( self::allocations( $row ) as $line ) {
            $id = $line['managedProductId']; if ( isset( $expected[$id] ) ) continue;
            $product = wc_get_product( $id ); if ( ! $product ) self::error( 'inventory_failure', 'The stock-owning product no longer exists.' );
            $state = $controller->product_payload( $product );
            $expected[$id] = array( 'productId' => $id, 'bucketInitialized' => ! empty( $state['initialized'] ), 'stockQuantity' => $state['stockQuantity'], 'realQuantity' => $state['realQuantity'], 'fakeQuantity' => $state['fakeQuantity'], 'realReservedQuantity' => $state['realReservedQuantity'], 'fakeReservedQuantity' => $state['fakeReservedQuantity'] );
        }
        $request = new WP_REST_Request( 'POST' );
        $request->set_param( 'id', $order->get_id() );
        $payload = array( 'idempotencyKey' => 'mb:' . $row['sale_id'] . ':' . $action, 'reason' => 'Minute Book sale ' . $row['sale_id'], 'expectedStatus' => $order->get_status() );
        if ( 'complete_order' !== $action ) {
            $payload['expectedProducts'] = array_values( $expected );
            $payload['pick_order' === $action ? 'picks' : 'allocations'] = array_map( static function ( $line ) { return array_intersect_key( $line, array_flip( array( 'itemId', 'realQuantity', 'fakeQuantity' ) ) ); }, self::allocations( $row ) );
        }
        $request->set_header( 'Content-Type', 'application/json' ); $request->set_body( wp_json_encode( $payload ) );
        $result = $controller->$action( $request );
        if ( is_wp_error( $result ) || ! ( $result instanceof WP_REST_Response ) || empty( $result->get_data()['success'] ) ) self::error( 'inventory_failure', 'Inventory could not verify this step. Reconcile the existing sale and its audit before retrying.' );
    }

    public static function complete( $request ) {
        $body = $request->get_json_params(); self::fields( $body ?? array(), array() );
        $sale_id = self::uuid( $request->get_param( 'saleId' ) );
        return self::lock( 'opentin_mb_' . $sale_id, static function () use ( $sale_id ) {
            $row = self::row( $sale_id ); if ( ! $row ) { self::assert_no_orphan( $sale_id ); self::error( 'not_found', 'No sale claim or tagged order exists for this ID.', 404 ); }
            self::own( $row ); $order = self::resolve_order( $row ); $row = self::row( $sale_id );
            self::ready(); self::assert_immutable( $row, $order );
            if ( 'paid' !== self::payment_state( $row, $order ) ) self::error( 'unpaid', 'Confirm the WooPayments payment or recorded cash/e-transfer before handing over stock.' );
            // Same MySQL connection; legacy methods acquire/release their own nested reference to this lock.
            $handoff = static function () use ( $row, $order ) {
                try {
                    foreach ( array( 'unallocated' => 'allocate_order', 'reserved' => 'pick_order', 'picked' => 'complete_order' ) as $stage => $action ) {
                        $order = wc_get_order( $order->get_id() ); self::assert_immutable( $row, $order );
                        if ( 'paid' !== self::payment_state( $row, $order ) ) self::error( 'unpaid', 'The payment changed before stock handoff.' );
                        if ( $stage === self::workflow( $order, $row ) ) self::inventory_action( $action, $order, $row );
                    }
                    $order = wc_get_order( $order->get_id() );
                    if ( 'completed' !== self::workflow( $order, $row ) ) self::error( 'inventory_failure', 'The inventory handoff needs review.' );
                    self::update( $row['sale_id'], array( 'last_error' => '' ) );
                    return self::sale_view( self::row( $row['sale_id'] ), $order );
                } catch ( Throwable $error ) {
                    self::update( $row['sale_id'], array( 'last_error' => 'Stock handoff was interrupted. Reconcile the stored order and inventory audit before retrying.' ) );
                    self::error( 'inventory_failure', 'Stock handoff could not be verified. Retry only this existing sale after reviewing its state.' );
                }
            };
            $controller = self::controller();
            return $controller instanceof OpenTin_MB_OS_Inventory ? $controller->lock( $handoff ) : self::lock( 'opentin_inv_' . absint( get_current_blog_id() ) . '_0', $handoff );
        } );
    }

    public static function guard_order_save( $order ) {
        $row = self::order_row( $order->get_id() );
        if ( $row && self::$creating_sale !== $row['sale_id'] ) self::assert_immutable( $row, $order );
    }

    public static function guard_item_save( $item ) {
        $row = self::order_row( $item->get_order_id() );
        if ( ! $row || self::$creating_sale === $row['sale_id'] ) return;
        $manifest = json_decode( $row['manifest'], true ); $id = (int) $item->get_id();
        if ( 'line_item' === $item->get_type() && isset( $manifest['lines'][$id] ) && $manifest['lines'][$id] === self::line_manifest( $item ) ) return;
        if ( 'tax' === $item->get_type() && isset( $manifest['taxes'][$id] ) && $manifest['taxes'][$id] === self::tax_manifest( $item ) ) return;
        self::error( 'immutable_conflict', 'Minute Book order lines are immutable. Reconcile or refund the original sale instead of editing its lines.' );
    }

    public static function guard_item_delete( $item_id ) {
        $row = self::order_row( wc_get_order_id_by_order_item_id( $item_id ) );
        if ( $row && self::$creating_sale !== $row['sale_id'] ) self::error( 'immutable_conflict', 'Minute Book order lines cannot be deleted.' );
    }

    public static function prevent_native_adjustment( $prevent, $item ) { return OpenTin_MB_External_Checkout::is_external( wc_get_order( $item->get_order_id() ) ) || self::order_row( $item->get_order_id() ) ? true : $prevent; }
    public static function editable( $editable, $order ) { return OpenTin_MB_External_Checkout::is_external( $order ) || self::order_row( $order->get_id() ) ? false : $editable; }

    public static function needs_payment( $needs_payment, $order ) {
        if ( OpenTin_MB_External_Checkout::is_external( $order ) ) return OpenTin_MB_External_Checkout::needs_payment( $needs_payment, $order );
        $row = self::order_row( $order->get_id() ); if ( ! $row || ! $needs_payment ) return $needs_payment;
        try {
            self::ready(); self::assert_immutable( $row, $order );
            $mode = (string) $order->get_meta( '_opentin_mb_payment_mode', true );
            $mode_allowed = ( self::status()['wooPayments']['testMode'] ? 'test' : 'prod' ) === $mode && ( 'prod' === $mode || ( self::test_environment( $order->get_meta( '_opentin_mb_environment', true ) ) && self::test_environment( self::environment() ) ) );
            return 'card' === json_decode( $row['request_json'], true )['method'] && ! self::payment_verified( $row, $order ) && self::refund_evidence( $order )['refundedCents'] === 0 && $mode_allowed && 'pending' === $order->get_status() && 'reserved' === self::workflow( $order, $row );
        } catch ( Throwable $error ) { return false; }
    }

    public static function payment_gateways( $gateways ) {
        if ( ! function_exists( 'is_checkout_pay_page' ) || ! is_checkout_pay_page() ) return $gateways;
        $row = self::order_row( absint( get_query_var( 'order-pay' ) ) );
        // Preserve all existing eligibility filters. Never resurrect an unavailable gateway.
        if ( OpenTin_MB_External_Checkout::is_external( wc_get_order( absint( get_query_var( 'order-pay' ) ) ) ) ) return OpenTin_MB_External_Checkout::needs_payment( true, wc_get_order( absint( get_query_var( 'order-pay' ) ) ) ) ? array_intersect_key( $gateways, array( 'woocommerce_payments' => true ) ) : array();
        return $row ? array_intersect_key( $gateways, array( 'woocommerce_payments' => true ) ) : $gateways;
    }
}

final class OpenTin_MB_Error extends RuntimeException {
    public $slug;
    public $http_status;
    public function __construct( $slug, $message, $status ) { parent::__construct( $message ); $this->slug = $slug; $this->http_status = $status; }
}

register_activation_hook( __FILE__, array( 'OpenTin_Minute_Book_Bridge', 'install' ) );
add_action( 'plugins_loaded', array( 'OpenTin_Minute_Book_Bridge', 'boot' ) );
