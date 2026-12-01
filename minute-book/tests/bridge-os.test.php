<?php
/** Synthetic bridge v2 checks; no WordPress boot, credentials or network. */
namespace OpenTin\InventoryOS {
    class Store {
        public function authority_enabled() { return ! empty( $GLOBALS['os_ready'] ); }
        public function schema_ready() { return true; }
        public function cutover_in_progress() { return ! empty( $GLOBALS['os_cutover'] ); }
        public function table( $name ) { return 'wp_opentin_os_' . $name; }
        public function get_event( $key ) { return $GLOBALS['os_events'][$key] ?? null; }
        public function stock_owner_id( $p ) { return $p->get_stock_managed_by_id(); }
        public function retail_location_id() { return 2; }
        public function retail_stock_rows( $id ) { return array( array( 'location_id' => 2, 'on_hand' => $GLOBALS['os_stock'], 'allocated' => $GLOBALS['os_reserved'] ) ); }
        public function acquire_lock() { return 'os-lock'; }
        public function release_lock() {}
    }
    class Inventory { public function __construct( $store ) {} }
    class Orders {
        public function __construct( $store, $inventory ) {}
        public function commit_allocation( $payload ) { return $this->act( 'allocate', $payload ); }
        public function commit_pick( $payload ) { return $this->act( 'pick', $payload ); }
        public function commit_fulfillment( $payload ) { return $this->act( 'complete', $payload ); }
        private function act( $action, $payload ) {
            $GLOBALS['os_calls'][] = array( $action, $payload );
            if ( ! empty( $GLOBALS['os_noop'] ) ) return array( 'status' => 'posted' );
            $order = \wc_get_order( $payload['order_ids'][0] );
            foreach ( $order->get_items() as $item ) {
                $id = $item->get_id(); $quantity = $item->get_quantity();
                if ( 'allocate' === $action ) {
                    $GLOBALS['os_rows'][$id] = array( 'id' => $id, 'order_id' => $order->get_id(), 'order_item_id' => $id, 'product_id' => $item->get_product()->get_id(), 'stock_product_id' => $item->get_product()->get_stock_managed_by_id(), 'location_id' => 2, 'quantity_allocated' => $quantity, 'quantity_picked' => 0, 'quantity_fulfilled' => 0 );
                    $GLOBALS['os_reserved'] += $quantity;
                } elseif ( 'pick' === $action ) {
                    $GLOBALS['os_rows'][$id]['quantity_picked'] = $quantity; $GLOBALS['os_stock'] -= $quantity; $GLOBALS['os_reserved'] -= $quantity;
                } else { $GLOBALS['os_rows'][$id]['quantity_fulfilled'] = $quantity; }
            }
            if ( 'complete' === $action ) { $order->set_status( 'completed' ); $order->save(); }
            $type = array( 'allocate'=>'allocation', 'pick'=>'pick', 'complete'=>'fulfillment' )[$action];
            $quantity_key = array( 'allocate'=>'total_quantity_allocated', 'pick'=>'total_quantity_picked', 'complete'=>'total_quantity_fulfilled' )[$action];
            $result = array( 'status' => 'posted', 'errors' => array(), $type . '_id'=>9, $quantity_key=>array_sum( array_map( static function ( $item ) { return $item->get_quantity(); }, $order->get_items() ) ) );
            $GLOBALS['os_events'][$payload['idempotency_key']] = array( 'status'=>'completed', 'action_name'=>$type, 'entity_type'=>'order', 'entity_id'=>$order->get_id(), 'after_json'=>json_encode( $result ) );
            return $result;
        }
    }
}
namespace {
    define( 'OPENTIN_MB_FIXTURE_ONLY', true ); define( 'OPENTIN_MB_TEST_NEW_ENGINE', true );
    require __DIR__ . '/bridge.test.php';
    class OSBridgeDB extends FakeDB {
        public function get_row( $q, $mode ) {
            if ( strpos( $q[0], 'opentin_os_locations' ) !== false ) return array( 'id' => 2, 'name' => 'OpenTin Retail', 'warehouse' => 'Retail' );
            if ( strpos( $q[0], 'opentin_os_document_lines' ) !== false ) return array( 'line_count' => 1, 'missing_cost' => $GLOBALS['missing_cost'], 'total_cost' => '12.50' );
            if ( strpos( $q[0], 'opentin_os_documents' ) !== false ) return $q[1][0] === 9 ? array( 'id' => 9, 'document_number' => 'RECE-9', 'supplier' => 'Supplier', 'posted_at' => '2026-10-23 12:00:00', 'created_at' => '2026-10-23 12:00:00' ) : null;
            return parent::get_row( $q, $mode );
        }
        public function get_results( $q, $mode ) { return array_values( array_filter( $GLOBALS['os_rows'], static function ( $row ) use ( $q ) { return $row['order_id'] === $q[1][0]; } ) ); }
    }
    reset_fixture(); $GLOBALS['wpdb'] = new OSBridgeDB();
    $GLOBALS['os_ready'] = true; $GLOBALS['os_stock'] = 10; $GLOBALS['os_reserved'] = 0; $GLOBALS['os_rows'] = $GLOBALS['os_calls'] = $GLOBALS['os_events'] = array(); $GLOBALS['missing_cost'] = 0;
    $GLOBALS['options']['opentin_os_stock_authority'] = 'yes';
    $status = OpenTin_Minute_Book_Bridge::status();
    check( $status['contractVersion'] === 2 && $status['inventory']['authority'] === 'opentin-inventory-os' && $status['inventory']['selectionMode'] === 'location' && $status['capabilities']['createSales'], 'new engine negotiated explicitly' );
    $catalogue = OpenTin_Minute_Book_Bridge::catalogue( request() );
    check( $catalogue['products'][0]['locations'][0] === array( 'id' => '2', 'name' => 'OpenTin Retail', 'warehouse' => 'Retail', 'available' => 10 ) && $catalogue['products'][0]['realAvailable'] === 0, 'no implicit Real/Fake mapping' );
    $selected = array( array( 'productId' => '1', 'quantity' => 3, 'locationId' => '2' ) );
    error_is( 'location_required', static function () { OpenTin_Minute_Book_Bridge::quote( request( array( 'items' => items() ) ) ); }, 'old selector rejected for new authority' );
    error_is( 'invalid_request', static function () use ( $selected ) { $selected[0]['bucket'] = 'real'; OpenTin_Minute_Book_Bridge::quote( request( array( 'items' => $selected ) ) ); }, 'dual selector rejected' );
    error_is( 'location_required', static function () use ( $selected ) { $selected[0]['locationId'] = '1'; OpenTin_Minute_Book_Bridge::quote( request( array( 'items' => $selected ) ) ); }, 'warehouse cannot substitute for retail' );
    $quote = OpenTin_Minute_Book_Bridge::quote( request( array( 'items' => $selected ) ) );
    check( $quote['items'][0]['locationId'] === '2' && ! isset( $quote['items'][0]['bucket'] ), 'quote seals explicit location' );
    $input = array( 'saleId' => id( 50 ), 'items' => $selected, 'method' => 'cash', 'cashReceivedCents' => 4000, 'quoteFingerprint' => $quote['quoteFingerprint'] );
    $sale = OpenTin_Minute_Book_Bridge::sale( request( $input ) );
    check( $sale['paymentStatus'] === 'paid' && $sale['fulfillmentStatus'] === 'reserved' && $GLOBALS['os_stock'] === 10 && $GLOBALS['os_reserved'] === 3, 'reservation leaves physical stock unchanged' );
    OpenTin_Minute_Book_Bridge::sale( request( $input ) );
    check( count( $GLOBALS['os_calls'] ) === 1 && count( $GLOBALS['orders'] ) === 1 && $GLOBALS['payment_calls'] === 1, 'lost create response repeats no stock/payment effect' );
    $complete = OpenTin_Minute_Book_Bridge::complete( request( array(), array( 'saleId' => id( 50 ) ) ) );
    check( $complete['fulfillmentStatus'] === 'completed' && $GLOBALS['os_stock'] === 7 && $GLOBALS['os_reserved'] === 0, 'new engine physical handoff happens once' );
    OpenTin_Minute_Book_Bridge::complete( request( array(), array( 'saleId' => id( 50 ) ) ) );
    check( count( $GLOBALS['os_calls'] ) === 3 && $GLOBALS['os_stock'] === 7, 'replayed completion makes no engine calls' );
    foreach ( array( 'allocate_order', 'pick_order', 'complete_order' ) as $action ) {
        $key = 'mb-' . id( 50 ) . '-' . $action; $saved_event = $GLOBALS['os_events'][$key];
        $GLOBALS['os_events'][$key]['status'] = 'pending';
        check( OpenTin_Minute_Book_Bridge::get_sale( request( null, array( 'saleId'=>id( 50 ) ) ) )['fulfillmentStatus'] === 'needs_attention', 'committed quantities never hide unfinalized ' . $action . ' audit' );
        unset( $GLOBALS['os_events'][$key] );
        check( OpenTin_Minute_Book_Bridge::get_sale( request( null, array( 'saleId'=>id( 50 ) ) ) )['fulfillmentStatus'] === 'needs_attention', 'missing ' . $action . ' proof blocks success' );
        $GLOBALS['os_events'][$key] = $saved_event; $GLOBALS['os_events'][$key]['entity_id'] = 999;
        check( OpenTin_Minute_Book_Bridge::get_sale( request( null, array( 'saleId'=>id( 50 ) ) ) )['fulfillmentStatus'] === 'needs_attention', 'another order audit is not proof' );
        $GLOBALS['os_events'][$key] = $saved_event;
    }
    $order = wc_get_order( 101 ); $item = reset( $order->items ); $item->update_meta_data( '_opentin_mb_location_id', '1' );
    error_is( 'immutable_conflict', static function () use ( $item ) { $item->save(); }, 'sealed location cannot be edited' );
    $reference = OpenTin_Minute_Book_Bridge::receiving_reference( request( null, array( 'id' => '9' ) ) );
    check( $reference['reference']['amountCents'] === 1250 && $reference['reference']['number'] === 'RECE-9', 'receiving uses stored costs' );
    $GLOBALS['missing_cost'] = 1;
    check( ! isset( OpenTin_Minute_Book_Bridge::receiving_reference( request( null, array( 'id' => '9' ) ) )['reference']['amountCents'] ), 'missing receipt cost never becomes an invented amount' );
    error_is( 'not_found', static function () { OpenTin_Minute_Book_Bridge::receiving_reference( request( null, array( 'id' => '10' ) ) ); }, 'missing receipt fails closed' );
    $GLOBALS['os_cutover'] = true;
    check( ! OpenTin_Minute_Book_Bridge::status()['capabilities']['createSales'], 'cutover fence disables new sales' );
    $GLOBALS['os_cutover'] = false; $GLOBALS['os_ready'] = false;
    check( ! OpenTin_Minute_Book_Bridge::status()['inventory']['ready'], 'unbootstrapped engine cannot sell' );
    $GLOBALS['os_ready'] = true; define( 'OPENTIN_INVENTORY_PREVIEW_VERSION', '0.6.2' );
    check( OpenTin_Minute_Book_Bridge::status()['inventory']['authority'] === 'conflict' && ! OpenTin_Minute_Book_Bridge::status()['capabilities']['quote'], 'competing authorities fail closed' );
    echo 'Bridge OS v2: ' . $assertions . " assertions passed. Synthetic collaborators only.\n";
}
