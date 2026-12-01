<?php

defined( 'ABSPATH' ) || exit;

/** Adapts the existing Inventory OS services; it never writes stock totals itself. */
final class OpenTin_MB_OS_Inventory {
    private $store;
    private $orders;

    public function __construct() {
        $this->store = new \OpenTin\InventoryOS\Store();
        $this->orders = new \OpenTin\InventoryOS\Orders( $this->store, new \OpenTin\InventoryOS\Inventory( $this->store ) );
    }

    public static function available() {
        return class_exists( 'OpenTin\\InventoryOS\\Store' ) && class_exists( 'OpenTin\\InventoryOS\\Orders' ) && class_exists( 'OpenTin\\InventoryOS\\Inventory' );
    }

    public static function ready() {
        if ( ! self::available() ) return false;
        $store = new \OpenTin\InventoryOS\Store();
        return $store->authority_enabled() && $store->schema_ready() && ! $store->cutover_in_progress();
    }

    public function preload_bucket_states( $ids ) {}

    public function product_payload( $product ) {
        global $wpdb;
        $owner = $this->store->stock_owner_id( $product );
        $location_id = $this->store->retail_location_id();
        $location = $wpdb->get_row( $wpdb->prepare( "SELECT id,name,warehouse FROM {$this->store->table('locations')} WHERE id=%d AND active=1", $location_id ), ARRAY_A );
        $rows = $this->store->retail_stock_rows( $owner );
        $stock = null;
        foreach ( $rows as $row ) { if ( (int) $row['location_id'] === $location_id ) $stock = $row; }
        $valid = $location && $stock && is_numeric( $stock['on_hand'] ) && is_numeric( $stock['allocated'] ) && is_finite( (float) $stock['on_hand'] ) && is_finite( (float) $stock['allocated'] ) && (float) $stock['on_hand'] >= (float) $stock['allocated'] && (float) $stock['allocated'] >= 0;
        $available = $valid ? (float) $stock['on_hand'] - (float) $stock['allocated'] : 0;
        $valid = $valid && $available === (float) (int) $available;
        return array( 'managedProductId' => $owner, 'initialized' => (bool) $stock, 'bucketConsistent' => (bool) $valid, 'availableQuantity' => $valid ? (int) $available : 0, 'selectionMode' => 'location', 'locations' => $valid ? array( array( 'id' => (string) $location_id, 'name' => (string) $location['name'], 'warehouse' => (string) $location['warehouse'], 'available' => (int) $available ) ) : array() );
    }

    public function workflow( $order, $manifest ) {
        global $wpdb;
        $audits = array();
        foreach ( array( 'allocate_order' => 'allocation', 'pick_order' => 'pick', 'complete_order' => 'fulfillment' ) as $action => $type ) {
            $event = $this->store->get_event( 'mb-' . $manifest['saleId'] . '-' . $action );
            if ( $wpdb->last_error || ( $event && ! $this->applied_audit( $event, $type, $order, $manifest ) ) ) return 'needs_attention';
            $audits[$type] = (bool) $event;
        }
        $rows = $wpdb->get_results( $wpdb->prepare( "SELECT * FROM {$this->store->table('allocations')} WHERE order_id=%d AND status<>'released' ORDER BY id ASC", $order->get_id() ), ARRAY_A );
        if ( $wpdb->last_error ) return 'needs_attention';
        if ( ! $rows ) return 'completed' === $order->get_status() || array_filter( $audits ) ? 'needs_attention' : 'unallocated';
        if ( ! $audits['allocation'] ) return 'needs_attention';
        $expected = $manifest['lines']; $all_reserved = $all_picked = $all_fulfilled = true;
        foreach ( $rows as $row ) {
            $line = $expected[(int) $row['order_item_id']] ?? null;
            if ( ! $line || (int) $row['product_id'] !== (int) $line['productId'] || (int) $row['stock_product_id'] !== (int) $line['stockOwnerId'] || (int) $row['location_id'] !== (int) ( $line['locationId'] ?? 0 ) || (float) $row['quantity_allocated'] !== (float) $line['quantity'] ) return 'needs_attention';
            $picked = (float) $row['quantity_picked']; $fulfilled = (float) $row['quantity_fulfilled']; $quantity = (float) $line['quantity'];
            if ( ! is_finite( $picked ) || ! is_finite( $fulfilled ) || $picked < 0 || $picked > $quantity || $fulfilled < 0 || $fulfilled > $picked ) return 'needs_attention';
            $all_reserved = $all_reserved && 0.0 === $picked && 0.0 === $fulfilled;
            $all_picked = $all_picked && $quantity === $picked && 0.0 === $fulfilled;
            $all_fulfilled = $all_fulfilled && $quantity === $picked && $quantity === $fulfilled;
            unset( $expected[(int) $row['order_item_id']] );
        }
        if ( $expected ) return 'needs_attention';
        if ( $all_fulfilled ) return $audits['pick'] && $audits['fulfillment'] && in_array( $order->get_status(), array( 'completed', 'refunded', 'cancelled', 'failed' ), true ) ? 'completed' : 'needs_attention';
        if ( $all_picked ) return $audits['pick'] && ! $audits['fulfillment'] ? 'picked' : 'needs_attention';
        return $all_reserved && ! $audits['pick'] && ! $audits['fulfillment'] ? 'reserved' : 'needs_attention';
    }

