<?php
/** Financial feed contracts with fake WordPress/Woo objects and no network. */
define( 'OPENTIN_MB_FIXTURE_ONLY', true );
require __DIR__ . '/bridge.test.php';

function update_option( $key, $value, $autoload = null ) {
    if ( $key === OpenTin_MB_Financial_Events::ERRORS_OPTION && ( $GLOBALS['wpdb']->lock_depth ?? 0 ) < 1 ) throw new RuntimeException( 'Shared financial diagnostics were written without the advisory lock.' );
    if ( ! empty( $GLOBALS['financial_option_fail'] ) && $key === 'opentin_mb_financial_catch_up_page' ) return false;
    if ( financial_cached_key( $key ) ) {
        $old = get_option( $key, false );
        if ( $old === $value ) return false; // WordPress skips writes when the cached old value is identical.
        if ( false === $old ) return add_option( $key, $value, '', $autoload );
        $stored = financial_stored_option( $value ); $GLOBALS['wpdb']->last_error = '';
        if ( ( $GLOBALS['options'][$key] ?? null ) === $stored ) return false; // A zero-row UPDATE returns before cache maintenance.
        $GLOBALS['options'][$key] = $stored; persist_financial_fixture();
        if ( financial_cut_option_cache( $key, $stored ) ) return false;
        unset( $GLOBALS['option_cache']['notoptions'][$key] ); $GLOBALS['option_cache'][$key] = $stored; return true;
    }
    $GLOBALS['options'][$key] = $value; persist_financial_fixture(); return true;
}
function wp_cache_delete( $key, $group ) { $GLOBALS['cache_invalidations'][] = array( $key, $group ); unset( $GLOBALS['option_cache'][$key] ); return true; }
function add_option( $key, $value, $deprecated = '', $autoload = null ) {
    if ( financial_cached_key( $key ) ) {
        if ( ! isset( $GLOBALS['option_cache']['notoptions'][$key] ) && false !== get_option( $key, false ) ) return false;
        $stored = financial_stored_option( $value ); $GLOBALS['wpdb']->last_error = '';
        if ( ( $GLOBALS['options'][$key] ?? null ) === $stored ) return false;
        $GLOBALS['options'][$key] = $stored; persist_financial_fixture();
        if ( financial_cut_option_cache( $key, $stored ) ) return false;
        unset( $GLOBALS['option_cache']['notoptions'][$key] ); $GLOBALS['option_cache'][$key] = $stored; return true;
    }
    if ( array_key_exists( $key, $GLOBALS['options'] ) ) return false;
    $GLOBALS['options'][$key] = $value; persist_financial_fixture(); return true;
}
function financial_cached_key( $key ) {
    return ! empty( $GLOBALS['financial_option_cache_enabled'] ) && in_array( $key, array( OpenTin_MB_Financial_Events::CATCH_UP_OPTION, OpenTin_MB_Financial_Events::CATCH_UP_PENDING_OPTION ), true );
}
function financial_stored_option( $value ) { return is_bool( $value ) ? ( $value ? '1' : '' ) : (string) $value; }
function financial_cached_option( $key, $fallback ) {
    if ( isset( $GLOBALS['option_cache']['notoptions'][$key] ) ) return $fallback;
    if ( array_key_exists( $key, $GLOBALS['option_cache'] ) ) return $GLOBALS['option_cache'][$key];
    $GLOBALS['wpdb']->last_error = '';
    if ( ( $GLOBALS['financial_option_read_fail'] ?? null ) === $key ) { $GLOBALS['financial_option_read_fail'] = null; $GLOBALS['wpdb']->last_error = 'Synthetic recovery option read failure'; return $fallback; }
    if ( array_key_exists( $key, $GLOBALS['options'] ) ) return $GLOBALS['option_cache'][$key] = financial_stored_option( $GLOBALS['options'][$key] );
    $GLOBALS['option_cache']['notoptions'][$key] = true; return $fallback;
}
function financial_cut_option_cache( $key, $stored ) {
    if ( ( $GLOBALS['financial_option_cache_cut'] ?? null ) !== array( $key, $stored ) ) return false;
    $GLOBALS['financial_option_cache_cut'] = null; return true;
}
function wp_next_scheduled( $hook, $args ) { return $GLOBALS['scheduled'][json_encode( array( $hook, $args ) )] ?? false; }
function wp_schedule_single_event( $time, $hook, $args ) { $GLOBALS['scheduled'][json_encode( array( $hook, $args ) )] = $time; return true; }
class FinancialDB extends FakeDB {
    public $events = array(); public $table_ready = true; public $fail_insert = false; public $cursor = 0; public $lock_depth = 0;
    public function esc_like( $value ) { return $value; }
    public function get_var( $q ) {
        $sql = is_array( $q ) ? $q[0] : $q; $this->last_error = $this->fail_read ? 'fixture-read-failure' : '';
        if ( $this->fail_read ) return null;
        if ( strpos( $sql, 'GET_LOCK' ) !== false ) { if ( $this->busy ) return 0; ++$this->lock_depth; return 1; }
        if ( strpos( $sql, 'RELEASE_LOCK' ) !== false ) { --$this->lock_depth; return 1; }
        if ( strpos( $sql, 'SHOW TABLES LIKE' ) !== false ) {
            if ( ! empty( $GLOBALS['financial_capture_readiness_armed'] ) ) { $GLOBALS['financial_capture_readiness_armed'] = false; $this->last_error = 'Synthetic capture readiness failure'; return null; }
            return $this->table_ready ? $this->prefix . OpenTin_MB_Financial_Events::TABLE : null;
        }
        if ( strpos( $sql, 'last_error IS NOT NULL' ) !== false ) { foreach ( $this->events as $row ) if ( $row['last_error'] !== null ) return $row['cursor']; return null; }
        return parent::get_var( $q );
    }
    public function get_row( $q, $mode ) {
        if ( strpos( $q[0], OpenTin_MB_Financial_Events::TABLE ) !== false ) { $this->last_error = $this->fail_read ? 'fixture-read-failure' : ''; return $this->fail_read ? null : ( $this->events[$q[1][0]] ?? null ); }
        return parent::get_row( $q, $mode );
    }
    public function insert( $table, $row ) {
        if ( strpos( $table, OpenTin_MB_Financial_Events::TABLE ) === false ) return parent::insert( $table, $row );
        if ( ! empty( $GLOBALS['financial_stop_before_insert'] ) ) { echo "before-journal-insert\n"; flush(); while ( true ) usleep( 100000 ); }
        if ( $this->fail_insert || isset( $this->events[$row['event_id']] ) ) return false;
        $row['cursor'] = ++$this->cursor; $this->events[$row['event_id']] = $row; persist_financial_fixture(); return 1;
    }
    public function update( $table, $values, $where ) {
        if ( strpos( $table, OpenTin_MB_Financial_Events::TABLE ) === false ) return parent::update( $table, $values, $where );
        $this->events[$where['event_id']] = array_merge( $this->events[$where['event_id']], $values ); return 1;
    }
    public function get_results( $q, $mode ) {
        $this->last_error = $this->fail_read ? 'fixture-read-failure' : '';
        if ( $this->fail_read ) return null;
        return array_slice( array_values( array_filter( $this->events, static function ( $row ) use ( $q ) { return $row['cursor'] > $q[1][0]; } ) ), 0, $q[1][1] );
    }
}
function financial_fixture() {
    reset_fixture(); $GLOBALS['wpdb'] = new FinancialDB(); $GLOBALS['scheduled'] = $GLOBALS['cache_invalidations'] = array();
    $GLOBALS['financial_queries'] = array(); $GLOBALS['financial_query_fail'] = $GLOBALS['financial_option_fail'] = false;
    $GLOBALS['financial_order_read_fail'] = $GLOBALS['financial_refund_read_fail'] = $GLOBALS['financial_deleted_order'] = null;
    $GLOBALS['financial_capture_readiness_fail'] = $GLOBALS['financial_capture_readiness_armed'] = false;
    $GLOBALS['financial_option_cache_enabled'] = false; $GLOBALS['option_cache'] = array();
    $GLOBALS['financial_option_cache_cut'] = $GLOBALS['financial_option_read_fail'] = null;
    $GLOBALS['options'][OpenTin_MB_Financial_Events::VERSION_OPTION] = OpenTin_MB_Financial_Events::VERSION;
}
function persist_financial_fixture() {
    if ( empty( $GLOBALS['financial_state_path'] ) ) return;
    $state = array(); foreach ( array( 'wpdb', 'orders', 'options', 'scheduled', 'stock', 'payment_calls', 'order_saves' ) as $key ) $state[$key] = $GLOBALS[$key];
    file_put_contents( $GLOBALS['financial_state_path'] . '.tmp', serialize( $state ) );
    rename( $GLOBALS['financial_state_path'] . '.tmp', $GLOBALS['financial_state_path'] );
}
function website_order( $id = 201 ) {
    $order = new WC_Order(); $order->id = $id; $order->status = 'processing'; $order->paid = new FakeDate(); $order->total = 12.50;
    $order->method = 'woocommerce_payments'; $order->transaction = 'pi_verified_' . $id;
    $order->meta = array( '_intent_id' => $order->transaction, '_intention_status' => 'succeeded', '_wcpay_intent_currency' => 'cad', '_wcpay_mode' => 'prod' );
    $GLOBALS['orders'][$id] = $order; return $order;
}
function add_financial_refund( $order, $id = 301, $amount = '2.50' ) {
    $refund = new WC_Order_Refund( $id, $amount ); $refund->parent = $order->id; $refund->refunded_payment = true;
    $order->refunds[] = $refund; $order->refunded += (float) $amount; return $refund;
}
if ( ( $argv[1] ?? '' ) === 'crash-worker' ) {
    define( 'OPENTIN_MB_FINANCIAL_START_AT', '2026-10-01T00:00:00Z' );
    financial_fixture(); $GLOBALS['financial_state_path'] = $argv[2];
    if ( ( $argv[3] ?? '' ) === 'observe' ) {
        add_financial_refund( website_order() ); persist_financial_fixture();
        $GLOBALS['financial_stop_before_insert'] = true; OpenTin_MB_Financial_Events::observe( 201 ); exit( 2 );
    }
    foreach ( unserialize( file_get_contents( $GLOBALS['financial_state_path'] ) ) as $key => $value ) $GLOBALS[$key] = $value;
    $GLOBALS['wpdb']->lock_depth = 0;
    if ( ( $argv[3] ?? '' ) === 'recover-hang' ) { echo "recovery-started\n"; flush(); while ( true ) usleep( 100000 ); }
    $before = array( 'events' => count( $GLOBALS['wpdb']->events ), 'errors' => get_option( OpenTin_MB_Financial_Events::ERRORS_OPTION, array() ), 'scheduled' => count( $GLOBALS['scheduled'] ) );
    $page = OpenTin_MB_Financial_Events::feed( request() );
    $again = OpenTin_MB_Financial_Events::feed( request() );
    echo json_encode( array( 'before' => $before, 'page' => $page, 'again' => $again, 'eventCount' => count( $GLOBALS['wpdb']->events ), 'paymentCalls' => $GLOBALS['payment_calls'], 'orderSaves' => $GLOBALS['order_saves'], 'queries' => $GLOBALS['financial_queries'] ) ) . "\n"; exit( 0 );
}
financial_fixture();
check( ! OpenTin_MB_Financial_Events::ready() && ! OpenTin_Minute_Book_Bridge::status()['capabilities']['financialEvents'], 'feed disabled without explicit cutoff' );
website_order(); OpenTin_MB_Financial_Events::observe( 201 );
check( ! $GLOBALS['wpdb']->events && ! $GLOBALS['scheduled'], 'disabled hooks write and schedule nothing' );
if ( ( $argv[1] ?? '' ) === 'invalid-date' ) {
    define( 'OPENTIN_MB_FINANCIAL_START_AT', '2026-02-30T00:00:00Z' );
    check( ! OpenTin_MB_Financial_Events::ready() && '' === OpenTin_MB_Financial_Events::start_at(), 'normalized invalid calendar date rejected' );
    echo "Financial feed: invalid cutoff rejected.\n"; exit( 0 );
}
define( 'OPENTIN_MB_FINANCIAL_START_AT', '2026-10-01T00:00:00Z' );
function check_capture_recovery( $mode ) {
    financial_fixture();
    $count = $mode === 'repeat-sweep-failure' ? 1 : 101;
    for ( $i = 1; $i <= $count; ++$i ) website_order( $i );
    if ( $mode === 'refund-read-failure' ) {
        // A failed lazy refund read can otherwise resemble an order with no refunds.
        add_financial_refund( $GLOBALS['orders'][101], 999 );
        $GLOBALS['orders'][101]->refunded = 0;
    }
    if ( $count === 101 ) error_is( 'financial_catch_up_pending', static function () { OpenTin_MB_Financial_Events::feed( request() ); }, 'first recovery page remains pending' );
    else {
        OpenTin_MB_Financial_Events::feed( request() );
        check( ! OpenTin_MB_Financial_Events::status()['catchUpPending'], 'baseline repeat sweep starts from previously completed coverage' );
    }
    $saved_page = get_option( OpenTin_MB_Financial_Events::CATCH_UP_OPTION );
    if ( $mode === 'capture-read-failure' || $mode === 'repeat-sweep-failure' ) $GLOBALS['financial_order_read_fail'] = $count;
    elseif ( $mode === 'capture-readiness-failure' ) $GLOBALS['financial_capture_readiness_fail'] = true;
    elseif ( $mode === 'refund-read-failure' ) $GLOBALS['financial_refund_read_fail'] = 101;
    else $GLOBALS['financial_deleted_order'] = 101;
    if ( $mode === 'deleted-order' ) {
        OpenTin_MB_Financial_Events::feed( request() );
        check( count( $GLOBALS['wpdb']->events ) === 100 && ! OpenTin_MB_Financial_Events::status()['catchUpPending'], 'an order deleted after discovery is distinct from an unavailable read' );
    } else {
        error_is( 'financial_unavailable', static function () { OpenTin_MB_Financial_Events::feed( request() ); }, $mode . ' blocks financial coverage success' );
        check( get_option( OpenTin_MB_Financial_Events::CATCH_UP_OPTION ) === $saved_page, 'capture failure preserves the noninitial durable page' );
        check( OpenTin_MB_Financial_Events::status()['catchUpPending'] && OpenTin_MB_Financial_Events::status()['needsAttention'], 'failed capture cannot leave completed recovery status' );
        check( $GLOBALS['wpdb']->lock_depth === 0, 'failure releases nested lock references without hiding the error' );
        $GLOBALS['financial_order_read_fail'] = $GLOBALS['financial_refund_read_fail'] = null;
        $GLOBALS['financial_capture_readiness_fail'] = false;
        if ( $mode === 'refund-read-failure' ) $GLOBALS['orders'][101]->refunded = 2.50;
        OpenTin_MB_Financial_Events::feed( request() );
        $expected = $count + ( $mode === 'refund-read-failure' ? 1 : 0 );
        check( count( $GLOBALS['wpdb']->events ) === $expected && isset( $GLOBALS['wpdb']->events['wc:' . $count . ':paid'] ), 'retry observes the failed order exactly once' );
        if ( $count === 101 ) error_is( 'financial_catch_up_pending', static function () { OpenTin_MB_Financial_Events::feed( request() ); }, 'repeated recovery stays bounded' );
        OpenTin_MB_Financial_Events::feed( request() );
        check( count( $GLOBALS['wpdb']->events ) === $expected && ! OpenTin_MB_Financial_Events::status()['catchUpPending'], 'a repeated sweep adds no duplicate payment or refund' );
    }
}
function check_recovery_option_cache( $mode ) {
    financial_fixture();
    $page_key = OpenTin_MB_Financial_Events::CATCH_UP_OPTION;
    $pending_key = OpenTin_MB_Financial_Events::CATCH_UP_PENDING_OPTION;
    $noninitial = in_array( $mode, array( 'cache-stale-false', 'cache-page-update-cut', 'cache-pending-clear-cut', 'cache-page-read-failure' ), true );
    $count = $noninitial ? 101 : 1;
    for ( $i = 1; $i <= $count; ++$i ) website_order( $i );
    if ( $noninitial ) error_is( 'financial_catch_up_pending', static function () { OpenTin_MB_Financial_Events::feed( request() ); }, 'cache fixture starts on the second recovery page' );
    elseif ( ! in_array( $mode, array( 'cache-pending-insert-cut', 'cache-page-insert-cut' ), true ) ) OpenTin_MB_Financial_Events::feed( request() );
    foreach ( array( $page_key, $pending_key ) as $key ) if ( array_key_exists( $key, $GLOBALS['options'] ) ) $GLOBALS['options'][$key] = financial_stored_option( $GLOBALS['options'][$key] );
    $GLOBALS['financial_option_cache_enabled'] = true;
    if ( $mode === 'cache-stale-false' ) $GLOBALS['option_cache'][$pending_key] = '';
    elseif ( $mode === 'cache-stale-true' ) { $GLOBALS['option_cache'][$pending_key] = true; $GLOBALS['financial_query_fail'] = true; }
    elseif ( $mode === 'cache-status-negative' ) { $GLOBALS['options'][$pending_key] = '1'; $GLOBALS['option_cache']['notoptions'][$pending_key] = true; }
    elseif ( $mode === 'cache-status-stale-true' ) $GLOBALS['option_cache'][$pending_key] = true;
    elseif ( $mode === 'cache-pending-insert-cut' ) $GLOBALS['financial_option_cache_cut'] = array( $pending_key, '1' );
    elseif ( $mode === 'cache-page-insert-cut' ) $GLOBALS['financial_option_cache_cut'] = array( $page_key, '1' );
    elseif ( $mode === 'cache-page-update-cut' ) $GLOBALS['financial_option_cache_cut'] = array( $page_key, '1' );
    elseif ( $mode === 'cache-pending-clear-cut' ) $GLOBALS['financial_option_cache_cut'] = array( $pending_key, '' );
    elseif ( $mode === 'cache-page-read-failure' ) $GLOBALS['financial_option_read_fail'] = $page_key;
    if ( $mode === 'cache-status-negative' || $mode === 'cache-status-stale-true' ) {
        $expected = $mode === 'cache-status-negative';
        check( OpenTin_MB_Financial_Events::status()['catchUpPending'] === $expected, 'status follows the durable recovery marker instead of stale positive or negative cache' );
        return;
    }
    $saved_page = $GLOBALS['options'][$page_key] ?? null;
    if ( $mode === 'cache-stale-true' || $mode === 'cache-page-read-failure' ) {
        error_is( 'financial_unavailable', static function () { OpenTin_MB_Financial_Events::feed( request() ); }, 'failed discovery or progress read remains retryable' );
        check( ( $GLOBALS['options'][$page_key] ?? null ) === $saved_page, 'cache/read failure preserves the durable page' );
        if ( $mode === 'cache-stale-true' ) {
            check( $GLOBALS['options'][$pending_key] === '1', 'failed discovery is durably pending despite a stale true cache skipping update_option' );
            check( OpenTin_MB_Financial_Events::status()['catchUpPending'], 'a new request still sees pending recovery after failed discovery' );
        }
        $GLOBALS['financial_query_fail'] = false; $GLOBALS['financial_option_read_fail'] = null;
    }
    try { $result = OpenTin_MB_Financial_Events::feed( request() ); }
    catch ( OpenTin_MB_Error $error ) { check( false, 'fresh durable options must allow recovery without a spurious ' . $error->slug ); }
    check( is_array( $result ) && count( $GLOBALS['wpdb']->events ) === $count, 'split database/cache recovery posts each payment once' );
    check( $GLOBALS['options'][$page_key] === '1' && $GLOBALS['options'][$pending_key] === '', 'durable recovery page and pending marker are complete' );
    check( ! OpenTin_MB_Financial_Events::status()['catchUpPending'], 'fresh status agrees with durable completion' );
    if ( $count === 101 ) error_is( 'financial_catch_up_pending', static function () { OpenTin_MB_Financial_Events::feed( request() ); }, 'cache recovery remains bounded on repeat' );
    OpenTin_MB_Financial_Events::feed( request() );
    check( count( $GLOBALS['wpdb']->events ) === $count, 'cache recovery replay cannot duplicate payments' );
}
if ( in_array( $argv[1] ?? '', array( 'cache-stale-false', 'cache-stale-true', 'cache-status-negative', 'cache-status-stale-true', 'cache-pending-insert-cut', 'cache-page-insert-cut', 'cache-page-update-cut', 'cache-pending-clear-cut', 'cache-page-read-failure' ), true ) ) {
    check_recovery_option_cache( $argv[1] );
    echo 'Financial option cache ' . $argv[1] . ': ' . $assertions . " assertions passed.\n"; exit( 0 );
}
if ( in_array( $argv[1] ?? '', array( 'capture-read-failure', 'capture-readiness-failure', 'refund-read-failure', 'repeat-sweep-failure', 'deleted-order' ), true ) ) {
    check_capture_recovery( $argv[1] );
    echo 'Financial capture recovery ' . $argv[1] . ': ' . $assertions . " assertions passed.\n"; exit( 0 );
}
check( OpenTin_Minute_Book_Bridge::status()['capabilities']['financialEvents'], 'configured existing table advertises feed' );
$GLOBALS['wpdb']->table_ready = false; check( ! OpenTin_MB_Financial_Events::ready(), 'missing table disables feed' ); $GLOBALS['wpdb']->table_ready = true;
OpenTin_Minute_Book_Bridge::routes();
check( $GLOBALS['routes']['/minute-book/financial-events']['permission_callback'] === array( 'OpenTin_Minute_Book_Bridge', 'permission' ), 'feed retains narrow bridge authentication' );
$GLOBALS['orders'][201]->meta['_intention_status'] = 'pending';
check( null === OpenTin_MB_Financial_Events::capture_order( 201 ), 'manual processing status and date are insufficient' );
$GLOBALS['orders'][201]->meta['_intention_status'] = 'succeeded'; $GLOBALS['orders'][201]->meta['_wcpay_mode'] = 'test';
check( null === OpenTin_MB_Financial_Events::capture_order( 201 ), 'test card payment excluded from accounting' );
$GLOBALS['orders'][201]->meta['_wcpay_mode'] = 'prod';
check( 1 === OpenTin_MB_Financial_Events::capture_order( 201 ) && 0 === OpenTin_MB_Financial_Events::capture_order( 201 ), 'duplicate hooks produce one immutable event' );
$page = OpenTin_Minute_Book_Bridge::financial_events( request() ); $event = $page['events'][0];
check( $event === array( 'cursor'=>1, 'eventId'=>'wc:201:paid', 'kind'=>'payment', 'orderId'=>'201', 'orderNumber'=>'201', 'channel'=>'website', 'sourceSaleId'=>null, 'amountCents'=>1250, 'currency'=>'CAD', 'method'=>'card', 'paymentVerified'=>true, 'occurredAt'=>'2026-10-06T22:00:00Z', 'parentEventId'=>null ), 'exact minimal no-PII payment DTO' );
check( $page['nextCursor'] === 1 && ! $page['hasMore'] && $page['startAt'] === OPENTIN_MB_FINANCIAL_START_AT, 'cursor envelope has configured cutoff' );
add_financial_refund( $GLOBALS['orders'][201] );
check( 1 === OpenTin_MB_Financial_Events::capture_order( 201 ), 'verified refund appended once' );
$page = OpenTin_Minute_Book_Bridge::financial_events( request( null, array( 'after'=>'0', 'per_page'=>'1' ) ) );
check( $page['hasMore'] && $page['nextCursor'] === 1 && count( $page['events'] ) === 1, 'bounded page exposes hasMore' );
$page = OpenTin_Minute_Book_Bridge::financial_events( request( null, array( 'after'=>'1' ) ) ); $refund = $page['events'][0];
check( $refund['kind'] === 'refund' && $refund['parentEventId'] === 'wc:201:paid' && $refund['eventId'] === 'wc:301:refund' && $refund['amountCents'] === 250 && $page['nextCursor'] === 2, 'refund links immutable paid parent' );
check( OpenTin_Minute_Book_Bridge::financial_events( request( null, array( 'after'=>'2' ) ) )['events'] === array(), 'empty page never reimports prior events' );
foreach ( array( '-1', '1.5', '01', '9007199254740992' ) as $bad ) error_is( 'invalid_request', static function () use ( $bad ) { OpenTin_Minute_Book_Bridge::financial_events( request( null, array( 'after'=>$bad ) ) ); }, 'malformed or unsafe cursor rejected' );
error_is( 'invalid_request', static function () { OpenTin_Minute_Book_Bridge::financial_events( request( null, array( 'per_page'=>'101' ) ) ); }, 'unbounded page rejected' );
$GLOBALS['orders'][201]->total = 15;
error_is( 'financial_integrity_conflict', static function () { OpenTin_MB_Financial_Events::capture_order( 201 ); }, 'same event with changed money rejected' );
check( json_decode( $GLOBALS['wpdb']->events['wc:201:paid']['payload_json'], true )['amountCents'] === 1250, 'conflicting retry preserves original money' );
error_is( 'financial_integrity_conflict', static function () { OpenTin_Minute_Book_Bridge::financial_events( request( null, array( 'after'=>'2' ) ) ); }, 'conflict below cursor still blocks silently skipping it' );

