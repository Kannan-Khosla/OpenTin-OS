<?php

defined( 'ABSPATH' ) || exit;

/** Immutable, opt-in accounting observations. No stock, payment or refund commands. */
final class OpenTin_MB_Financial_Events {
    const TABLE = 'opentin_minute_book_financial_events';
    const VERSION = '1';
    const VERSION_OPTION = 'opentin_mb_financial_schema';
    const START_OPTION = 'opentin_mb_financial_start_at';
    const ERRORS_OPTION = 'opentin_mb_financial_errors';
    const BLOCKED_OPTION = 'opentin_mb_financial_observation_blocked';
    const RETRY_HOOK = 'opentin_mb_capture_financial_order';
    const CATCH_UP_OPTION = 'opentin_mb_financial_catch_up_page';
    const CATCH_UP_PENDING_OPTION = 'opentin_mb_financial_catch_up_pending';

    private static function table() { global $wpdb; return $wpdb->prefix . self::TABLE; }

    public static function install() {
        global $wpdb;
        require_once ABSPATH . 'wp-admin/includes/upgrade.php';
        $table = self::table(); $charset = $wpdb->get_charset_collate();
        dbDelta( "CREATE TABLE {$table} (
            `cursor` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
            event_id varchar(80) NOT NULL,
            payload_json longtext NOT NULL,
            payload_hash char(64) NOT NULL,
            occurred_at datetime NOT NULL,
            created_at datetime NOT NULL,
            last_error varchar(80) NULL,
            PRIMARY KEY (`cursor`),
            UNIQUE KEY event_id (event_id)
        ) {$charset};" );
        if ( self::table_exists() ) update_option( self::VERSION_OPTION, self::VERSION, false );
    }

    public static function boot() {
        if ( self::VERSION !== get_option( self::VERSION_OPTION, '' ) ) self::install();
        add_action( 'woocommerce_payment_complete', array( __CLASS__, 'observe' ), 100, 1 );
        add_action( 'woocommerce_update_order', array( __CLASS__, 'observe' ), 100, 1 );
        add_action( 'woocommerce_order_refunded', array( __CLASS__, 'observe' ), 100, 1 );
        add_action( self::RETRY_HOOK, array( __CLASS__, 'observe' ), 10, 2 );
    }

    private static function table_exists() {
        global $wpdb;
        return self::table() === $wpdb->get_var( $wpdb->prepare( 'SHOW TABLES LIKE %s', $wpdb->esc_like( self::table() ) ) ) && ! $wpdb->last_error;
    }

    public static function start_at() {
        $value = defined( 'OPENTIN_MB_FINANCIAL_START_AT' ) ? OPENTIN_MB_FINANCIAL_START_AT : '';
        if ( ! is_string( $value ) || ! preg_match( '/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/D', $value ) ) return '';
        $date = DateTimeImmutable::createFromFormat( '!Y-m-d\TH:i:s\Z', $value, new DateTimeZone( 'UTC' ) );
        return $date && $date->format( 'Y-m-d\TH:i:s\Z' ) === $value ? $value : '';
    }

    public static function ready() {
        return '' !== self::start_at() && self::VERSION === get_option( self::VERSION_OPTION, '' ) && self::table_exists();
    }

    public static function status() {
        $start = self::start_at(); $pinned = get_option( self::START_OPTION, '' );
        $pending = '' !== $start && ( 1 !== (int) self::recovery_option( self::CATCH_UP_OPTION, 0 ) || (bool) self::recovery_option( self::CATCH_UP_PENDING_OPTION, false ) );
        return array( 'enabled' => '' !== $start, 'startAt' => $start ?: null, 'ready' => self::ready(), 'catchUpPending' => $pending, 'needsAttention' => $pending || (bool) get_option( self::ERRORS_OPTION, array() ) || (bool) get_option( self::BLOCKED_OPTION, false ) || ( $pinned && $pinned !== $start ) );
    }

    private static function error( $slug, $message, $status = 409 ) { throw new OpenTin_MB_Error( $slug, $message, $status ); }

    private static function lock( $callback ) {
        global $wpdb;
        $key = 'opentin-mb-financial-' . get_current_blog_id();
        if ( '1' !== (string) $wpdb->get_var( $wpdb->prepare( 'SELECT GET_LOCK(%s, 5)', $key ) ) ) self::error( 'financial_busy', 'Financial events are being recorded. Retry this cursor.', 503 );
        try { return $callback(); } finally { $wpdb->get_var( $wpdb->prepare( 'SELECT RELEASE_LOCK(%s)', $key ) ); }
    }

