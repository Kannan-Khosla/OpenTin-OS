<?php
/**
 * Plugin Name: OpenTin Workspace Identity
 * Description: Explicit staff-only identity links and browser flow guards for OpenID Connect Generic Client.
 * Version: 0.1.0
 * Requires PHP: 7.4
 * Requires Plugins: daggerhart-openid-connect-generic
 */

defined('ABSPATH') || exit;

final class OpenTin_Workspace_Identity {
    const LINK_META = 'opentin_workspace_identity';
    const SUBJECT_META = 'openid-connect-generic-subject-identity';
    private static $settings;
    private static $flow;

    public static function register() {
        add_filter('openid-connect-generic-settings', array(__CLASS__, 'settings'), 1000);
        add_filter('openid-connect-generic-new-state-value', array(__CLASS__, 'new_state'), 1000);
        add_filter('openid-connect-generic-auth-url', array(__CLASS__, 'authorization_url'), 1000);
        add_filter('openid-connect-generic-alter-request', array(__CLASS__, 'token_request'), 1000, 2);
        add_filter('openid-connect-generic-user-login-test', array(__CLASS__, 'staff_login'), 1000, 2);
        add_filter('openid-connect-generic-client-redirect-to', array(__CLASS__, 'return_url'), 1000);
        add_action('openid-connect-generic-redirect-user-back', array(__CLASS__, 'redirect_after_login'), 1000);
        add_action('openid-connect-generic-update-user-using-current-claim', array(__CLASS__, 'validate_login_user'), 1000, 2);
        add_action('rest_api_init', array(__CLASS__, 'routes'));
        add_filter('determine_current_user', array(__CLASS__, 'validate_session'), 1000);
        add_action('set_logged_in_cookie', array(__CLASS__, 'tag_session'), 1000, 6);
    }

    private static function reject() {
        wp_die('Staff sign-in could not be verified. Start again or use your existing WordPress account.', 'Staff sign-in unavailable', array('response' => 403));
    }

    private static function issuer() {
        return defined('OPENTIN_WORKSPACE_IDENTITY_ISSUER') ? OPENTIN_WORKSPACE_IDENTITY_ISSUER : '';
    }

    private static function safe_endpoint($url) {
        $parts = is_string($url) ? wp_parse_url($url) : false;
        if (!$parts || empty($parts['host']) || isset($parts['user']) || isset($parts['pass']) || isset($parts['fragment'])) return false;
        if (($parts['scheme'] ?? '') === 'https') return true;
        return defined('OPENTIN_WORKSPACE_IDENTITY_ALLOW_LOCALHOST') && OPENTIN_WORKSPACE_IDENTITY_ALLOW_LOCALHOST === true
            && wp_get_environment_type() === 'local' && ($parts['scheme'] ?? '') === 'http'
            && in_array($parts['host'], array('127.0.0.1', 'localhost', '[::1]'), true);
    }

    public static function settings($settings) {
        $settings->create_if_does_not_exist = false;
        $settings->link_existing_users = false;
        $settings->identify_with_username = false;
        $settings->login_type = 'button';
        $settings->scope = 'openid';
        $settings->endpoint_userinfo = '';
        $settings->issuer = self::issuer();
        $settings->enable_logging = false;
        $settings->no_sslverify = false;
        $settings->token_refresh_enable = false;
        $settings->redirect_user_back = true;
        $settings->state_time_limit = 300;
        $settings->enforce_privacy = false;
        $settings->allow_internal_idp = defined('OPENTIN_WORKSPACE_IDENTITY_ALLOW_LOCALHOST') && OPENTIN_WORKSPACE_IDENTITY_ALLOW_LOCALHOST === true && wp_get_environment_type() === 'local';
        self::$settings = $settings;
        return $settings;
    }

    public static function ready() {
        if (!defined('OPENTIN_WORKSPACE_IDENTITY_ENABLED') || OPENTIN_WORKSPACE_IDENTITY_ENABLED !== true || !self::$settings || !class_exists('OpenID_Connect_Generic') || version_compare(OpenID_Connect_Generic::VERSION, '3.11.3', '<')) return false;
        if (!self::safe_endpoint(self::issuer()) || empty(self::$settings->client_id) || empty(self::$settings->client_secret)) return false;
        foreach (array('endpoint_login', 'endpoint_token', 'endpoint_jwks') as $field) if (!self::safe_endpoint(self::$settings->$field)) return false;
        return true;
    }

