<?php
/** Offline regression: admin auth cookies must obey the same identity revocation as front-end cookies. */
define('ABSPATH', __DIR__ . '/');
define('OPENTIN_WORKSPACE_IDENTITY_ENABLED', true);
define('OPENTIN_WORKSPACE_IDENTITY_ISSUER', 'https://identity.example.test');
function add_filter() {}
function add_action() {}
function is_ssl() { return $GLOBALS['secure']; }
function wp_parse_auth_cookie($unused, $scheme) { return $GLOBALS['cookies'][$scheme] ?? false; }
function get_user_meta($id, $key, $single) { return $GLOBALS['links'][$id] ?? ''; }
function get_user_by($field, $id) { return $GLOBALS['users'][$id] ?? false; }
function user_can($user, $capability) { return in_array($capability, $user->caps, true); }
class WP_User {
    public $ID;
    public $caps = array('manage_opentin_inventory');
    public function __construct($id) { $this->ID = $id; }
    public function exists() { return true; }
}
class WP_Session_Tokens {
    public static $instances = array();
    public $sessions = array();
    public static function get_instance($id) { return self::$instances[$id] ?? (self::$instances[$id] = new self()); }
    public function get($token) { return $this->sessions[$token] ?? array(); }
    public function destroy($token) { unset($this->sessions[$token]); }
}
require __DIR__ . '/../wordpress/opentin-workspace-identity/opentin-workspace-identity.php';
function check($condition, $message) { if (!$condition) throw new RuntimeException($message); }
$link = array('issuer' => OPENTIN_WORKSPACE_IDENTITY_ISSUER, 'subject' => 'synthetic-staff');
$GLOBALS['users'][1] = new WP_User(1);
$manager = WP_Session_Tokens::get_instance(1);

foreach (array('auth' => false, 'secure_auth' => true, 'logged_in' => true) as $scheme => $secure) {
    $GLOBALS['secure'] = $secure;
    $GLOBALS['cookies'] = array($scheme => array('token' => 'synthetic-token'));
    $GLOBALS['links'][1] = $link;
    $manager->sessions['synthetic-token'] = array('opentin_identity' => $link);
    check(OpenTin_Workspace_Identity::validate_session(1) === 1, "$scheme rejected a valid linked session");
    $GLOBALS['links'][1] = '';
    check(OpenTin_Workspace_Identity::validate_session(1) === 0, "$scheme retained a revoked identity session");
    check(!$manager->get('synthetic-token'), "$scheme failed to remove the revoked session");
    $manager->sessions['synthetic-token'] = array('ordinary-password-session' => true);
    check(OpenTin_Workspace_Identity::validate_session(1) === 1, "$scheme blocked independent password recovery");
}
print("WordPress identity cookies: auth, secure_auth and logged_in accept linked sessions, revoke removed links, and preserve password recovery.\n");
