<?php
/** Offline bridge contract tests. These fakes never load WordPress or contact a store. */
namespace OpenTin\InventoryPreview {
    final class Stock_Controller {
        const AUDIT_TABLE = 'opentin_inventory_audit';
        public function preload_bucket_states( $ids ) {}
        public function product_payload( $product ) {
            $id = $product->get_stock_managed_by_id(); $s = $GLOBALS['stock'][$id];
            return array( 'managedProductId' => $id, 'initialized' => $s['initialized'], 'bucketConsistent' => true,
                'realQuantity' => $s['real'], 'fakeQuantity' => $s['fake'], 'realReservedQuantity' => $s['rr'], 'fakeReservedQuantity' => $s['fr'],
                'realAvailableQuantity' => $s['real'] - $s['rr'], 'fakeAvailableQuantity' => $s['fake'] - $s['fr'],
                'availableQuantity' => $s['real'] + $s['fake'] - $s['rr'] - $s['fr'], 'stockQuantity' => $s['real'] + $s['fake'] - $s['rr'] - $s['fr'] );
        }
        public function allocate_order( $request ) { return $this->act( 'allocate_order', $request ); }
        public function pick_order( $request ) { return $this->act( 'pick_order', $request ); }
        public function complete_order( $request ) { return $this->act( 'complete_order', $request ); }
        private function act( $action, $request ) {
            $body = $request->get_json_params(); $GLOBALS['inventory_calls'][] = array( $action, $body );
            if ( $GLOBALS['inventory_noop'] ) return new \WP_REST_Response( array( 'success' => true ) );
            $order = \wc_get_order( $request->get_param( 'id' ) );
            $event_key = hash( 'sha256', $action . '|order|' . $order->get_id() . '|' . $body['idempotencyKey'] );
            $after = array( 'orderId' => $order->get_id() );
            if ( 'complete_order' === $action ) {
                $order->update_meta_data( '_opentin_inventory_completed_event', $event_key );
                if ( ! $GLOBALS['completion_interrupt'] ) $order->set_status( 'completed' );
                $after += array( 'orderStatus' => 'completed', 'stockChanged' => false );
            } else {
                $lines = array();
                foreach ( $body['allocate_order' === $action ? 'allocations' : 'picks'] as $input ) {
                    $item = $order->get_items()[ $input['itemId'] ]; $product = $item->get_product();
                    $id = $product->get_stock_managed_by_id(); $state = &$GLOBALS['stock'][$id];
                    $line = array_merge( $input, array( 'productId' => $product->get_id(), 'managedProductId' => $id ) ); $lines[] = $line;
                    if ( 'allocate_order' === $action ) { $state['rr'] += $input['realQuantity']; $state['fr'] += $input['fakeQuantity']; }
                    else {
                        $state['real'] -= $input['realQuantity']; $state['fake'] -= $input['fakeQuantity']; $state['rr'] -= $input['realQuantity']; $state['fr'] -= $input['fakeQuantity'];
                        $item->update_meta_data( '_reduced_stock', $input['realQuantity'] + $input['fakeQuantity'] ); $item->save();
                    }
                    unset( $state );
                }
                $after['lines'] = $lines;
                if ( 'allocate_order' === $action ) $order->update_meta_data( '_opentin_inventory_reservation', array( 'eventKey' => $event_key, 'lines' => $lines ) );
                else {
                    $order->delete_meta_data( '_opentin_inventory_reservation' );
                    $order->update_meta_data( '_opentin_inventory_allocation_event', $event_key );
                    $order->update_meta_data( '_opentin_inventory_bucket_allocation', array( 'eventKey' => $event_key, 'lines' => $lines ) );
                }
            }
            $order->save();
            $GLOBALS['wpdb']->audits[$event_key] = array( 'entity_type' => 'order', 'entity_id' => $order->get_id(), 'action_name' => $action . ( $GLOBALS['completion_interrupt'] && 'complete_order' === $action ? '_failed' : '_applied' ), 'new_value' => json_encode( $after ) );
            return new \WP_REST_Response( array( 'success' => true ) );
        }
    }
}
namespace {
define( 'ABSPATH', __DIR__ . '/' ); define( 'ARRAY_A', 'ARRAY_A' ); if ( ! defined( 'OPENTIN_MB_TEST_NEW_ENGINE' ) ) define( 'OPENTIN_INVENTORY_PREVIEW_VERSION', '0.6.2' );
class WC_Payment_Gateway_WCPay {}
class WP_Error { public $code; public $message; public $data; public function __construct( $c, $m, $d = array() ) { $this->code = $c; $this->message = $m; $this->data = $d; } }
class WP_REST_Response { private $data; public function __construct( $d ) { $this->data = $d; } public function get_data() { return $this->data; } public function header( $k, $v ) {} }
class WP_REST_Request {
    public $params = array(); private $body;
    public function __construct( $method = 'POST' ) {}
    public function set_param( $k, $v ) { $this->params[$k] = $v; }
    public function get_param( $k ) { return $this->params[$k] ?? null; }
    public function set_header( $k, $v ) {}
    public function set_body( $body ) { $this->body = $body; }
    public function get_json_params() { return $this->body === null ? null : json_decode( $this->body, true ); }
}
class FakeDB {
    public $prefix = 'wp_'; public $rows = array(); public $audits = array(); public $last_error = ''; public $fail_map = false; public $fail_read = false; public $busy = false;
    public function prepare( $sql, ...$args ) { return array( $sql, $args ); }
    public function get_var( $q ) { return $this->busy && strpos( $q[0], 'GET_LOCK' ) !== false ? 0 : 1; }
    public function get_row( $q, $mode ) {
        $this->last_error = $this->fail_read ? 'offline' : ''; if ( $this->fail_read ) return null;
        if ( strpos( $q[0], 'event_key = ' ) !== false ) return $this->audits[$q[1][0]] ?? null;
        if ( strpos( $q[0], 'sale_id = ' ) !== false ) return $this->rows[$q[1][0]] ?? null;
        foreach ( $this->rows as $row ) if ( (int) $row['order_id'] === (int) $q[1][0] ) return $row;
        return null;
    }
    public function insert( $table, $row ) { if ( isset( $this->rows[$row['sale_id']] ) ) return false; $this->rows[$row['sale_id']] = $row; return 1; }
    public function update( $table, $values, $where ) {
        if ( $this->fail_map && isset( $values['order_id'] ) ) { $this->fail_map = false; return false; }
        if ( ! isset( $this->rows[$where['sale_id']] ) ) return false;
        $this->rows[$where['sale_id']] = array_merge( $this->rows[$where['sale_id']], $values ); return 1;
    }
}
final class FakeProduct {
    public $id; public $owner; public $price = '10.00'; public $type = 'simple'; public $initialized = true;
    public function __construct( $id, $owner = null ) { $this->id = $id; $this->owner = $owner ?? $id; }
    public function get_id() { return $this->id; } public function get_parent_id() { return $this->owner; }
    public function get_stock_managed_by_id() { return $this->owner; } public function get_type() { return $this->type; }
    public function is_type( $t ) { return $this->type === $t; } public function is_virtual() { return false; } public function is_downloadable() { return false; }
    public function get_status() { return 'publish'; } public function is_purchasable() { return true; } public function get_meta( $k, $s ) { return ''; }
    public function get_price() { return $this->price; } public function get_name() { return 'Product ' . $this->id; } public function get_sku() { return 'SKU-' . $this->id; }
}
class WC_Order_Item_Product {
    public $id = 0; public $order_id = 0; public $product; public $quantity = 1; public $subtotal = 0; public $total = 0; public $tax = 0; public $meta = array();
    public function get_id() { return $this->id; } public function get_order_id() { return $this->order_id; } public function get_type() { return 'line_item'; }
    public function set_product( $p ) { $this->product = $p; } public function get_product() { return wc_get_product( $this->product->get_id() ); }
    public function get_product_id() { return $this->product->is_type( 'variation' ) ? $this->product->get_parent_id() : $this->product->get_id(); }
    public function get_variation_id() { return $this->product->is_type( 'variation' ) ? $this->product->get_id() : 0; }
    public function set_quantity( $q ) { $this->quantity = $q; } public function get_quantity() { return $this->quantity; }
    public function set_subtotal( $s ) { $this->subtotal = $s; } public function get_subtotal() { return $this->subtotal; }
    public function set_total( $t ) { $this->total = $t; } public function get_total() { return $this->total; }
    public function get_total_tax() { return $this->tax; } public function get_tax_class() { return ''; }
    public function get_taxes() { return array( 'subtotal' => array( 1 => (string) $this->tax ), 'total' => array( 1 => (string) $this->tax ) ); }
    public function update_meta_data( $k, $v ) { $this->meta[$k] = $v; } public function get_meta( $k, $s = true ) { return $this->meta[$k] ?? ''; }
    public function save() { OpenTin_Minute_Book_Bridge::guard_item_save( $this ); if ( ! $this->id ) $this->id = ++$GLOBALS['next_item']; return $this->id; }
}
class FakeTax {
    public $id = 0; public $order_id = 0; public $tax = 0;
    public function get_id() { return $this->id; } public function get_order_id() { return $this->order_id; } public function get_type() { return 'tax'; }
    public function get_rate_id() { return 1; } public function get_tax_total() { return (string) $this->tax; } public function get_shipping_tax_total() { return '0'; }
    public function save() { OpenTin_Minute_Book_Bridge::guard_item_save( $this ); if ( ! $this->id ) $this->id = ++$GLOBALS['next_item']; }
}
final class FakeDate extends \DateTime { public function __construct() { parent::__construct( '@1791324000' ); } public function date( $format ) { return $this->format( $format ); } }
final class WC_Order_Refund {
    public $id; public $parent = 101; public $currency = 'CAD'; public $amount; public $date; public $reason = 'Customer refund'; public $refunded_payment = false;
    public function __construct( $id, $amount ) { $this->id = $id; $this->amount = $amount; $this->date = new FakeDate(); }
    public function get_id() { return $this->id; } public function get_parent_id() { return $this->parent; } public function get_currency() { return $this->currency; }
    public function get_amount() { return $this->amount; } public function get_date_created() { return $this->date; } public function get_reason() { return $this->reason; }
    public function get_refunded_payment() { return $this->refunded_payment; }
}
class WC_Order {
    public $id = 0; public $items = array(); public $tax_items = array(); public $meta = array(); public $status = 'pending'; public $currency = 'CAD'; public $created_via = ''; public $total = 0; public $tax = 0; public $paid = null; public $transaction = ''; public $method = ''; public $refunded = 0; public $refunds = array();
    public function set_status( $s ) { $this->status = $s; } public function get_status() { return $this->status; }
    public function set_currency( $s ) { $this->currency = $s; } public function get_currency() { return $this->currency; }
    public function set_created_via( $v ) { $this->created_via = $v; } public function get_created_via() { return $this->created_via; }
    public function set_customer_id( $v ) {} public function set_address( $a, $t ) {} public function set_prices_include_tax( $v ) {}
    public function set_payment_method( $v ) { $this->method = $v; } public function get_payment_method() { return $this->method; } public function set_payment_method_title( $v ) {}
    public function update_meta_data( $k, $v ) { $this->meta[$k] = $v; } public function get_meta( $k, $s = true ) { return $this->meta[$k] ?? ''; } public function delete_meta_data( $k ) { unset( $this->meta[$k] ); }
    public function add_item( $item ) { $this->items[] = $item; }
    public function get_items( $type = 'line_item' ) { return $type === 'line_item' ? $this->items : ( $type === 'tax' ? $this->tax_items : array() ); }
    public function get_id() { return $this->id; } public function get_order_number() { return (string) $this->id; }
    public function get_total() { return $this->total; } public function get_subtotal() { return array_sum( array_map( static function ( $i ) { return $i->subtotal; }, $this->items ) ); }
    public function get_total_tax() { return $this->tax; } public function get_shipping_total() { return 0; } public function get_discount_total() { return 0; }
    public function get_total_refunded() { return $this->refunded; } public function get_date_paid() { return $this->paid; } public function get_date_created() { return new FakeDate(); }
    public function get_refunds() {
        if ( ( $GLOBALS['financial_refund_read_fail'] ?? null ) === $this->id ) { $GLOBALS['wpdb']->last_error = 'Synthetic refund read failure'; return array(); }
        return $this->refunds;
    } public function get_edit_order_url() { return 'https://store.example/wp-admin/admin.php?page=wc-orders&action=edit&id=' . $this->id; }
    public function get_transaction_id() { return $this->transaction; } public function is_paid() { return in_array( $this->status, array( 'processing', 'completed' ), true ); }
    public function calculate_totals( $tax = true ) {
        foreach ( $this->items as $item ) $item->tax = (float) $item->total * 0.05;
        $this->tax = round( array_sum( array_map( static function ( $i ) { return $i->tax; }, $this->items ) ), 2 );
        $this->total = round( $this->get_subtotal(), 2 ) + $this->tax;
        $tax_item = new FakeTax(); $tax_item->tax = $this->tax; $this->tax_items = array( $tax_item ); $this->save();
    }
    public function save() {
        OpenTin_Minute_Book_Bridge::guard_order_save( $this );
        if ( ! $this->id ) $this->id = ++$GLOBALS['next_order'];
        foreach ( array( 'items', 'tax_items' ) as $property ) {
            $saved = array(); foreach ( $this->$property as $item ) { $item->order_id = $this->id; $item->save(); $saved[$item->id] = $item; } $this->$property = $saved;
        }
        $GLOBALS['orders'][$this->id] = unserialize( serialize( $this ) ); ++$GLOBALS['order_saves']; return $this->id;
    }
    public function payment_complete( $reference ) {
        ++$GLOBALS['payment_calls']; if ( $GLOBALS['payment_fail'] ) { $GLOBALS['payment_fail'] = false; throw new \RuntimeException( 'interrupt' ); }
        $this->paid = new FakeDate(); $this->transaction = $reference; $this->status = 'processing'; $this->save();
    }
    public function needs_payment() { return OpenTin_Minute_Book_Bridge::needs_payment( in_array( $this->status, array( 'pending', 'failed' ), true ), $this ); }
    public function get_checkout_payment_url() { return 'https://store.example/checkout/order-pay/' . $this->id . '/?pay_for_order=true&key=wc_order_example'; }
}
function add_action( ...$args ) {} function add_filter( ...$args ) {} function register_activation_hook( ...$args ) {}
function register_rest_route( $ns, $path, $route ) { $GLOBALS['routes'][$path] = $route; }
function is_wp_error( $x ) { return $x instanceof WP_Error; } function is_ssl() { return $GLOBALS['ssl']; }
function is_user_logged_in() { return $GLOBALS['user'] > 0; } function current_user_can( $cap ) { return $cap === 'opentin_minute_book' && $GLOBALS['operator']; }
function get_current_user_id() { return $GLOBALS['user']; } function get_current_blog_id() { return 1; } function absint( $x ) { return abs( (int) $x ); }
function get_option( $key, $fallback = null ) {
    if ( function_exists( 'financial_cached_key' ) && financial_cached_key( $key ) ) return financial_cached_option( $key, $fallback );
    return $GLOBALS['options'][$key] ?? $fallback;
}
function wc_format_decimal( $x, $precision = 2 ) { return is_numeric( $x ) ? number_format( (float) $x, $precision, '.', '' ) : ''; }
function wp_json_encode( $x ) { return json_encode( $x ); } function wp_salt( $type ) { return 'offline-test-secret'; }
function set_transient( $k, $v, $ttl ) { $GLOBALS['transients'][$k] = $v; } function get_transient( $k ) { return $GLOBALS['transients'][$k] ?? false; }
function current_time( $format, $utc ) { return gmdate( 'Y-m-d H:i:s' ); } function wp_specialchars_decode( $x, $flags ) { return $x; }
function sanitize_textarea_field( $text ) { return preg_replace( '/[\x00-\x08\x0b-\x1f\x7f]/u', '', strip_tags( $text ) ); }
function wp_html_excerpt( $text, $length, $more ) { preg_match( '/^.{0,' . $length . '}/us', $text, $match ); return $match[0]; }
function wp_get_post_terms( ...$args ) { return array( 'Nicotine pouches' ); } function get_woocommerce_currency() { return $GLOBALS['currency']; }
function wc_get_price_decimals() { return 2; } function wc_prices_include_tax() { return false; }
function WC() { return (object) array( 'countries' => new class { public function get_base_country() { return 'CA'; } public function get_base_state() { return 'AB'; } public function get_base_postcode() { return 'T2P 1J9'; } public function get_base_city() { return 'Calgary'; } } ); }
function wc_get_product( $id ) { return $GLOBALS['products'][(int) $id] ?? false; }
function wc_get_product_types() { return array( 'simple' => 'Simple', 'bundle' => 'Bundle' ); }
function wc_get_products( $q ) {
    $products = array_values( array_filter( $GLOBALS['products'], static function ( $p ) use ( $q ) { return in_array( $p->get_type(), $q['type'], true ); } ) );
    return (object) array( 'products' => array_slice( $products, ( $q['page'] - 1 ) * $q['limit'], $q['limit'] ), 'total' => count( $products ), 'max_num_pages' => (int) ceil( count( $products ) / $q['limit'] ) );
}
function wc_get_price_excluding_tax( $p, $args ) { return (float) $p->get_price() * $args['qty']; }
function wc_get_order( $id ) {
    if ( ( $GLOBALS['financial_order_read_fail'] ?? null ) === (int) $id ) { $GLOBALS['wpdb']->last_error = 'Synthetic order read failure'; return false; }
    if ( ( $GLOBALS['financial_deleted_order'] ?? null ) === (int) $id ) return false;
    return isset( $GLOBALS['orders'][$id] ) ? unserialize( serialize( $GLOBALS['orders'][$id] ) ) : false;
}
function wc_get_orders( $q ) {
    if ( isset( $q['meta_query'] ) ) return array_values( array_filter( $GLOBALS['orders'], static function ( $o ) use ( $q ) { return $o->get_meta( $q['meta_query'][0]['key'], true ) === $q['meta_query'][0]['value']; } ) );
    $GLOBALS['financial_queries'][] = $q;
    if ( ( $GLOBALS['financial_query_fail'] ?? false ) === 'db' ) { $GLOBALS['wpdb']->last_error = 'Synthetic query failure'; return array(); }
    if ( ! empty( $GLOBALS['financial_query_fail'] ) ) throw new \RuntimeException( 'Synthetic query failure' );
    if ( ! empty( $GLOBALS['financial_capture_readiness_fail'] ) ) $GLOBALS['financial_capture_readiness_armed'] = true;
    $ids = array_keys( $GLOBALS['orders'] ); sort( $ids, SORT_NUMERIC );
    return array_slice( $ids, ( $q['paged'] - 1 ) * $q['limit'], $q['limit'] );
}
function wc_get_order_statuses() { return array_fill_keys( array( 'wc-pending', 'wc-processing', 'wc-completed', 'wc-failed', 'wc-cancelled', 'wc-refunded' ), '' ); }
function wc_get_order_id_by_order_item_id( $id ) { foreach ( $GLOBALS['orders'] as $order ) if ( isset( $order->items[$id] ) || isset( $order->tax_items[$id] ) ) return $order->id; return 0; }
function is_checkout_pay_page() { return true; } function get_query_var( $key ) { return $GLOBALS['pay_order']; }
function wp_get_environment_type() { return $GLOBALS['environment']; }
function has_term( $term, $taxonomy, $id ) { return in_array( $id, $GLOBALS['wholesale'], true ); }

require __DIR__ . '/../wordpress/opentin-minute-book-bridge/opentin-minute-book-bridge.php';
function reset_fixture() {
    $GLOBALS['wpdb'] = new FakeDB(); $GLOBALS['orders'] = $GLOBALS['transients'] = $GLOBALS['inventory_calls'] = array();
    $GLOBALS['next_order'] = 100; $GLOBALS['next_item'] = 0; $GLOBALS['order_saves'] = $GLOBALS['payment_calls'] = 0;
    $GLOBALS['ssl'] = $GLOBALS['operator'] = true; $GLOBALS['user'] = 7; $GLOBALS['currency'] = 'CAD'; $GLOBALS['pay_order'] = 0;
    $GLOBALS['environment'] = 'staging'; $GLOBALS['wholesale'] = array();
    $GLOBALS['payment_fail'] = $GLOBALS['inventory_noop'] = $GLOBALS['completion_interrupt'] = false;
    $GLOBALS['options'] = array( 'woocommerce_manage_stock' => 'yes', 'woocommerce_woocommerce_payments_settings' => array( 'enabled' => 'yes', 'test_mode' => 'yes' ) );
    $GLOBALS['products'] = array( 1 => new FakeProduct( 1 ), 2 => new FakeProduct( 2, 1 ) ); $GLOBALS['products'][2]->type = 'variation';
    $GLOBALS['stock'] = array( 1 => array( 'real' => 10, 'fake' => 6, 'rr' => 0, 'fr' => 0, 'initialized' => true ) );
}
function request( $body = null, $params = array() ) { $r = new WP_REST_Request(); $r->params = $params; if ( $body !== null ) $r->set_body( json_encode( $body ) ); return $r; }
function id( $n = 1 ) { return sprintf( '00000000-0000-4000-8000-%012d', $n ); }
function items( $quantity = 3, $bucket = 'real' ) { return array( array( 'productId' => '1', 'quantity' => $quantity, 'bucket' => $bucket ) ); }
function intent( $n = 1, $method = 'card', $quantity = 3 ) {
    $q = OpenTin_Minute_Book_Bridge::quote( request( array( 'items' => items( $quantity ) ) ) );
    $input = array( 'saleId' => id( $n ), 'items' => items( $quantity ), 'method' => $method, 'quoteFingerprint' => $q['quoteFingerprint'] );
    if ( $method === 'cash' ) $input['cashReceivedCents'] = 4000;
    if ( $method === 'etransfer' ) $input['reference'] = 'confirmed-bank-reference'; return $input;
}
$assertions = 0;
function check( $condition, $label ) { global $assertions; ++$assertions; if ( ! $condition ) throw new \RuntimeException( 'FAIL: ' . $label ); }
function error_is( $slug, $operation, $label ) {
    try { $operation(); } catch ( OpenTin_MB_Error $e ) { check( $e->slug === $slug, $label . ' got ' . $e->slug ); return; }
    throw new \RuntimeException( 'FAIL no error: ' . $label );
}

if ( defined( 'OPENTIN_MB_FIXTURE_ONLY' ) ) return;

reset_fixture();
check( OpenTin_Minute_Book_Bridge::status()['capabilities']['createSales'], 'supported Canadian CAD authority is ready' );
$GLOBALS['currency'] = 'USD'; check( ! OpenTin_Minute_Book_Bridge::status()['capabilities']['quote'], 'other currency disabled' ); $GLOBALS['currency'] = 'CAD';
$GLOBALS['ssl'] = false; check( is_wp_error( OpenTin_Minute_Book_Bridge::permission( request() ) ), 'HTTPS required' ); $GLOBALS['ssl'] = true;
check( is_wp_error( OpenTin_Minute_Book_Bridge::permission( request( null, array( 'consumer_key' => 'ck_test' ) ) ) ), 'query credentials rejected' );
$catalogue = OpenTin_Minute_Book_Bridge::catalogue( request() ); check( $catalogue['page'] === 1 && $catalogue['perPage'] === 100 && $catalogue['products'][0]['realAvailable'] === 10, 'catalogue envelope and explicit buckets' );
check( $catalogue['products'][1]['type'] === 'variation' && $catalogue['products'][1]['stockOwnerId'] === '1', 'catalogue includes stock-managed sold variation ID' );
$second = OpenTin_Minute_Book_Bridge::catalogue( request( null, array( 'page' => 2, 'per_page' => 1 ) ) );
check( count( $second['products'] ) === 1 && $second['products'][0]['id'] === '2' && $second['totalPages'] === 2, 'variation remains available across deterministic pagination' );
$saved_products = $GLOBALS['products']; $GLOBALS['products'] = array(); $empty = OpenTin_Minute_Book_Bridge::catalogue( request() );
check( $empty['total'] === 0 && $empty['totalPages'] === 1 && $empty['products'] === array(), 'empty catalogue has one valid empty page' ); $GLOBALS['products'] = $saved_products;
error_is( 'bucket_required', static function () { OpenTin_Minute_Book_Bridge::quote( request( array( 'items' => array( array( 'productId' => '1', 'quantity' => 1 ) ) ) ) ); }, 'no inferred stock bucket' );
error_is( 'stock_shortage', static function () { OpenTin_Minute_Book_Bridge::quote( request( array( 'items' => array( array( 'productId' => '1', 'quantity' => 6, 'bucket' => 'real' ), array( 'productId' => '2', 'quantity' => 5, 'bucket' => 'real' ) ) ) ) ); }, 'shared variant owner availability aggregated' );
$GLOBALS['stock'][1]['initialized'] = false;
error_is( 'unsupported_product', static function () { intent(); }, 'uninitialized stock cannot sell' ); $GLOBALS['stock'][1]['initialized'] = true;
$input = intent(); check( $GLOBALS['order_saves'] === 0 && $GLOBALS['next_item'] === 0, 'quote writes no Woo orders or line items' );
$sale = OpenTin_Minute_Book_Bridge::sale( request( $input ) );
check( $sale['totalCents'] === 3150 && $sale['subtotalCents'] === 3000 && $sale['taxCents'] === 150, 'authoritative native price and tax cents' );
check( $sale['paymentStatus'] === 'pending' && $sale['fulfillmentStatus'] === 'reserved' && strpos( $sale['paymentUrl'], '/order-pay/101/' ) !== false, 'card link only after reservation' );
check( $sale['paymentVerified'] === false && $sale['refunds'] === array() && $sale['refundedCents'] === 0, 'unpaid sale carries no receipt or refund evidence' );
check( $GLOBALS['stock'][1]['real'] === 10 && $GLOBALS['stock'][1]['rr'] === 3, 'reservation does not physically pick' );
$GLOBALS['transients'] = array(); $again = OpenTin_Minute_Book_Bridge::sale( request( $input ) );
check( $again['orderId'] === $sale['orderId'] && count( $GLOBALS['orders'] ) === 1 && count( $GLOBALS['inventory_calls'] ) === 1, 'identical retry reuses order after quote expires' );
$changed = $input; $changed['items'][0]['quantity'] = 4;
error_is( 'sale_conflict', static function () use ( $changed ) { OpenTin_Minute_Book_Bridge::sale( request( $changed ) ); }, 'same sale cannot change payload' );
error_is( 'unpaid', static function () { OpenTin_Minute_Book_Bridge::complete( request( array(), array( 'saleId' => id() ) ) ); }, 'unpaid card cannot hand off' );
$order = wc_get_order( 101 ); $order->set_status( 'processing' ); $order->save();
check( OpenTin_Minute_Book_Bridge::get_sale( request( null, array( 'saleId' => id() ) ) )['paymentStatus'] === 'needs_attention', 'manual processing status is not WooPayments proof' );
$order->paid = new FakeDate(); $order->transaction = 'pi_verified_by_woo'; $order->save();
$order->update_meta_data( '_intent_id', 'pi_verified_by_woo' ); $order->update_meta_data( '_intention_status', 'requires_capture' ); $order->save();
$order->update_meta_data( '_wcpay_mode', 'test' ); $order->update_meta_data( '_wcpay_intent_currency', 'cad' ); $order->save();
check( OpenTin_Minute_Book_Bridge::get_sale( request( null, array( 'saleId' => id() ) ) )['paymentStatus'] === 'needs_attention', 'authorization plus manually paid status is not captured payment' );
error_is( 'unpaid', static function () { OpenTin_Minute_Book_Bridge::complete( request( array(), array( 'saleId' => id() ) ) ); }, 'uncaptured WooPayments intent cannot fulfill' );
$order->update_meta_data( '_intention_status', 'succeeded' ); $order->save();
$reopened = clone $order; $reopened->set_status( 'pending' ); $reopened->save();
$reopened_view = OpenTin_Minute_Book_Bridge::get_sale( request( null, array( 'saleId' => id() ) ) );
check( $reopened_view['paymentVerified'] && $reopened_view['paymentStatus'] === 'needs_attention' && $reopened_view['paymentUrl'] === null && ! $reopened->needs_payment(), 'reopening a captured order cannot expose another payment link' );
$order->save();
$item_id = array_key_first( $GLOBALS['orders'][101]->items );
$tampered = wc_get_order( 101 ); $tampered->items[$item_id]->set_quantity( 5 );
error_is( 'immutable_conflict', static function () use ( $tampered ) { $tampered->save(); }, 'DB-013 edited quantity rejected before save' );
$GLOBALS['orders'][101]->items[$item_id]->quantity = 3.5;
error_is( 'immutable_conflict', static function () { OpenTin_Minute_Book_Bridge::complete( request( array(), array( 'saleId' => id() ) ) ); }, 'fractional tampering cannot truncate into sealed quantity' );
check( count( $GLOBALS['inventory_calls'] ) === 1, 'tampered order never picked' ); $GLOBALS['orders'][101]->items[$item_id]->quantity = 3;
$done = OpenTin_Minute_Book_Bridge::complete( request( array(), array( 'saleId' => id() ) ) );
check( $done['fulfillmentStatus'] === 'completed' && $GLOBALS['stock'][1]['real'] === 7 && $GLOBALS['stock'][1]['rr'] === 0, 'verified payment picks once through legacy controller then completes' );
OpenTin_Minute_Book_Bridge::complete( request( array(), array( 'saleId' => id() ) ) );
check( count( $GLOBALS['inventory_calls'] ) === 3 && $GLOBALS['stock'][1]['real'] === 7, 'completion retry cannot decrement twice' );
check( $GLOBALS['inventory_calls'][1][1]['idempotencyKey'] === 'mb:' . id() . ':pick_order', 'inventory retry key is deterministic' );
check( OpenTin_Minute_Book_Bridge::prevent_native_adjustment( false, wc_get_order( 101 )->items[$item_id] ), 'native Woo item stock adjustment blocked for owned order' );
$foreign = new WC_Order_Item_Product(); check( OpenTin_Minute_Book_Bridge::prevent_native_adjustment( false, $foreign ) === false, 'unrelated native orders unaffected' );
error_is( 'immutable_conflict', static function () use ( $item_id ) { OpenTin_Minute_Book_Bridge::guard_item_delete( $item_id ); }, 'owned order line deletion blocked' );
$GLOBALS['pay_order'] = 101; check( OpenTin_Minute_Book_Bridge::payment_gateways( array( 'cod' => 'cod' ) ) === array(), 'missing WooPayments is never resurrected' );
check( OpenTin_Minute_Book_Bridge::payment_gateways( array( 'cod' => 1, 'woocommerce_payments' => 2 ) ) === array( 'woocommerce_payments' => 2 ), 'bridge pay page narrows existing eligible gateways' );

$original = wc_get_order( 101 ); $order = clone $original;
$refund = new WC_Order_Refund( 201, '5.00' ); $refund->reason = '<b>Returned</b> ' . str_repeat( 'a', 600 );
$order->refunds = array( $refund ); $order->refunded = 5; $order->save();
$before_stock = $GLOBALS['stock']; $before_calls = count( $GLOBALS['inventory_calls'] ); $before_saves = $GLOBALS['order_saves'];
$GLOBALS['options']['woocommerce_manage_stock'] = 'no'; $GLOBALS['options']['opentin_os_stock_authority'] = 'yes';
$partial = OpenTin_Minute_Book_Bridge::get_sale( request( null, array( 'saleId' => id() ) ) );
check( $partial['paymentStatus'] === 'partially_refunded' && $partial['paymentVerified'] === true && $partial['refundedCents'] === 500 && $partial['totalCents'] === 3150, 'partial refund keeps the original verified receipt and gross amount' );
check( $partial['fulfillmentStatus'] === 'completed' && $partial['paymentUrl'] === null && count( $partial['refunds'] ) === 1, 'refund read preserves audited handoff even when inventory is not ready' );
check( strlen( $partial['refunds'][0]['reason'] ) === 500 && strpos( $partial['refunds'][0]['reason'], '<b>' ) === false && $partial['refunds'][0]['date'] === '2026-10-06T22:00:00+00:00', 'refund date is native and reason is bounded plain text' );
check( $GLOBALS['stock'] === $before_stock && count( $GLOBALS['inventory_calls'] ) === $before_calls && $GLOBALS['order_saves'] === $before_saves, 'refund reads never change Woo orders, reservations or physical stock' );
$GLOBALS['options']['woocommerce_manage_stock'] = 'yes'; unset( $GLOBALS['options']['opentin_os_stock_authority'] );
error_is( 'unpaid', static function () { OpenTin_Minute_Book_Bridge::complete( request( array(), array( 'saleId' => id() ) ) ); }, 'partially refunded sale cannot initiate another stock handoff' );
$order->refunds[] = new WC_Order_Refund( 202, '26.50' ); $order->refunded = 31.5; $order->set_status( 'refunded' ); $order->save();
$full = OpenTin_Minute_Book_Bridge::get_sale( request( null, array( 'saleId' => id() ) ) );
check( $full['paymentStatus'] === 'refunded' && $full['paymentVerified'] && $full['refundedCents'] === 3150 && count( $full['refunds'] ) === 2 && $full['fulfillmentStatus'] === 'completed', 'full refund preserves original payment proof and audited completion after Woo changes status' );
check( $full['orderAdminUrl'] === 'https://store.example/wp-admin/admin.php?page=wc-orders&action=edit&id=101', 'native Woo order administration link is exposed' );
check( $GLOBALS['stock'] === $before_stock && count( $GLOBALS['inventory_calls'] ) === $before_calls, 'full refund evidence does not imply a stock return' );

foreach ( array( 'parent', 'currency', 'date', 'negative', 'fraction', 'amount', 'duplicate', 'excess', 'sum', 'fractional_total' ) as $invalid ) {
    $candidate = clone $original; $bad = new WC_Order_Refund( 201, '5.00' ); $candidate->refunds = array( $bad ); $candidate->refunded = 5;
    if ( 'parent' === $invalid ) $bad->parent = 999;
    if ( 'currency' === $invalid ) $bad->currency = 'USD';
    if ( 'date' === $invalid ) $bad->date = null;
    if ( 'negative' === $invalid ) $bad->amount = '-5.00';
    if ( 'fraction' === $invalid ) $bad->amount = '5.001';
    if ( 'amount' === $invalid ) $bad->amount = 'invalid';
    if ( 'duplicate' === $invalid ) { $candidate->refunds[] = clone $bad; $candidate->refunded = 10; }
    if ( 'excess' === $invalid ) { $bad->amount = 40; $candidate->refunded = 40; }
    if ( 'sum' === $invalid ) $candidate->refunded = 6;
    if ( 'fractional_total' === $invalid ) $candidate->refunded = 5.001;
    $GLOBALS['orders'][101] = $candidate;
    error_is( 'needs_attention', static function () { OpenTin_Minute_Book_Bridge::get_sale( request( null, array( 'saleId' => id() ) ) ); }, 'invalid ' . $invalid . ' refund evidence is not mirrored' );
}
$order = clone $original; $order->set_status( 'refunded' ); $GLOBALS['orders'][101] = $order;
check( OpenTin_Minute_Book_Bridge::get_sale( request( null, array( 'saleId' => id() ) ) )['paymentStatus'] === 'needs_attention', 'refunded status without refund records is not a money reversal' );
$order->set_status( 'cancelled' ); $GLOBALS['orders'][101] = $order;
$cancelled_paid = OpenTin_Minute_Book_Bridge::get_sale( request( null, array( 'saleId' => id() ) ) );
check( $cancelled_paid['paymentStatus'] === 'cancelled' && $cancelled_paid['paymentVerified'] && $cancelled_paid['refundedCents'] === 0, 'cancelling a paid sale does not erase its receipt or invent a refund' );
$order = clone $original; $order->refunds = array( new WC_Order_Refund( 201, 0 ) ); $GLOBALS['orders'][101] = $order;
$stock_only = OpenTin_Minute_Book_Bridge::get_sale( request( null, array( 'saleId' => id() ) ) );
check( $stock_only['paymentStatus'] === 'paid' && $stock_only['refunds'] === array() && $stock_only['refundedCents'] === 0, 'zero-value stock-only Woo refund creates no cash-flow entry' );
$order->refunds = array( new WC_Order_Refund( 201, 5 ) ); $order->refunded = 5; $order->paid = null; $GLOBALS['orders'][101] = $order;
$unverified_refund = OpenTin_Minute_Book_Bridge::get_sale( request( null, array( 'saleId' => id() ) ) );
check( ! $unverified_refund['paymentVerified'] && $unverified_refund['paymentStatus'] === 'needs_attention', 'refund record cannot fabricate proof of the original receipt' );

reset_fixture(); $cash = intent( 2, 'cash' ); $GLOBALS['payment_fail'] = true;
error_is( 'inventory_failure', static function () use ( $cash ) { OpenTin_Minute_Book_Bridge::sale( request( $cash ) ); }, 'cash interrupted between marker and payment commit is uncertain' );
$paid = OpenTin_Minute_Book_Bridge::sale( request( $cash ) );
check( $paid['paymentStatus'] === 'paid' && $paid['cashReceivedCents'] === 4000 && $paid['changeCents'] === 850 && count( $GLOBALS['orders'] ) === 1, 'cash retry repairs payment marker crash without new order' );
$calls = $GLOBALS['payment_calls']; OpenTin_Minute_Book_Bridge::sale( request( $cash ) ); check( $GLOBALS['payment_calls'] === $calls, 'cash payment recorded once after success' );

reset_fixture(); $input = intent( 3 ); $GLOBALS['wpdb']->fail_map = true;
error_is( 'needs_attention', static function () use ( $input ) { OpenTin_Minute_Book_Bridge::sale( request( $input ) ); }, 'mapping write interrupted after Woo save' );
check( count( $GLOBALS['orders'] ) === 1 && $GLOBALS['wpdb']->rows[id( 3 )]['order_id'] === 0, 'durable claim precedes tagged Woo order' );
$recovered = OpenTin_Minute_Book_Bridge::sale( request( $input ) ); check( $recovered['orderId'] === '101' && count( $GLOBALS['orders'] ) === 1, 'tag lookup recovers same order without duplicate' );
$GLOBALS['orders'] = array(); $GLOBALS['wpdb']->rows[id( 3 )]['order_id'] = 0;
error_is( 'needs_attention', static function () use ( $input ) { OpenTin_Minute_Book_Bridge::sale( request( $input ) ); }, 'ambiguous claim never auto recreates' );
check( count( $GLOBALS['orders'] ) === 0, 'claim with no recoverable order remains blocked' );

reset_fixture(); $input = intent( 4 ); $sale = OpenTin_Minute_Book_Bridge::sale( request( $input ) ); unset( $GLOBALS['wpdb']->rows[id( 4 )] );
error_is( 'needs_attention', static function () { OpenTin_Minute_Book_Bridge::get_sale( request( null, array( 'saleId' => id( 4 ) ) ) ); }, 'orphan tag never reports safe 404' );
error_is( 'needs_attention', static function () use ( $input ) { OpenTin_Minute_Book_Bridge::sale( request( $input ) ); }, 'missing journal cannot duplicate orphan order' );
$GLOBALS['wpdb']->fail_read = true;
error_is( 'needs_attention', static function () { OpenTin_Minute_Book_Bridge::get_sale( request( null, array( 'saleId' => id( 99 ) ) ) ); }, 'journal read failure is not 404' );

reset_fixture(); $input = intent( 5 ); $GLOBALS['transients'] = array();
error_is( 'quote_expired', static function () use ( $input ) { OpenTin_Minute_Book_Bridge::sale( request( $input ) ); }, 'expired new quote rejected before durable claim' );
check( ! $GLOBALS['wpdb']->rows && ! $GLOBALS['orders'], 'pre-claim quote error creates no remote data' );
error_is( 'not_found', static function () { OpenTin_Minute_Book_Bridge::get_sale( request( null, array( 'saleId' => id( 5 ) ) ) ); }, '404 means neither claim nor tagged order' );
$input = intent( 5 ); $GLOBALS['user'] = 8; intent( 6 ); $GLOBALS['user'] = 7;
check( OpenTin_Minute_Book_Bridge::sale( request( $input ) )['orderId'] === '101', 'another operator quoting same basket cannot invalidate first quote' );
$GLOBALS['user'] = 8;
error_is( 'forbidden', static function () { OpenTin_Minute_Book_Bridge::get_sale( request( null, array( 'saleId' => id( 5 ) ) ) ); }, 'operators cannot read each other sale payment keys' );

reset_fixture(); $input = intent( 7 ); $GLOBALS['inventory_noop'] = true;
error_is( 'inventory_failure', static function () use ( $input ) { OpenTin_Minute_Book_Bridge::sale( request( $input ) ); }, 'audit replay without actual reservation fails closed' );
check( ! wc_get_order( 101 )->needs_payment(), 'unreserved order cannot accept old payment link' );

reset_fixture(); $GLOBALS['products'][1]->price = $GLOBALS['products'][2]->price = '0.10';
$rounded = OpenTin_Minute_Book_Bridge::quote( request( array( 'items' => array( array( 'productId' => '1', 'quantity' => 1, 'bucket' => 'real' ), array( 'productId' => '2', 'quantity' => 1, 'bucket' => 'real' ) ) ) ) );
check( $rounded['subtotalCents'] === 20 && $rounded['taxCents'] === 1 && $rounded['totalCents'] === 21 && $rounded['roundingAdjustmentCents'] === -1, 'native subtotal tax rounding differs from displayed line tax by bounded adjustment' );
check( array_sum( array_column( $rounded['items'], 'lineTotalCents' ) ) + $rounded['roundingAdjustmentCents'] === $rounded['totalCents'], 'rounding adjustment applies to displayed lines only' );

reset_fixture(); $cash = intent( 9, 'cash' ); OpenTin_Minute_Book_Bridge::sale( request( $cash ) ); $GLOBALS['completion_interrupt'] = true;
error_is( 'inventory_failure', static function () { OpenTin_Minute_Book_Bridge::complete( request( array(), array( 'saleId' => id( 9 ) ) ) ); }, 'completion marker before final status and audit fails closed' );
$broken = OpenTin_Minute_Book_Bridge::get_sale( request( null, array( 'saleId' => id( 9 ) ) ) );
check( $broken['fulfillmentStatus'] === 'needs_attention' && $broken['lastError'] !== '' && wc_get_order( 101 )->get_status() === 'processing', 'incomplete marker is never promoted to completed on refresh' );
$GLOBALS['completion_interrupt'] = false;
error_is( 'inventory_failure', static function () { OpenTin_Minute_Book_Bridge::complete( request( array(), array( 'saleId' => id( 9 ) ) ) ); }, 'ambiguous completion retry preserves attention instead of clearing error' );
check( $GLOBALS['stock'][1]['real'] === 7 && count( $GLOBALS['inventory_calls'] ) === 3, 'failed completion retry cannot pick again' );
$order = wc_get_order( 101 ); $order->set_status( 'completed' ); $order->save();
check( OpenTin_Minute_Book_Bridge::get_sale( request( null, array( 'saleId' => id( 9 ) ) ) )['fulfillmentStatus'] === 'needs_attention', 'completed Woo status still requires applied completion audit' );

reset_fixture(); $input = intent( 10 ); OpenTin_Minute_Book_Bridge::sale( request( $input ) );
$event_key = wc_get_order( 101 )->get_meta( '_opentin_inventory_reservation', true )['eventKey'];
$GLOBALS['wpdb']->audits[$event_key]['action_name'] = 'allocate_order_pending';
check( ! wc_get_order( 101 )->needs_payment() && OpenTin_Minute_Book_Bridge::get_sale( request( null, array( 'saleId' => id( 10 ) ) ) )['fulfillmentStatus'] === 'needs_attention', 'reservation marker without applied audit cannot accept payment' );

reset_fixture(); $GLOBALS['wholesale'] = array( 1 );
error_is( 'unsupported_product', static function () { intent(); }, 'wholesale product cannot be mislabeled as retail by approved operator' );
$GLOBALS['wholesale'] = array(); $GLOBALS['environment'] = 'production'; $input = intent( 11 );
error_is( 'not_ready', static function () use ( $input ) { OpenTin_Minute_Book_Bridge::sale( request( $input ) ); }, 'test card cannot create a sale against production authority' );
check( ! $GLOBALS['wpdb']->rows && ! $GLOBALS['orders'], 'test production refusal happens before claim or stock reservation' );
$GLOBALS['environment'] = 'staging'; OpenTin_Minute_Book_Bridge::sale( request( $input ) );
$GLOBALS['options']['woocommerce_woocommerce_payments_settings']['test_mode'] = 'no';
check( ! wc_get_order( 101 )->needs_payment(), 'global mode change disables old unpaid checkout link' );
$GLOBALS['options']['woocommerce_woocommerce_payments_settings']['test_mode'] = 'yes';
$order = wc_get_order( 101 ); $order->paid = new FakeDate(); $order->transaction = 'pi_test'; $order->set_status( 'processing' );
$order->update_meta_data( '_intent_id', 'pi_test' ); $order->update_meta_data( '_intention_status', 'succeeded' ); $order->update_meta_data( '_wcpay_mode', 'test' ); $order->update_meta_data( '_wcpay_intent_currency', 'cad' ); $order->save();
check( OpenTin_Minute_Book_Bridge::get_sale( request( null, array( 'saleId' => id( 11 ) ) ) )['paymentStatus'] === 'paid', 'test captured intent may be verified in explicit staging' );
$GLOBALS['environment'] = 'production'; $GLOBALS['options']['woocommerce_woocommerce_payments_settings']['test_mode'] = 'no';
check( OpenTin_Minute_Book_Bridge::get_sale( request( null, array( 'saleId' => id( 11 ) ) ) )['paymentStatus'] === 'needs_attention', 'switching live later never promotes an old test payment' );
error_is( 'unpaid', static function () { OpenTin_Minute_Book_Bridge::complete( request( array(), array( 'saleId' => id( 11 ) ) ) ); }, 'test payment cannot physically hand off in production' );

foreach ( array( 'failed', 'cancelled' ) as $terminal_status ) {
    reset_fixture(); $input = intent( 8 ); $created = OpenTin_Minute_Book_Bridge::sale( request( $input ) );
    $order = wc_get_order( 101 ); $order->set_status( $terminal_status ); $order->update_meta_data( '_intention_status', 'requires_payment_method' ); $order->save();
    $before_stock = $GLOBALS['stock'];
    $terminal = OpenTin_Minute_Book_Bridge::get_sale( request( null, array( 'saleId' => id( 8 ) ) ) );
    check( $terminal['paymentStatus'] === 'cancelled' && ! $terminal['paymentVerified'] && $terminal['paymentUrl'] === null && ! $order->needs_payment(), $terminal_status . ' card status cannot reopen an existing payment link' );
    error_is( 'unpaid', static function () { OpenTin_Minute_Book_Bridge::complete( request( array(), array( 'saleId' => id( 8 ) ) ) ); }, $terminal_status . ' card order cannot hand over stock' );
    check( $GLOBALS['stock'] === $before_stock && count( $GLOBALS['inventory_calls'] ) === 1 && $GLOBALS['payment_calls'] === 0, $terminal_status . ' observation and refused completion have no stock or payment effects' );
    $order->delete_meta_data( '_opentin_inventory_reservation' ); $order->save(); $GLOBALS['stock'][1]['rr'] = 0;
    $cancelled = OpenTin_Minute_Book_Bridge::sale( request( $input ) );
    check( $cancelled['saleId'] === $created['saleId'] && $cancelled['orderId'] === $created['orderId'] && count( $GLOBALS['orders'] ) === 1, $terminal_status . ' retry retains the original sale and Woo order' );
    check( $cancelled['paymentStatus'] === 'cancelled' && $cancelled['paymentUrl'] === null && count( $GLOBALS['inventory_calls'] ) === 1 && $GLOBALS['payment_calls'] === 0, $terminal_status . ' sale retry never reserves or charges again' );
    check( ! $order->needs_payment() && $GLOBALS['stock'][1]['real'] === 10 && $GLOBALS['stock'][1]['rr'] === 0, $terminal_status . ' link cannot pay after release' );
}
OpenTin_Minute_Book_Bridge::routes(); $response = call_user_func( $GLOBALS['routes']['/minute-book/quote']['callback'], request( array( 'items' => array() ) ) );
check( is_wp_error( $response ) && $response->code === 'opentin_mb_invalid_request' && $response->data['status'] === 400, 'HTTP callback provides stable safe error envelope' );
echo 'Bridge contract: ' . $assertions . " assertions passed. Offline fakes; real WordPress/WooPayments staging remains required.\n";
}