    private static function random() { return rtrim(strtr(base64_encode(random_bytes(32)), '+/', '-_'), '='); }
    private static function cookie_name() { return is_ssl() ? '__Host-opentin_staff_flow' : 'opentin_staff_flow'; }

    public static function new_state($state_value) {
        if (!self::ready()) return $state_value;
        $state = array_key_first($state_value);
        $browser = self::random();
        $state_value[$state]['opentin'] = array('browser_hash' => hash('sha256', $browser), 'nonce' => self::random(), 'verifier' => self::random(), 'expires_at' => time() + 300);
        setcookie(self::cookie_name(), $browser, array('expires' => time() + 300, 'path' => '/', 'secure' => is_ssl(), 'httponly' => true, 'samesite' => 'Lax'));
        return $state_value;
    }

    public static function authorization_url($url) {
        if (!self::ready()) return wp_login_url();
        parse_str(wp_parse_url($url, PHP_URL_QUERY) ?? '', $query);
        $state = $query['state'] ?? '';
        $saved = get_transient('openid-connect-generic-state--' . $state);
        $flow = $saved[$state]['opentin'] ?? null;
        if (!$flow) self::reject();
        return add_query_arg(array('nonce' => $flow['nonce'], 'code_challenge' => rtrim(strtr(base64_encode(hash('sha256', $flow['verifier'], true)), '+/', '-_'), '='), 'code_challenge_method' => 'S256'), $url);
    }

    public static function token_request($request, $operation) {
        if ($operation !== 'get-authentication-token') return $request;
        if (!self::ready()) self::reject();
        $state = isset($_GET['state']) && is_string($_GET['state']) ? $_GET['state'] : '';
        $browser = $_COOKIE[self::cookie_name()] ?? '';
        if (!preg_match('/^[a-f0-9]{32}$/D', $state) || !is_string($browser) || !preg_match('/^[A-Za-z0-9_-]{43}$/D', $browser)) self::reject();
        $saved = get_transient('openid-connect-generic-state--' . $state);
        $flow = $saved[$state]['opentin'] ?? null;
        if (!$flow || $flow['expires_at'] <= time() || !hash_equals($flow['browser_hash'], hash('sha256', $browser))) self::reject();
        // add_option is atomic across PHP workers; the provider also consumes the code once.
        $claim = 'opentin_identity_claim_' . hash('sha256', $state);
        if (!add_option($claim, time() + 300, '', false)) self::reject();
        wp_schedule_single_event(time() + 600, 'opentin_identity_cleanup_claim', array($claim));
        delete_transient('openid-connect-generic-state--' . $state);
        self::$flow = $flow + array('return_to' => self::return_url($saved[$state]['redirect_to'] ?? home_url('/inventory/')));
        $request['body']['code_verifier'] = $flow['verifier'];
        setcookie(self::cookie_name(), '', array('expires' => time() - 3600, 'path' => '/', 'secure' => is_ssl(), 'httponly' => true, 'samesite' => 'Lax'));
        return $request;
    }

    private static function staff($user) {
        return $user instanceof WP_User && $user->exists() && (user_can($user, 'manage_opentin_inventory') || user_can($user, 'manage_woocommerce'));
    }

    public static function staff_login($allowed, $claims) {
        if (!$allowed || !self::ready() || !self::$flow || !is_array($claims) || ($claims['iss'] ?? '') !== self::issuer() || !is_string($claims['sub'] ?? null) || !is_string($claims['nonce'] ?? null) || !hash_equals(self::$flow['nonce'], $claims['nonce'])) return false;
        $users = get_users(array('meta_key' => self::SUBJECT_META, 'meta_value' => $claims['sub'], 'number' => 2, 'blog_id' => get_current_blog_id()));
        if (count($users) !== 1 || !self::staff($users[0])) return false;
        $link = get_user_meta($users[0]->ID, self::LINK_META, true);
        if (!is_array($link) || ($link['issuer'] ?? '') !== $claims['iss'] || ($link['subject'] ?? '') !== $claims['sub']) return false;
        self::$flow['user_id'] = $users[0]->ID;
        self::$flow['sid'] = is_string($claims['sid'] ?? null) ? $claims['sid'] : null;
        return true;
    }

    public static function validate_login_user($user, $claims) {
        if (!self::$flow || ($user->ID ?? 0) !== (self::$flow['user_id'] ?? 0) || !self::staff($user)) self::reject();
    }