financial_fixture(); $order = website_order(); $order->paid->modify( '-1 year' ); add_financial_refund( $order );
check( 1 === OpenTin_MB_Financial_Events::capture_order( 201 ), 'refund after cutoff retained when original payment predates cutoff' );
$page = OpenTin_Minute_Book_Bridge::financial_events( request() );
check( $page['events'][0]['kind'] === 'refund' && $page['events'][0]['parentEventId'] === 'wc:201:paid' && ! isset( $GLOBALS['wpdb']->events['wc:201:paid'] ), 'missing historical parent is explicit for consumer review' );
financial_fixture(); $order = website_order(); add_financial_refund( $order )->refunded_payment = false;
OpenTin_MB_Financial_Events::observe( 201 );
check( count( $GLOBALS['wpdb']->events ) === 1 && ! empty( get_option( OpenTin_MB_Financial_Events::ERRORS_OPTION ) ) && count( $GLOBALS['scheduled'] ) === 1, 'manual refund blocks import and schedules bounded observation retry without failing payment hook' );
error_is( 'financial_needs_attention', static function () { OpenTin_Minute_Book_Bridge::financial_events( request() ); }, 'unverified refund is visible and cursor cannot advance' );
$GLOBALS['orders'][201]->refunds[0]->refunded_payment = true; OpenTin_MB_Financial_Events::observe( 201, 1 );
check( count( OpenTin_Minute_Book_Bridge::financial_events( request() )['events'] ) === 2 && ! get_option( OpenTin_MB_Financial_Events::ERRORS_OPTION ), 'verified retry clears operational error and retains original event' );
financial_fixture(); $order = website_order(); $order->meta[OpenTin_Minute_Book_Bridge::SALE_META] = id();
error_is( 'financial_source_conflict', static function () { OpenTin_MB_Financial_Events::capture_order( 201 ); }, 'spoofed sale ID cannot label website money as Minute Book' );
financial_fixture(); $sale = OpenTin_Minute_Book_Bridge::sale( request( intent( 77, 'cash' ) ) );
OpenTin_MB_Financial_Events::capture_order( (int) $sale['orderId'] ); $event = OpenTin_Minute_Book_Bridge::financial_events( request() )['events'][0];
check( $event['channel'] === 'minute_book' && $event['sourceSaleId'] === id( 77 ) && $event['method'] === 'cash', 'sealed cash journal is trusted source identity for consumer deduplication' );
check( $GLOBALS['payment_calls'] === 1 && $GLOBALS['stock'][1]['real'] === 10, 'feed causes no payment or physical stock mutations' );
$GLOBALS['options'][OpenTin_MB_Financial_Events::START_OPTION] = '2026-09-01T00:00:00Z';
error_is( 'financial_start_changed', static function () { OpenTin_Minute_Book_Bridge::financial_events( request() ); }, 'start date cannot silently change scope' );
financial_fixture(); website_order(); $GLOBALS['wpdb']->fail_insert = true;
OpenTin_MB_Financial_Events::observe( 201 );
check( ! $GLOBALS['wpdb']->events && count( $GLOBALS['scheduled'] ) === 1 && OpenTin_MB_Financial_Events::status()['needsAttention'], 'journal failure remains visible and retryable' );
$GLOBALS['orders'][201]->meta['_intention_status'] = 'pending'; OpenTin_MB_Financial_Events::observe( 201, 1 );
check( OpenTin_MB_Financial_Events::status()['needsAttention'], 'missing proof on retry cannot clear an unresolved journal failure' );
$GLOBALS['orders'][201]->meta['_intention_status'] = 'succeeded';
$GLOBALS['wpdb']->fail_insert = false; OpenTin_MB_Financial_Events::observe( 201, 1 );
check( count( OpenTin_Minute_Book_Bridge::financial_events( request() )['events'] ) === 1, 'retry recovers lost journal insert without duplicated money' );
$GLOBALS['wpdb']->events['wc:201:paid']['payload_json'] = '{}';
error_is( 'financial_integrity_conflict', static function () { OpenTin_Minute_Book_Bridge::financial_events( request() ); }, 'stored body hash corruption stops cursor' );
financial_fixture(); website_order( 201 ); website_order( 202 ); $GLOBALS['wpdb']->fail_insert = true;
OpenTin_MB_Financial_Events::observe( 201 ); OpenTin_MB_Financial_Events::observe( 202 );
check( count( get_option( OpenTin_MB_Financial_Events::ERRORS_OPTION ) ) === 2 && $GLOBALS['wpdb']->lock_depth === 0, 'two failures retain both diagnostics and release every nested lock reference' );
$GLOBALS['wpdb']->fail_insert = false; OpenTin_MB_Financial_Events::observe( 201, 1 );
check( array_keys( get_option( OpenTin_MB_Financial_Events::ERRORS_OPTION ) ) === array( 202 ), 'recovering one order never clears another failed observation' );
error_is( 'financial_needs_attention', static function () { OpenTin_Minute_Book_Bridge::financial_events( request() ); }, 'remaining failure keeps feed blocked' );
OpenTin_MB_Financial_Events::observe( 202, 1 );
check( count( OpenTin_Minute_Book_Bridge::financial_events( request() )['events'] ) === 2 && $GLOBALS['wpdb']->lock_depth === 0 && count( $GLOBALS['cache_invalidations'] ) > 0, 'both recovered events are durable and diagnostics are reread without a stale option cache' );
$GLOBALS['wpdb']->busy = true; OpenTin_MB_Financial_Events::observe( 203, 5 ); $GLOBALS['wpdb']->busy = false;
check( OpenTin_MB_Financial_Events::status()['needsAttention'] && get_option( OpenTin_MB_Financial_Events::BLOCKED_OPTION ), 'exhausted lock acquisition creates a sticky block without overwriting the diagnostic map' );
error_is( 'financial_needs_attention', static function () { OpenTin_Minute_Book_Bridge::financial_events( request() ); }, 'exhausted observation is visible once lock contention clears' );