    private static function pin_start() {
        $start = self::start_at(); $saved = get_option( self::START_OPTION, '' );
        if ( $saved && $saved !== $start ) self::error( 'financial_start_changed', 'The accounting start date changed. Reconcile the existing cursor before changing its scope.' );
        if ( ! $saved && ! add_option( self::START_OPTION, $start, '', false ) && $start !== get_option( self::START_OPTION, '' ) ) self::error( 'financial_unavailable', 'The accounting start date could not be saved.', 503 );
    }

    private static function date( $value ) {
        if ( ! ( $value instanceof DateTimeInterface ) ) self::error( 'financial_date_invalid', 'A verified payment date is required.' );
        return gmdate( 'Y-m-d\TH:i:s\Z', $value->getTimestamp() );
    }

    private static function base( $order, $evidence ) {
        $id = (string) $order->get_id(); $number = (string) $order->get_order_number();
        if ( ! preg_match( '/^[1-9][0-9]{0,14}$/D', $id ) || ! preg_match( '/^[A-Za-z0-9][A-Za-z0-9._\/# -]{0,99}$/D', $number ) ) self::error( 'financial_identity_invalid', 'A supported order identity is required.' );
        return array( 'orderId' => $id, 'orderNumber' => $number, 'channel' => $evidence['channel'], 'sourceSaleId' => $evidence['sourceSaleId'], 'amountCents' => $evidence['amountCents'], 'currency' => 'CAD', 'method' => $evidence['method'], 'paymentVerified' => true );
    }

    /** The reporting cutoff applies equally to hooks and recovery scans. */
    public static function capture_order( $order_id ) {
        if ( ! self::start_at() ) return 0;
        if ( ! self::ready() ) self::error( 'financial_unavailable', 'The financial event journal is unavailable. Retry this order.', 503 );
        return self::lock( static function () use ( $order_id ) {
            global $wpdb;
            self::pin_start();
            $order = wc_get_order( $order_id );
            if ( $wpdb->last_error ) self::error( 'financial_unavailable', 'The financial order could not be read. Retry this order.', 503 );
            $evidence = OpenTin_Minute_Book_Bridge::financial_payment_evidence( $order );
            if ( $wpdb->last_error ) self::error( 'financial_unavailable', 'The financial payment evidence could not be read. Retry this order.', 503 );
            if ( ! $evidence ) return null;
            $base = self::base( $order, $evidence ); $count = 0; $observed = false;
            $paid_id = 'wc:' . $base['orderId'] . ':paid'; $paid_at = self::date( $order->get_date_paid() );
            if ( $paid_at >= self::start_at() ) { $count += self::append( array_merge( array( 'eventId' => $paid_id, 'kind' => 'payment' ), $base, array( 'occurredAt' => $paid_at, 'parentEventId' => null ) ) ); $observed = true; }
            $refunds = OpenTin_Minute_Book_Bridge::financial_refund_evidence( $order );
            $refund_records = $order->get_refunds();
            if ( $wpdb->last_error ) self::error( 'financial_unavailable', 'The financial refund records could not be read. Retry this order.', 503 );
            $records = array(); foreach ( $refund_records as $record ) $records[(string) $record->get_id()] = $record;
            foreach ( $refunds['refunds'] as $refund ) {
                $record = $records[$refund['id']]; $occurred_at = self::date( $record->get_date_created() );
                if ( $occurred_at < self::start_at() ) continue;
                if ( ! is_callable( array( $record, 'get_refunded_payment' ) ) || ! $record->get_refunded_payment() ) self::error( 'financial_refund_unverified', 'A refund was recorded without verified money-return evidence. Reconcile it before importing financial events.' );
                $count += self::append( array_merge( array( 'eventId' => 'wc:' . $refund['id'] . ':refund', 'kind' => 'refund' ), $base, array( 'amountCents' => $refund['amountCents'], 'occurredAt' => $occurred_at, 'parentEventId' => $paid_id ) ) );
                $observed = true;
            }
            return $observed ? $count : null;
        } );
    }