    public static function return_url($value) {
        $safe = wp_validate_redirect($value, home_url('/inventory/'));
        $parts = wp_parse_url($safe); $home = wp_parse_url(home_url('/'));
        $paths = array('/inventory/', '/inventorynew/', '/inventorytest/', '/operations/');
        if (!$parts || ($parts['host'] ?? $home['host']) !== $home['host'] || ($parts['scheme'] ?? $home['scheme']) !== $home['scheme'] || ($parts['port'] ?? null) !== ($home['port'] ?? null) || isset($parts['user']) || isset($parts['pass']) || !in_array($parts['path'] ?? '/', $paths, true)) return home_url('/inventory/');
        return $safe;
    }

    public static function redirect_after_login() {
        wp_safe_redirect(self::$flow['return_to'] ?? home_url('/inventory/'));
        exit;
    }

    public static function tag_session($cookie, $expire, $expiration, $user_id, $scheme, $token) {
        if (!self::$flow || ($user_id !== (self::$flow['user_id'] ?? null))) return;
        $manager = WP_Session_Tokens::get_instance($user_id); $session = $manager->get($token);
        $session['opentin_identity'] = get_user_meta($user_id, self::LINK_META, true);
        $session['opentin_identity_sid'] = self::$flow['sid'] ?? null;
        $manager->update($token, $session);
    }

    public static function validate_session($user_id) {
        if (!$user_id) return $user_id;
        $cookie = wp_parse_auth_cookie('', 'logged_in') ?: wp_parse_auth_cookie('', is_ssl() ? 'secure_auth' : 'auth');
        if (!$cookie || empty($cookie['token'])) return $user_id;
        $manager = WP_Session_Tokens::get_instance($user_id); $session = $manager->get($cookie['token']);
        if (empty($session['opentin_identity'])) return $user_id;
        $current = get_user_meta($user_id, self::LINK_META, true);
        if (defined('OPENTIN_WORKSPACE_IDENTITY_ENABLED') && OPENTIN_WORKSPACE_IDENTITY_ENABLED === true && ($current['issuer'] ?? '') === self::issuer() && self::staff(get_user_by('id', $user_id)) && $current === $session['opentin_identity']) return $user_id;
        $manager->destroy($cookie['token']);
        return 0;
    }

    public static function routes() {
        register_rest_route('opentin-workspace/v1', '/backchannel-logout', array(
            'methods' => 'POST', 'permission_callback' => '__return_true', 'callback' => array(__CLASS__, 'backchannel_logout'),
        ));
        register_rest_route('opentin-workspace/v1', '/identity-links/(?P<id>\d+)', array(
            'methods' => array('POST', 'DELETE'),
            'permission_callback' => function($request) { return current_user_can('manage_options') && wp_verify_nonce($request->get_header('X-WP-Nonce'), 'wp_rest'); },
            'callback' => array(__CLASS__, 'save_link'),
        ));
    }

    public static function logout_url() {
        if (!self::ready() || empty(self::$settings->endpoint_end_session) || !self::safe_endpoint(self::$settings->endpoint_end_session)) return null;
        return add_query_arg(array('client_id' => self::$settings->client_id, 'post_logout_redirect_uri' => home_url('/')), self::$settings->endpoint_end_session);
    }

