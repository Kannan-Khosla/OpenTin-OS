# Inventory inside OpenTin OS

The FastAPI application remains a standalone Inventory service. In the combined
deployment it listens on loopback behind the Minute Book Node gateway. The public
browser uses `/inventory/api/*`; the gateway authenticates the existing OS session
and forwards to Python `/api/*`. No WordPress login or WordPress plugin runtime is
involved. WooCommerce remains an optional backend API integration.

Set `OPENTIN_OS_MODE=true`, a supervisor-generated `OPENTIN_OS_INTERNAL_SECRET`
of at least 32 random bytes, and `OPENTIN_INVENTORY_SCHEMA=opentin_inventory`.
The supervisor shares that private secret only with the gateway and Python. It
must not expose Python on an external listener. Before serving traffic, run
`python -m alembic upgrade head` with the same database/schema configuration.
Alembic creates the Inventory schema and records its version inside that schema.
The runtime search path contains only Inventory; existing Minute Book tables and
the `public` schema are excluded. SQLAlchemy permits four connections with no
overflow. OS mode in hosted environments enforces PostgreSQL `sslmode=verify-full`
with `OPENTIN_INVENTORY_DATABASE_CA_FILE` (default Heroku system CA bundle).

Python uses `root_path=/inventory` so OAuth callback URLs retain the public
Inventory prefix. The gateway supplies the canonical public host and scheme and
rewrites Inventory callback redirects into its public workspace.

Every staff request carries `X-OpenTin-Identity`:
`base64url(JSON claims).hex(HMAC-SHA256(encoded payload, internal secret))`.
Claims are `sub` (canonical OS user UUID), `username`, `name`, `role` (`owner` or
`staff`), integer `iat`/`exp`, `aud=opentin-inventory`, uppercase request `method`,
and the decoded Python request `path` without query parameters. The normal
assertion lifetime is 15 seconds and the verifier rejects lifetimes over 30
seconds, expired assertions and timestamps more than five seconds in the future.
The gateway strips browser-supplied identity headers, cookies and authorization
headers, and checks exact browser origin and `X-Minute-Book: 1` on unsafe methods
before signing. Python trusts that signature for the shared mutation boundary;
standalone cookie/session CSRF protection is unchanged.

OS subjects receive durable `os_identities` mappings to separate internal Inventory
users. They never merge with local users by email. Synthetic internal emails have
the form `os-user-<subject>@opentin.ca`; audit actors retain the OS username. These
users have no usable local password. Disabled mapped users cannot access Inventory.
Inventory currently has uniform staff permissions, so specialized OS roles must
be rejected at the gateway until module permissions exist.

In OS mode, local registration/login return 409 and local cookies and
`AUTH_REQUIRED=false` cannot bypass signed identity checks. `/api/auth/me` uses the
signed identity. The gateway handles shared logout and clears the OS cookie;
direct Python logout returns 409 instead of claiming to sign out the OS session.
`/health` remains a minimal internal liveness check. `/ready` retains the full
business readiness checks and may correctly report not-ready before WooCommerce
credentials and operational acceptance are complete.

Only the exact `POST /api/integrations/woocommerce/webhooks/orders` route remains
public through the gateway. It retains the existing WooCommerce body signature,
source-host, topic/event checks and disabled-by-default configuration gate. An
unsigned activation ping can return ready only when the receiver is configured;
it changes no order data. Neighboring routes and other methods require OS sign-in.

This configuration does not import existing WordPress data or enable WooCommerce
stock writes. `OPENTIN_OS_INTEGRATIONS_ENABLED=false` blocks every WooCommerce
HTTP request and webhook ingestion even if credentials or read/write mode were
previously saved in Inventory. Only the deployment supervisor can opt in after
the connection is authorized; database settings cannot bypass this switch.
Data migration and live connections remain separate steps.
