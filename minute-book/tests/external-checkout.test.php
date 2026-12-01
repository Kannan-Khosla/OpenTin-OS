<?php
/** Focused external checkout tests. Native-shaped local doubles; no store/provider/network. */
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
        if(strpos($q[0],'opentin_minute_book_sales')!==false)return null;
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
    public function managing_stock() { return true; }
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
    public function get_subtotal_tax() { return $this->tax; } public function get_total_tax() { return $this->tax; } public function get_tax_class() { return ''; }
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
    public function get_cart_tax() { return $this->tax; } public function get_shipping_tax() { return 0; } public function get_discount_tax() { return 0; }
    public function get_prices_include_tax() { return false; } public function get_taxable_location() { return array('country'=>'CA','state'=>'AB','postcode'=>'T2P 1J9','city'=>'Calgary'); }
    public function get_address($type) { return array('country'=>'CA','state'=>'AB','postcode'=>'T2P 1J9','city'=>'Calgary'); }
    public function get_order_key() { return 'wc_order_example'; }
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
        OpenTin_Minute_Book_Bridge::guard_order_save( $this ); if(class_exists('OpenTin_MB_External_Checkout')) OpenTin_MB_External_Checkout::guard_order($this);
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
function add_action( ...$args ) {} function add_filter( $name, $callback, $priority = 10, $argc = 1 ) { $GLOBALS['filters'][$name][$priority][] = $callback; }
function remove_filter( $name, $callback, $priority = 10 ) { foreach ( $GLOBALS['filters'][$name][$priority] ?? array() as $key => $value ) if ($value === $callback) unset($GLOBALS['filters'][$name][$priority][$key]); }
function apply_filters($name, $value, ...$args) { $groups=$GLOBALS['filters'][$name]??array(); ksort($groups); foreach($groups as $callbacks) foreach($callbacks as $callback) $value=$callback($value,...$args); return $value; }
function wp_remote_retrieve_response_code($r) {return $r['response']['code']??0;}
function wp_remote_retrieve_body($r) {return $r['body']??'';} function register_activation_hook( ...$args ) {}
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
    $GLOBALS['native_order_queries'][]=$q;
    $orders=array_values($GLOBALS['orders']);
    if(!empty($GLOBALS['hpos'])&&isset($q['meta_query'])){
        $condition=$q['meta_query'][0];
        $orders=array_values(array_filter($orders,fn($o)=>$o->get_meta($condition['key'],true)===$condition['value']));
    }elseif(empty($GLOBALS['hpos'])&&isset($q['meta_key'],$q['meta_value'])){
        $orders=array_values(array_filter($orders,fn($o)=>$o->get_meta($q['meta_key'],true)===$q['meta_value']));
    }
    // CPT deliberately ignores the HPOS-only meta_query, matching the real 11.3.1 defect.
    return array_slice($orders,0,$q['limit']??100);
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


}
namespace Automattic\WooCommerce\Utilities {
    class OrderUtil { public static function custom_orders_table_usage_is_enabled(){return !empty($GLOBALS['hpos']);} }
}
namespace WCPay\Core\Server\Request {
    class Get_Intention {
        private $id; private $order;
        public function get_api(){return 'intentions/'.$this->id;} public function get_method(){return 'GET';}
        public static function create($id) { $r=new self; $r->id=$id; $GLOBALS['sdk_calls'][]='create'; return $r; }
        public function set_hook_args(...$args) { $this->order=$args[0]; $GLOBALS['sdk_calls'][]='set_hook_args'; }
        public function send() {
            $GLOBALS['sdk_calls'][]='send';
            if(!$this->order) throw new \RuntimeException('missing native hook args');
            $api='intentions/'.$this->id;
            apply_filters('wcpay_api_request_params',array('test_mode'=>\WC_Payments::mode()->is_test()),$api,'GET');
            $raw=$GLOBALS['provider'];
            apply_filters('wcpay_api_request_response',array('response'=>array('code'=>200),'body'=>json_encode($raw)),'GET','https://public-api.wordpress.com/wpcom/v2/sites/%d/wcpay/'.$api,$api);
            if(!empty($GLOBALS['sdk_throw'])) throw new \RuntimeException('transport');
            return new \WC_Payments_API_Payment_Intention($raw);
        }
    }
}
namespace {
class WC_Payments_API_Payment_Intention {
    private $r; public function __construct($r) {$this->r=$r;}
    public function get_id(){return $this->r['id'];} public function get_amount(){return $this->r['amount'];}
    public function get_currency(){return strtoupper($this->r['currency']);} public function get_status(){return $this->r['status'];}
    public function get_charge(){return new WC_Payments_API_Charge($this->r['charges']['data'][0]??array());}
}
class WC_Payments_API_Charge {
    private $r; public function __construct($r){$this->r=$r;}
    public function get_id(){return $this->r['id']??null;} public function get_amount_captured(){return $this->r['amount_captured']??null;}
    public function is_captured(){return $this->r['captured']??null;} public function get_paid(){return $this->r['paid']??null;}
    public function get_status(){return $this->r['status']??null;} public function get_currency(){return $this->r['currency']??'';}
    public function get_payment_intent(){return $this->r['payment_intent']??null;}
    public function get_amount_refunded(){return $this->r['amount_refunded']??null;} public function get_refunded(){return $this->r['refunded']??null;}
    public function get_refunds(){return $this->r['refunds']??null;}
}
class WC_Payments {
    public static function mode(){return new class {public function is_test(){return $GLOBALS['test_mode']??true;}};}
    public static function get_account_service(){return new class {public function get_stripe_account_id(){return $GLOBALS['account']??'acct_fixture';}};}
}
define('WCPAY_VERSION_NUMBER','11.3.0'); define('WC_VERSION','11.3.1');
reset_fixture();
$metadata_only=new WC_Order();$metadata_only->set_payment_method('woocommerce_payments');$metadata_only->transaction='pi_copied';
$metadata_only->update_meta_data('_opentin_mb_inventory_authority',array('system'=>'opentin-fastapi'));
$metadata_only->update_meta_data('_intent_id','pi_copied');$metadata_only->update_meta_data('_intention_status','succeeded');$metadata_only->update_meta_data('_wcpay_intent_currency','cad');
$legacy=new ReflectionMethod('OpenTin_Minute_Book_Bridge','card_payment_verified');
check(!$legacy->invoke(null,$metadata_only),'external copied metadata cannot satisfy legacy verifier');
check(class_exists('OpenTin_MB_External_Checkout'), 'commerce v2 routes have an independent native implementation');
$cfg=array('enabled'=>true,'authority'=>array('system'=>'opentin-fastapi','instanceId'=>id(90),'generation'=>1),'commerceInstanceId'=>id(91),'environment'=>'staging','paymentMode'=>'test','accountId'=>'acct_fixture');
$GLOBALS['options']['opentin_mb_external_checkout']=$cfg;
$GLOBALS['filters']=array();$GLOBALS['hpos']=false;
OpenTin_MB_External_Checkout::boot();
OpenTin_MB_External_Checkout::routes();
check(isset($GLOBALS['routes']['/minute-book/commerce-v2/prepare']), 'native prepare registered');
$catalogue=OpenTin_MB_External_Checkout::catalogue(request());
check(count($catalogue['products'])===$catalogue['total']&&!$catalogue['products'][1]['supported']&&$catalogue['products'][1]['stockOwnerId']==='0','unsupported native candidates remain visible so paginated totals stay accurate');
$line=array('productId'=>'1','quantity'=>3,'locationId'=>'51');
$q=OpenTin_MB_External_Checkout::quote(request(array('items'=>array($line))));
check($GLOBALS['orders']===array(),'quote never saves a native order');
$input=array('saleId'=>id(1),'items'=>array($line),'method'=>'card','quoteFingerprint'=>$q['quoteFingerprint']);
$res=array('contract'=>'opentin.checkout-reservation','version'=>2,'proofId'=>'checkout:'.id(1).':reserve','state'=>'reserved','origin'=>'counter','saleId'=>id(1),'authority'=>$cfg['authority'],'commerceInstanceId'=>$cfg['commerceInstanceId'],'environment'=>'staging','stockManifestHash'=>str_repeat('a',64),'localOrderId'=>'41','lines'=>array(array('saleLineId'=>'line-1','localOrderItemId'=>'42','inventoryItemId'=>'43','wooProductId'=>'1','wooVariationId'=>null,'wooStockOwnerId'=>'1','quantity'=>3,'segments'=>array(array('inventoryItemLocationId'=>'51','allocationLineId'=>'44','quantity'=>3)))));
$prepared=OpenTin_MB_External_Checkout::prepare(request(array('request'=>$input,'reservation'=>$res)));
$c=$prepared['commerce']; $hash=OpenTin_MB_External_Checkout::commerce_hash($c);
check($c['lines'][0]['wooOrderItemId']==='1'&&$c['lines'][0]['localOrderItemId']==='42','actual persisted native/local bijection');
check($c['lines'][0]['taxes']['total'][0]['amount']==='1.500000','native six decimal taxes');
check($prepared['sale']['paymentUrl']===null&&!$prepared['sale']['paymentVerified'],'no tender exposed before attachment');
check($GLOBALS['inventory_calls']===array(),'no PHP stock engine dependency');
check(OpenTin_MB_External_Checkout::canonical(OpenTin_MB_External_Checkout::prepare(request(array('request'=>$input,'reservation'=>$res))))===OpenTin_MB_External_Checkout::canonical($prepared),'prepare retry returns stable native seal');
$changed=$input;$changed['items'][0]['quantity']=2;
error_is('sale_conflict',fn()=>OpenTin_MB_External_Checkout::prepare(request(array('request'=>$changed,'reservation'=>$res))),'changed retry conflicts');
$attach=array('contract'=>'opentin.checkout-attachment','version'=>2,'proofId'=>'checkout:'.id(1).':attach','operation'=>'attach','origin'=>'counter','paymentVerified'=>false,'payableAdmission'=>false,'state'=>'attached_reserved','saleId'=>id(1),'authority'=>$cfg['authority'],'commerceInstanceId'=>$cfg['commerceInstanceId'],'environment'=>'staging','stockManifestHash'=>$c['stockManifestHash'],'commerceManifestHash'=>$hash,'reservationProofId'=>$res['proofId'],'localOrderId'=>'41','wooOrderId'=>$c['wooOrderId'],'lines'=>array(array('saleLineId'=>'line-1','localOrderItemId'=>'42','wooOrderItemId'=>$c['lines'][0]['wooOrderItemId'])));
$bad=$attach;$bad['commerceManifestHash']=str_repeat('b',64);
error_is('attachment_conflict',fn()=>OpenTin_MB_External_Checkout::admit(request(array('attachment'=>$bad),array('saleId'=>id(1)))),'wrong attachment rejected');
$admitted=OpenTin_MB_External_Checkout::admit(request(array('attachment'=>$attach),array('saleId'=>id(1))));
check($admitted['paymentUrl']!==null,'native payment URL only after attachment');
$order=wc_get_order(101);$order->update_meta_data('_intent_id','pi_fixture');$order->update_meta_data('_intention_status','succeeded');$order->update_meta_data('_wcpay_mode','test');$order->payment_complete('pi_fixture');
$GLOBALS['provider']=array('id'=>'pi_fixture','amount'=>3150,'currency'=>'cad','status'=>'succeeded','metadata'=>array('order_id'=>'101','order_key'=>'wc_order_example'),'charges'=>array('total_count'=>1,'has_more'=>false,'data'=>array(array('id'=>'ch_fixture','amount'=>3150,'amount_captured'=>3150,'captured'=>true,'paid'=>true,'status'=>'succeeded','currency'=>'cad','payment_intent'=>'pi_fixture','amount_refunded'=>0,'refunded'=>false,'refunds'=>array('total_count'=>0,'has_more'=>false,'data'=>array())))));
$GLOBALS['sdk_calls']=array();
$receipt=OpenTin_MB_External_Checkout::payment_evidence(request(null,array('saleId'=>id(1))));
check($receipt['kind']==='woopayments_captured'&&$receipt['capturedAmountCents']===3150,'independent native capture proof');
check($GLOBALS['sdk_calls']===array('create','set_hook_args','send'),'actual SDK invocation shape');
check(OpenTin_MB_External_Checkout::get_sale(request(null,array('saleId'=>id(1))))['paymentStatus']==='paid','sale status independently reads native capture before exposing verified paid state');
check(OpenTin_MB_External_Checkout::canonical(OpenTin_MB_External_Checkout::payment_evidence(request(null,array('saleId'=>id(1)))))===OpenTin_MB_External_Checkout::canonical($receipt),'first receipt stable');
foreach(array('amount_captured'=>'3150','captured'=>false,'paid'=>false,'amount_refunded'=>1,'refunded'=>true,'payment_intent'=>'pi_wrong','currency'=>'usd') as $field=>$value){
    $old=$GLOBALS['provider']['charges']['data'][0][$field];$GLOBALS['provider']['charges']['data'][0][$field]=$value;
    error_is('payment_unverified',fn()=>OpenTin_MB_External_Checkout::payment_evidence(request(null,array('saleId'=>id(1)))),'reject charge '.$field);
    $GLOBALS['provider']['charges']['data'][0][$field]=$old;
}
$GLOBALS['provider']['charges']['total_count']=2;
error_is('payment_unverified',fn()=>OpenTin_MB_External_Checkout::payment_evidence(request(null,array('saleId'=>id(1)))),'multiple charges rejected');$GLOBALS['provider']['charges']['total_count']=1;
$alter=function($params){$params['test_mode']=false;return $params;};add_filter('wcpay_api_request_params',$alter,20,3);
error_is('payment_unverified',fn()=>OpenTin_MB_External_Checkout::payment_evidence(request(null,array('saleId'=>id(1)))),'effective context checked after request filters');remove_filter('wcpay_api_request_params',$alter,20);
$GLOBALS['sdk_throw']=true;
try{OpenTin_MB_External_Checkout::payment_evidence(request(null,array('saleId'=>id(1))));}catch(Throwable $e){}
$GLOBALS['sdk_throw']=false;
check(empty($GLOBALS['filters']['wcpay_api_request_response'][PHP_INT_MAX]),'scoped observers removed on failure');
$handoff=array('contract'=>'opentin.checkout-handoff','version'=>1,'proofId'=>'checkout:'.id(1).':handoff','saleId'=>id(1),'localOrderId'=>'41','wooOrderId'=>'101','commerceManifestHash'=>$hash,'state'=>'completed','pickId'=>'61','fulfillmentId'=>'62','stockMovementIds'=>array('63'),'auditEventIds'=>array('64'),'paymentReceiptId'=>$receipt['receiptId']);
$done=OpenTin_MB_External_Checkout::complete(request(array('handoff'=>$handoff),array('saleId'=>id(1))));
check($done['fulfillmentStatus']==='completed'&&$GLOBALS['inventory_calls']===array(),'only Inventory handoff completes without PHP stock calls');
check(OpenTin_MB_External_Checkout::allow_native_stock(true,wc_get_order(101))===false,'native stock reduction/restoration disabled');
check(OpenTin_Minute_Book_Bridge::needs_payment(true,wc_get_order(101))===false,'legacy admission delegates external ownership');
// Read-only current capture checks never rewrite the first accepted receipt.
$stored=$GLOBALS['wpdb']->rows[id(1)]['payload'];
$GLOBALS['provider']['charges']['data'][0]['id']='ch_changed';
error_is('payment_unverified',fn()=>OpenTin_MB_External_Checkout::payment_evidence(request(null,array('saleId'=>id(1)))),'changed charge cannot replace first receipt');
check($stored===$GLOBALS['wpdb']->rows[id(1)]['payload'],'historical first receipt immutable after rejected evidence');
$GLOBALS['provider']['charges']['data'][0]['id']='ch_fixture';
$GLOBALS['account']='acct_wrong';
error_is('payment_unverified',fn()=>OpenTin_MB_External_Checkout::payment_evidence(request(null,array('saleId'=>id(1)))),'connected account must match frozen server account');unset($GLOBALS['account']);
$GLOBALS['environment']='production';
error_is('not_ready',fn()=>OpenTin_MB_External_Checkout::payment_evidence(request(null,array('saleId'=>id(1)))),'test evidence disabled in production');$GLOBALS['environment']='staging';
$changed_order=wc_get_order(101);$changed_order->total=99;
error_is('native_mismatch',fn()=>$changed_order->save(),'sealed native total cannot change');
$changed_order=wc_get_order(101);$changed_order->update_meta_data('_intent_id','pi_other');
error_is('payment_unverified',fn()=>$changed_order->save(),'journal refuses a replacement native intent');
$legacy_action=new ReflectionMethod('OpenTin_Minute_Book_Bridge','inventory_action');
error_is('authority_changed',fn()=>$legacy_action->invoke(null,'pick_order',wc_get_order(101),array()),'legacy PHP inventory controller cannot touch external sale');
function external_intent($n,$method){
    global $cfg,$res,$line;
    $q=OpenTin_MB_External_Checkout::quote(request(array('items'=>array($line))));
    $i=array('saleId'=>id($n),'items'=>array($line),'method'=>$method,'quoteFingerprint'=>$q['quoteFingerprint']);
    if($method==='cash')$i['cashReceivedCents']=4000;
    if($method==='etransfer')$i['reference']='bank-confirmed-fixture';
    $r=$res;$r['saleId']=id($n);$r['proofId']='checkout:'.id($n).':reserve';
    return array($i,$r);
}
function external_attachment($commerce){
    $proof=array_intersect_key($commerce,array_flip(array('saleId','origin','authority','commerceInstanceId','environment','stockManifestHash','reservationProofId','localOrderId','wooOrderId')));
    return $proof+array('contract'=>'opentin.checkout-attachment','version'=>2,'operation'=>'attach','proofId'=>'checkout:'.$commerce['saleId'].':attach','state'=>'attached_reserved','paymentVerified'=>false,'payableAdmission'=>false,'commerceManifestHash'=>OpenTin_MB_External_Checkout::commerce_hash($commerce),'lines'=>array_map(fn($l)=>array_intersect_key($l,array_flip(array('saleLineId','localOrderItemId','wooOrderItemId'))),$commerce['lines']));
}
foreach(array('cash','etransfer') as $index=>$method){
    [$i,$r]=external_intent(10+$index,$method);
    $p=OpenTin_MB_External_Checkout::prepare(request(array('request'=>$i,'reservation'=>$r)));
    check(!$p['sale']['paymentVerified']&&$p['sale']['cashReceivedCents']===null&&wc_get_order($p['commerce']['wooOrderId'])->get_date_paid()===null,'no recorded tender before attachment '.$method);
    error_is('payment_unverified',fn()=>OpenTin_MB_External_Checkout::payment_evidence(request(null,array('saleId'=>$i['saleId']))),'unattached tender cannot prove payment');
    $a=external_attachment($p['commerce']);$public=OpenTin_MB_External_Checkout::admit(request(array('attachment'=>$a),array('saleId'=>$i['saleId'])));
    $r1=OpenTin_MB_External_Checkout::payment_evidence(request(null,array('saleId'=>$i['saleId'])));
    check($public['paymentStatus']==='paid'&&$r1['recordedMethod']===$method,'recorded tender after exact attachment '.$method);
    if($method==='cash')check($r1['cashReceivedCents']-$r1['changeCents']===3150,'cash change matches immutable native total');
    check($GLOBALS['inventory_calls']===array(),'recorded tender never calls PHP stock engine');
}
[$i,$r]=external_intent(20,'card');$GLOBALS['wpdb']->fail_map=true;
try{OpenTin_MB_External_Checkout::prepare(request(array('request'=>$i,'reservation'=>$r)));}catch(OpenTin_MB_Error $e){}
$count=count($GLOBALS['orders']);$recovered=OpenTin_MB_External_Checkout::prepare(request(array('request'=>$i,'reservation'=>$r)));
check(count($GLOBALS['orders'])===$count&&$recovered['commerce']['wooOrderId']==='104','lost order-map write recovers tagged native order without duplicate');
[$i,$r]=external_intent(21,'card');$r['lines'][0]['quantity']=2;$count=count($GLOBALS['orders']);
error_is('reservation_conflict',fn()=>OpenTin_MB_External_Checkout::prepare(request(array('request'=>$i,'reservation'=>$r))),'wrong reservation quantity rejected before native writes');
check(count($GLOBALS['orders'])===$count,'invalid reservation creates no native order');
foreach(array(false,true) as $hpos){
    $GLOBALS['hpos']=$hpos;[$i,$r]=external_intent($hpos?23:22,'card');
    $before=count($GLOBALS['orders']);$GLOBALS['native_order_queries']=array();
    $new_sale=OpenTin_MB_External_Checkout::prepare(request(array('request'=>$i,'reservation'=>$r)));
    check(count($GLOBALS['orders'])===$before+1,'unrelated existing sales do not block new '.($hpos?'HPOS':'CPT').' sale');
    $query=$GLOBALS['native_order_queries'][0];
    check($hpos?isset($query['meta_query'])&&!isset($query['meta_key']):isset($query['meta_key'],$query['meta_value'])&&!isset($query['meta_query']),'native metadata query matches active datastore');
    $GLOBALS['wpdb']->rows[$i['saleId']]['order_id']=0;
    $same=OpenTin_MB_External_Checkout::prepare(request(array('request'=>$i,'reservation'=>$r)));
    check($same['commerce']['wooOrderId']===$new_sale['commerce']['wooOrderId']&&count($GLOBALS['orders'])===$before+1,'uncertain order-map recovery selects only its sale in either datastore');
}
[$i,$r]=external_intent(30,'card');$orphan=clone $GLOBALS['orders'][101];$orphan->id=1200;$orphan->update_meta_data('_opentin_minute_book_sale_id',$i['saleId']);$GLOBALS['orders'][1200]=$orphan;
error_is('needs_attention',fn()=>OpenTin_MB_External_Checkout::prepare(request(array('request'=>$i,'reservation'=>$r))),'true tagged orphan still blocks replacement');
check(!isset($GLOBALS['wpdb']->rows[$i['saleId']]),'orphan observation never creates a new claim');
[$i,$r]=external_intent(31,'card');$p=OpenTin_MB_External_Checkout::prepare(request(array('request'=>$i,'reservation'=>$r)));$GLOBALS['wpdb']->rows[$i['saleId']]['order_id']=0;
$duplicate=clone $GLOBALS['orders'][(int)$p['commerce']['wooOrderId']];$duplicate->id=1201;$GLOBALS['orders'][1201]=$duplicate;
error_is('needs_attention',fn()=>OpenTin_MB_External_Checkout::prepare(request(array('request'=>$i,'reservation'=>$r))),'multiple tagged native orders remain uncertain');
check($GLOBALS['wpdb']->rows[$i['saleId']]['order_id']===0,'ambiguous recovery never adopts an arbitrary order');
$GLOBALS['options']['opentin_mb_external_checkout']['enabled']=false;
error_is('not_ready',fn()=>OpenTin_MB_External_Checkout::quote(request(array('items'=>array($line)))),'default disabled no body activation');
echo 'External checkout: '.$assertions." focused assertions passed. Native-shaped offline doubles; actual WP fixture is separate.\n";
}