    public static function backchannel_logout($request) {
        $invalid = new WP_Error('logout_invalid', 'The staff logout notification could not be verified.', array('status' => 401));
        if (!self::ready() || !class_exists('Firebase\\JWT\\JWT') || strlen($request->get_body()) > 20000 || stripos($request->get_header('content-type'), 'application/x-www-form-urlencoded') !== 0) return $invalid;
        if (count(explode('&', $request->get_body())) !== 1 || strpos($request->get_body(), 'logout_token=') !== 0) return $invalid;
        parse_str($request->get_body(), $body); $token = $body['logout_token'] ?? null;
        if (count($body) !== 1 || !is_string($token) || strlen($token) > 16384) return $invalid;
        try {
            // Signature verification belongs to the maintained client's JWT library.
            $cache = 'opentin_logout_jwks_' . hash('sha256', self::$settings->endpoint_jwks);
            $jwks = get_transient($cache);
            if (!$jwks) {
                $args = array('timeout' => 10, 'redirection' => 0, 'limit_response_size' => 65536);
                $response = self::$settings->allow_internal_idp ? wp_remote_get(self::$settings->endpoint_jwks, $args) : wp_safe_remote_get(self::$settings->endpoint_jwks, $args);
                if (is_wp_error($response) || wp_remote_retrieve_response_code($response) !== 200) return $invalid;
                $jwks = json_decode(wp_remote_retrieve_body($response), true);
                if (!is_array($jwks) || !isset($jwks['keys'])) return $invalid;
                set_transient($cache, $jwks, 300);
            }
            $keys = \Firebase\JWT\JWK::parseKeySet($jwks);
            $claims = \Firebase\JWT\JWT::decode($token, $keys);
            $aud = is_array($claims->aud ?? null) ? $claims->aud : array($claims->aud ?? null);
            $event = 'http://schemas.openid.net/event/backchannel-logout';
            if (($claims->iss ?? '') !== self::issuer() || !in_array(self::$settings->client_id, $aud, true) || !is_int($claims->iat ?? null) || $claims->iat < time()-300 || $claims->iat > time()+5 || isset($claims->nonce) || !is_object($claims->events ?? null) || !is_object($claims->events->$event ?? null) || !is_string($claims->jti ?? null) || !$claims->jti || strlen($claims->jti) > 255 || !is_string($claims->sub ?? null) || !$claims->sub || strlen($claims->sub) > 255 || (isset($claims->sid) && (!is_string($claims->sid) || !$claims->sid || strlen($claims->sid)>255))) return $invalid;
            $claim = 'opentin_identity_claim_' . hash('sha256', self::issuer() . "\0logout\0" . $claims->jti);
            if (!add_option($claim, time()+600, '', false)) return array('ok' => true);
            wp_schedule_single_event(time()+900, 'opentin_identity_cleanup_claim', array($claim));
            $users = get_users(array('meta_key' => self::SUBJECT_META, 'meta_value' => $claims->sub, 'number' => 2, 'blog_id' => get_current_blog_id()));
            foreach ($users as $user) {
                $link = get_user_meta($user->ID, self::LINK_META, true);
                if (($link['issuer'] ?? '') !== self::issuer() || ($link['subject'] ?? '') !== $claims->sub) continue;
                $manager = WP_Session_Tokens::get_instance($user->ID);
                foreach ($manager->get_all() as $session) {
                    if (($session['opentin_identity'] ?? null) === $link && (!isset($claims->sid) || ($session['opentin_identity_sid'] ?? null) === $claims->sid)) { $manager->destroy_all(); break; }
                }
            }
            return array('ok' => true);
        } catch (Throwable $error) { return $invalid; }
    }

    public static function save_link($request) {
        $id = (int) $request['id']; $user = get_user_by('id', $id);
        if (!self::staff($user)) return new WP_Error('staff_required', 'Choose an existing authorized inventory staff account.', array('status' => 403));
        if ($request->get_method() === 'DELETE') {
            delete_user_meta($id, self::LINK_META); delete_user_option($id, self::SUBJECT_META); delete_user_meta($id, self::SUBJECT_META);
        } else {
            $body = $request->get_json_params();
            if (!is_array($body) || array_diff(array_keys($body), array('issuer', 'subject')) || ($body['issuer'] ?? '') !== self::issuer() || !self::safe_endpoint(self::issuer()) || !is_string($body['subject'] ?? null) || $body['subject'] === '' || strlen($body['subject']) > 255 || preg_match('/[\x00-\x1f\x7f]/', $body['subject'])) return new WP_Error('identity_invalid', 'Choose an identity from the configured issuer.', array('status' => 400));
            $existing = get_users(array('meta_key' => self::SUBJECT_META, 'meta_value' => $body['subject'], 'number' => 2, 'blog_id' => 0));
            if (count($existing) && (count($existing) !== 1 || $existing[0]->ID !== $id)) return new WP_Error('identity_conflict', 'This identity is already linked.', array('status' => 409));
            $previous = get_user_meta($id, self::LINK_META, true);
            if ($previous && $previous !== $body) return new WP_Error('identity_conflict', 'Unlink the previous identity first.', array('status' => 409));
            update_user_meta($id, self::LINK_META, array('issuer' => $body['issuer'], 'subject' => $body['subject']));
            update_user_meta($id, self::SUBJECT_META, $body['subject']);
            update_user_option($id, self::SUBJECT_META, $body['subject']);
        }
        WP_Session_Tokens::get_instance($id)->destroy_all();
        return array('userId' => $id, 'linked' => $request->get_method() !== 'DELETE');
    }
}

OpenTin_Workspace_Identity::register();
add_action('opentin_identity_cleanup_claim', function($key) {
    if (is_string($key) && preg_match('/^opentin_identity_claim_[a-f0-9]{64}$/D', $key)) delete_option($key);
});