    private static function append( $payload ) {
        global $wpdb;
        $table = self::table(); $json = wp_json_encode( $payload ); $hash = hash( 'sha256', $json );
        $existing = $wpdb->get_row( $wpdb->prepare( "SELECT * FROM {$table} WHERE event_id=%s", $payload['eventId'] ), ARRAY_A );
        if ( $wpdb->last_error ) self::error( 'financial_unavailable', 'The financial event journal could not be read.', 503 );
        if ( ! $existing ) {
            $saved = $wpdb->insert( $table, array( 'event_id' => $payload['eventId'], 'payload_json' => $json, 'payload_hash' => $hash, 'occurred_at' => str_replace( array( 'T', 'Z' ), array( ' ', '' ), $payload['occurredAt'] ), 'created_at' => current_time( 'mysql', true ), 'last_error' => null ) );
            if ( false !== $saved ) return 1;
            $existing = $wpdb->get_row( $wpdb->prepare( "SELECT * FROM {$table} WHERE event_id=%s", $payload['eventId'] ), ARRAY_A );
            if ( $wpdb->last_error || ! $existing ) self::error( 'financial_unavailable', 'The financial event could not be durably recorded.', 503 );
        }
        if ( ! empty( $existing['last_error'] ) || ! hash_equals( $existing['payload_hash'], $hash ) || $existing['payload_json'] !== $json ) {
            $wpdb->update( $table, array( 'last_error' => 'duplicate_body_mismatch' ), array( 'event_id' => $payload['eventId'] ) );
            self::error( 'financial_integrity_conflict', 'An existing financial event has conflicting evidence. Its original value was preserved.' );
        }
        return 0;
    }

    /** Payment hooks must never fail the checkout when the accounting journal is unavailable. */
    public static function observe( $order_id, $attempt = 0 ) {
        if ( ! self::start_at() ) return;
        try {
            // MySQL holds a counted reference for capture_order's nested acquisition.
            self::lock( static function () use ( $order_id, $attempt ) {
                try {
                    if ( ! self::ready() ) self::error( 'financial_unavailable', 'The financial event journal is unavailable.', 503 );
                    if ( null === self::capture_order( $order_id ) ) return;
                    $errors = self::current_errors();
                    if ( isset( $errors[(string) $order_id] ) ) { unset( $errors[(string) $order_id] ); update_option( self::ERRORS_OPTION, $errors, false ); }
                } catch ( Throwable $error ) {
                    $errors = self::current_errors();
                    $errors[(string) $order_id] = array( 'code' => $error instanceof OpenTin_MB_Error ? $error->slug : 'financial_unavailable', 'at' => gmdate( 'Y-m-d\TH:i:s\Z' ) );
                    update_option( self::ERRORS_OPTION, $errors, false );
                    self::schedule_retry( $order_id, $attempt );
                }
            } );
        } catch ( Throwable $error ) {
            // Never overwrite the shared error map without its lock. Exhaustion is sticky until reconciled.
            if ( ! self::schedule_retry( $order_id, $attempt ) ) update_option( self::BLOCKED_OPTION, true, false );
        }
    }

    private static function schedule_retry( $order_id, $attempt ) {
        if ( $attempt >= 5 ) return false;
        $args = array( (int) $order_id, (int) $attempt + 1 );
        return wp_next_scheduled( self::RETRY_HOOK, $args ) || wp_schedule_single_event( time() + min( 900, 30 * ( 2 ** $attempt ) ), self::RETRY_HOOK, $args );
    }

    private static function current_errors() {
        // A request may have cached an older option before another process held the lock.
        wp_cache_delete( self::ERRORS_OPTION, 'options' );
        wp_cache_delete( 'notoptions', 'options' );
        $errors = get_option( self::ERRORS_OPTION, array() );
        if ( ! is_array( $errors ) ) self::error( 'financial_integrity_conflict', 'Financial diagnostics require reconciliation.' );
        return $errors;
    }

    private static function recovery_option( $key, $fallback = false ) {
        global $wpdb;
        // Recovery keys are nonautoloaded; stale value and absence caches can survive a worker death.
        wp_cache_delete( $key, 'options' );
        wp_cache_delete( 'notoptions', 'options' );
        $value = get_option( $key, $fallback );
        if ( $wpdb->last_error ) self::error( 'financial_unavailable', 'Financial recovery progress could not be read. Retry this cursor.', 503 );
        return $value;
    }