    private function applied_audit( $event, $type, $order, $manifest ) {
        if ( 'completed' !== ( $event['status'] ?? '' ) || 'order' !== ( $event['entity_type'] ?? '' ) || (int) ( $event['entity_id'] ?? 0 ) !== $order->get_id() || $type !== ( $event['action_name'] ?? '' ) ) return false;
        $result = json_decode( $event['after_json'] ?? '', true );
        $quantities = array( 'allocation' => 'total_quantity_allocated', 'pick' => 'total_quantity_picked', 'fulfillment' => 'total_quantity_fulfilled' );
        $quantity = array_sum( array_column( $manifest['lines'], 'quantity' ) );
        return is_array( $result ) && 'posted' === ( $result['status'] ?? '' ) && isset( $result['errors'] ) && array() === $result['errors'] && (int) ( $result[$type . '_id'] ?? 0 ) > 0 && (float) ( $result[$quantities[$type]] ?? -1 ) === (float) $quantity;
    }

    public function action( $action, $order, $row ) {
        if ( OpenTin_MB_External_Checkout::is_external( $order ) ) throw new OpenTin_MB_Error( 'authority_changed', 'External orders use only the authenticated Inventory handoff.', 409 );
        $manifest = json_decode( $row['manifest'], true );
        foreach ( $manifest['lines'] as $line ) {
            if ( (int) ( $line['locationId'] ?? 0 ) !== $this->store->retail_location_id() ) throw new OpenTin_MB_Error( 'inventory_failure', 'This sale location is not the configured retail stock pool.', 409 );
        }
        $methods = array( 'allocate_order' => 'commit_allocation', 'pick_order' => 'commit_pick', 'complete_order' => 'commit_fulfillment' );
        $method = $methods[$action] ?? null;
        if ( ! $method ) throw new OpenTin_MB_Error( 'inventory_failure', 'Unsupported inventory action.', 409 );
        $result = $this->orders->$method( array( 'order_ids' => array( $order->get_id() ), 'idempotency_key' => 'mb-' . $row['sale_id'] . '-' . $action, 'allow_partial' => false, 'notes' => 'Minute Book sale ' . $row['sale_id'] ) );
        if ( is_wp_error( $result ) || 'posted' !== ( $result['status'] ?? '' ) || ! empty( $result['errors'] ) ) throw new OpenTin_MB_Error( 'inventory_failure', 'Inventory could not verify this step. Reconcile the existing sale.', 409 );
    }

    public function lock( $callback ) {
        $lock = $this->store->acquire_lock( 'stock-mutation', 5 );
        if ( ! $lock ) throw new OpenTin_MB_Error( 'sale_busy', 'Inventory is busy. Retry this sale ID.', 409 );
        try { return $callback(); } finally { $this->store->release_lock( $lock ); }
    }
}