financial_fixture(); website_order();
$page = OpenTin_MB_Financial_Events::feed( request() );
check( count( $page['events'] ) === 1, 'polling recovers an eligible payment whose observation never persisted' );
check( $GLOBALS['financial_queries'][0] === array( 'type' => 'shop_order', 'status' => array_keys( wc_get_order_statuses() ), 'return' => 'ids', 'orderby' => 'ID', 'order' => 'ASC', 'limit' => 100, 'paged' => 1 ), 'catch-up uses bounded stable order-ID pages through the Woo API' );
check( $GLOBALS['payment_calls'] === 0 && $GLOBALS['order_saves'] === 0, 'catch-up only observes money and never saves orders or issues payments' );
financial_fixture();
for ( $i = 1; $i <= 205; ++$i ) website_order( $i );
check( OpenTin_MB_Financial_Events::status()['catchUpPending'] ?? false, 'status exposes an unscanned recovery scope' );
error_is( 'financial_catch_up_pending', static function () { OpenTin_MB_Financial_Events::feed( request() ); }, 'incomplete recovery cannot return a financial coverage success' );
check( count( $GLOBALS['wpdb']->events ) === 100 && get_option( 'opentin_mb_financial_catch_up_page' ) === 2, 'one poll captures at most one hundred orders and durably advances its scan' );
check( OpenTin_MB_Financial_Events::status()['catchUpPending'] && OpenTin_MB_Financial_Events::status()['needsAttention'], 'status exposes the incomplete durable sweep' );
error_is( 'financial_catch_up_pending', static function () { OpenTin_MB_Financial_Events::feed( request() ); }, 'later incomplete recovery batch still requires retry' );
OpenTin_MB_Financial_Events::feed( request() );
check( count( $GLOBALS['wpdb']->events ) === 205 && get_option( 'opentin_mb_financial_catch_up_page' ) === 1, 'subsequent polls resume and wrap a completed scan' );
check( ! OpenTin_MB_Financial_Events::status()['catchUpPending'], 'completed recovery sweep clears its pending status' );
$GLOBALS['orders'][1]->refunds = array(); add_financial_refund( $GLOBALS['orders'][1], 900 );
error_is( 'financial_catch_up_pending', static function () { OpenTin_MB_Financial_Events::feed( request() ); }, 'a new bounded sweep reports its backlog independently of journal hasMore' );
check( isset( $GLOBALS['wpdb']->events['wc:900:refund'] ) && count( $GLOBALS['wpdb']->events ) === 206, 'repeated sweeps recover refunds added to already scanned orders without duplicating payments' );
financial_fixture(); website_order(); $GLOBALS['financial_query_fail'] = true;
error_is( 'financial_unavailable', static function () { OpenTin_MB_Financial_Events::feed( request() ); }, 'failed discovery blocks feed instead of accepting an empty page' );
check( ! $GLOBALS['wpdb']->events && ! get_option( 'opentin_mb_financial_catch_up_page' ), 'discovery failure retains the durable scan position' );
$GLOBALS['financial_query_fail'] = false; $GLOBALS['financial_option_fail'] = true;
error_is( 'financial_unavailable', static function () { OpenTin_MB_Financial_Events::feed( request() ); }, 'failed scan persistence cannot silently acknowledge catch-up' );
$GLOBALS['financial_option_fail'] = false;
check( count( OpenTin_MB_Financial_Events::feed( request() )['events'] ) === 1, 'retry after failed scan persistence retains exactly one payment' );
financial_fixture(); website_order(); $GLOBALS['financial_query_fail'] = 'db';
error_is( 'financial_unavailable', static function () { OpenTin_MB_Financial_Events::feed( request() ); }, 'database query failure cannot masquerade as a complete empty scan' );
check( ! get_option( 'opentin_mb_financial_catch_up_page' ), 'database query failure preserves scan progress' );
foreach ( array( 'capture-read-failure', 'capture-readiness-failure', 'refund-read-failure', 'repeat-sweep-failure', 'deleted-order' ) as $mode ) check_capture_recovery( $mode );
foreach ( array( 'cache-stale-false', 'cache-stale-true', 'cache-status-negative', 'cache-status-stale-true', 'cache-pending-insert-cut', 'cache-page-insert-cut', 'cache-page-update-cut', 'cache-pending-clear-cut', 'cache-page-read-failure' ) as $mode ) check_recovery_option_cache( $mode );
echo 'Financial feed: ' . $assertions . " assertions passed. Synthetic collaborators only.\n";