    private static function catch_up() {
        global $wpdb;
        $page = (string) self::recovery_option( self::CATCH_UP_OPTION, 1 );
        if ( ! preg_match( '/^[1-9][0-9]{0,8}$/D', $page ) ) self::error( 'financial_integrity_conflict', 'Financial recovery progress requires reconciliation.' );
        self::recovery_option( self::CATCH_UP_PENDING_OPTION );
        update_option( self::CATCH_UP_PENDING_OPTION, true, false );
        if ( ! self::recovery_option( self::CATCH_UP_PENDING_OPTION ) ) self::error( 'financial_unavailable', 'Financial recovery status could not be saved. Retry this cursor.', 503 );
        try {
            // Repeat ID-ordered sweeps so lost hooks and later refunds on old orders are rediscovered.
            $ids = wc_get_orders( array( 'type' => 'shop_order', 'status' => array_keys( wc_get_order_statuses() ), 'return' => 'ids', 'orderby' => 'ID', 'order' => 'ASC', 'limit' => 100, 'paged' => (int) $page ) );
        } catch ( Throwable $error ) {
            self::error( 'financial_unavailable', 'Financial recovery could not read orders. Retry this cursor.', 503 );
        }
        if ( $wpdb->last_error || ! is_array( $ids ) || count( $ids ) > 100 ) self::error( 'financial_unavailable', 'Financial recovery returned an invalid order page.', 503 );
        foreach ( $ids as $id ) {
            if ( ! preg_match( '/^[1-9][0-9]{0,14}$/D', (string) $id ) ) self::error( 'financial_unavailable', 'Financial recovery returned an invalid order identity.', 503 );
            self::capture_order( $id );
        }
        $next = count( $ids ) === 100 ? (int) $page + 1 : 1;
        self::recovery_option( self::CATCH_UP_OPTION );
        update_option( self::CATCH_UP_OPTION, $next, false );
        if ( (string) $next !== (string) self::recovery_option( self::CATCH_UP_OPTION, '' ) ) self::error( 'financial_unavailable', 'Financial recovery progress could not be saved. Retry this cursor.', 503 );
        if ( 1 === $next ) {
            self::recovery_option( self::CATCH_UP_PENDING_OPTION );
            update_option( self::CATCH_UP_PENDING_OPTION, false, false );
            if ( self::recovery_option( self::CATCH_UP_PENDING_OPTION ) ) self::error( 'financial_unavailable', 'Financial recovery completion could not be saved. Retry this cursor.', 503 );
        }
        return count( $ids ) === 100;
    }

    public static function feed( $request ) {
        global $wpdb;
        if ( ! self::ready() ) self::error( 'financial_disabled', 'Configure an exact UTC accounting start date and install the financial journal before polling.', 503 );
        $after = (string) ( $request->get_param( 'after' ) ?? '0' ); $limit = (string) ( $request->get_param( 'per_page' ) ?? '100' );
        if ( ! preg_match( '/^(0|[1-9][0-9]{0,15})$/D', $after ) || (float) $after > 9007199254740991 || ! preg_match( '/^[1-9][0-9]{0,2}$/D', $limit ) || (int) $limit > 100 ) self::error( 'invalid_request', 'Use a nonnegative integer cursor and a page size from 1 to 100.', 400 );
        return self::lock( static function () use ( $after, $limit, $wpdb ) {
            self::pin_start(); $table = self::table();
            if ( self::current_errors() || get_option( self::BLOCKED_OPTION, false ) ) self::error( 'financial_needs_attention', 'A financial observation needs reconciliation. The cursor has not advanced.' );
            $conflict = $wpdb->get_var( "SELECT `cursor` FROM {$table} WHERE last_error IS NOT NULL LIMIT 1" );
            if ( $wpdb->last_error ) self::error( 'financial_unavailable', 'Financial event integrity could not be checked.', 503 );
            if ( $conflict ) self::error( 'financial_integrity_conflict', 'A conflicting financial event needs reconciliation. The cursor has not advanced.' );
            if ( self::catch_up() ) self::error( 'financial_catch_up_pending', 'Financial recovery has more orders to check. Retry this cursor before treating the feed as reconciled.' );
            $rows = $wpdb->get_results( $wpdb->prepare( "SELECT * FROM {$table} WHERE `cursor`>%d ORDER BY `cursor` ASC LIMIT %d", (int) $after, (int) $limit + 1 ), ARRAY_A );
            if ( $wpdb->last_error || ! is_array( $rows ) ) self::error( 'financial_unavailable', 'The financial event journal could not be read.', 503 );
            $has_more = count( $rows ) > (int) $limit; $events = array(); $next = (int) $after;
            foreach ( array_slice( $rows, 0, (int) $limit ) as $row ) {
                $payload = json_decode( $row['payload_json'], true ); $cursor = (int) $row['cursor'];
                if ( ! is_array( $payload ) || ! hash_equals( $row['payload_hash'], hash( 'sha256', $row['payload_json'] ) ) || $row['event_id'] !== ( $payload['eventId'] ?? null ) || $cursor <= $next || $cursor > 9007199254740991 ) self::error( 'financial_integrity_conflict', 'A financial event failed its integrity check. The cursor has not advanced.' );
                $events[] = array( 'cursor' => $cursor ) + $payload; $next = $cursor;
            }
            return array( 'events' => $events, 'nextCursor' => $next, 'hasMore' => $has_more, 'startAt' => self::start_at() );
        } );
    }
}
