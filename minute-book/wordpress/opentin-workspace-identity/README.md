# OpenTin staff identity adapter

This plugin connects **existing authorized inventory staff** to a shared OpenID Connect issuer. It does not create users, match email addresses, grant inventory capabilities, share passwords, or read WooCommerce API keys. Keep the current WordPress installation and its staff login operating while testing this on an isolated copy.

The maintained [OpenID Connect Generic Client](https://wordpress.org/plugins/daggerhart-openid-connect-generic/) performs the authorization code exchange and JWT signature verification. Version **3.11.3 or later** is required; 3.11.3 was the version inspected for this integration. Pin and retest the plugin before an upgrade. Install the official dependency and this adapter in the isolated WordPress site; neither is installed remotely by this source directory.

The adapter forces explicit staff linking, mandatory configured JWKS, exact issuer matching, PKCE S256, a nonce, a five-minute browser-bound flow, single-use callback state, and inventory-only return paths. The normal WordPress password login remains available for recovery. UserInfo is intentionally disabled: the maintained client passes the verified ID-token claims, including the nonce, into the staff authorization hook.

## Configure an isolated site

Register a separate confidential client for Inventory at the **same issuer** used by Minute Book. Do not reuse a WooCommerce consumer key or secret. Register the exact callback:

```text
https://YOUR-INVENTORY-HOST/wp-admin/admin-ajax.php?action=openid-connect-authorize
```

Keep `alternate_redirect_uri` disabled. In the maintained client's settings, set `client_id`, `client_secret`, `endpoint_login`, `endpoint_token`, `endpoint_jwks`, and, for shared logout, `endpoint_end_session` to the selected issuer's official metadata values. The JWKS endpoint must be present. Register the WordPress home URL as an allowed post-logout return URI.

Set these server-side constants only in the intended environment:

```php
define('OPENTIN_WORKSPACE_IDENTITY_ENABLED', true);
define('OPENTIN_WORKSPACE_IDENTITY_ISSUER', 'https://YOUR-IDENTITY-ISSUER');
```

Omitting the enable flag leaves shared sign-in disabled. HTTP endpoints are rejected except when **both** `WP_ENVIRONMENT_TYPE=local` and `OPENTIN_WORKSPACE_IDENTITY_ALLOW_LOCALHOST=true` are set, and the HTTP host is `localhost`, `127.0.0.1`, or `[::1]`. Never use the synthetic issuer or the local exception on a hosted environment.

Minute Book's independent client uses these environment variables:

| Variable | Value |
| --- | --- |
| `MINUTE_BOOK_OIDC_ENABLED` | `true` only when enabling the configured issuer |
| `MINUTE_BOOK_OIDC_ISSUER` | The exact same issuer identifier |
| `MINUTE_BOOK_OIDC_CLIENT_ID` | Minute Book's separate confidential client ID |
| `MINUTE_BOOK_OIDC_CLIENT_SECRET` | Its separate client secret |
| `MINUTE_BOOK_OIDC_CALLBACK_URL` | `https://YOUR-BOOKS-HOST/api/auth/oidc/callback` |
| `MINUTE_BOOK_OIDC_ALLOW_LOCALHOST` | `true` only for explicit loopback development; rejected in production/Heroku |

Minute Book retains its existing account passwords and owner recovery command. Its `owner`, legacy `staff`, `cashier`, `warehouse`, and `bookkeeper` roles are local permissions; issuer claims do not assign them.

## Explicit account links

Create or select the staff account separately in each application. Inventory requires `manage_opentin_inventory` or `manage_woocommerce`. A customer/subscriber account is rejected, even if its email matches a staff member.

An authenticated WordPress administrator with `manage_options` and a valid `X-WP-Nonce` for `wp_rest` can call:

```text
POST /wp-json/opentin-workspace/v1/identity-links/WORDPRESS_USER_ID
{"issuer":"https://YOUR-IDENTITY-ISSUER","subject":"EXACT-PROVIDER-SUBJECT"}

DELETE /wp-json/opentin-workspace/v1/identity-links/WORDPRESS_USER_ID
```

The subject is the provider's stable `sub`, not an email or a username. Conflicting links are rejected. Linking or unlinking revokes that user's current WordPress sessions. Unlink before changing the identity. Minute Book's owner-only identity link API separately maps the same issuer/subject to its local staff account; that action also revokes its local sessions.

## Shared logout and revocation

Register the provider's signed backchannel logout URLs:

```text
Inventory:   https://YOUR-INVENTORY-HOST/wp-json/opentin-workspace/v1/backchannel-logout
Minute Book: https://YOUR-BOOKS-HOST/api/auth/oidc/backchannel-logout
```

Both accept a form-encoded `logout_token` and verify the configured provider's signature, issuer, audience, event, freshness, and replay identifier. Inventory currently requires `sub` and optionally `sid`; configure and acceptance-test a provider that supplies `sub`. A matching Inventory notification revokes **all WordPress sessions for that staff user**, including password sessions. Minute Book revokes the matching linked identity sessions. Changing/removing an Inventory link or removing inventory capabilities invalidates the linked session; the application never inherits financial permissions from WordPress.

Following an end-session redirect alone is insufficient proof that both applications have logged out. The selected provider must deliver its signed notification to **both** clients. Verify both protected APIs after logout, including an already-open tab. Local owner recovery remains available if the provider is unavailable.

## Verification and release boundary

The local synthetic provider is in `server/local-identity-provider.mjs`; it uses maintained `oidc-provider`, binds only loopback, and refuses production/Heroku. Its synthetic auto-login is a development fixture, not a production identity service. Node identity tests run with `node --test tests/workspace-identity.test.mjs`; the parent workspace's isolated WordPress harness is `development/identity-check.php`.

The full local HTTP journey is `node development/identity-browser-check.mjs` from the parent workspace while its runner is active. It uses fresh cookies to sign into both applications, completes the provider's logout confirmation, and checks that both protected sessions are rejected. The synthetic provider has a narrowly scoped outbound exception for its exact registered loopback logout URLs because the maintained provider normally blocks private/loopback network access. Remote endpoints and production/Heroku use remain rejected. Restarting the synthetic provider discards its keys and sessions; follow the local workspace's reseed and fresh-login steps before repeating this check.

Before live activation, separately verify the selected real provider, exact HTTPS redirects, browser cookie behavior, shared logout delivery, disabled/customer/incorrect-role rejection, key rotation, owner recovery, and account mappings in both applications. Keep the two applications' sessions and authorization independent. Do not activate this adapter on the live store or change the inventory stock authority as part of local development.
