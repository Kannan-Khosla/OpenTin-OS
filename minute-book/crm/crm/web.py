"""HTTP layer (standard-library WSGI): inbound webhooks, unsubscribe pages and the staff admin UI.

POST /webhooks/woocommerce   WooCommerce order.* / customer.* webhooks (signed)
POST /webhooks/form          website forms (X-CRM-Signature)
POST /webhooks/event         other sources, e.g. a booking plugin or cart events (X-CRM-Signature)
POST /webhooks/resend        Resend delivery events (Svix-signed)
POST /webhooks/twilio        inbound SMS replies, e.g. STOP (X-Twilio-Signature)
GET/POST /u/<token>          unsubscribe page + RFC 8058 one-click unsubscribe
GET  /api/stats              numbers for scripts (staff session, or HTTP Basic with CRM_ADMIN_PASSWORD)
everything else              the admin UI (crm/admin.py): staff sign in at /login
"""
import base64
import hmac
import html
import json
import urllib.parse

from . import admin, auth, ingest, signing
from .errors import ConfigError, SignatureError

MAX_BODY = 1_000_000
esc = html.escape


class HTTPError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def make_app(crm, secrets):
    """secrets: {"woo", "inbound", "resend_webhook", "admin_password", "twilio_token", "setup_token",
    "cookie_secure"} (any may be empty). setup_token lets the first owner sign up at /setup."""
    with crm.lock:
        auth.ensure_schema(crm.db)
    state = {"throttle": auth.Throttle(clock=crm.clock), "setup_token": secrets.get("setup_token")}

    def app(environ, start_response):
        extra = []
        try:
            with crm.lock:
                result = _route(crm, secrets, environ, state)
            status, ctype, body = result[:3]
            extra = list(result[3]) if len(result) > 3 else []
        except SignatureError as exc:
            status, ctype, body = "401 Unauthorized", "application/json", json.dumps({"error": str(exc)})
        except HTTPError as exc:
            status, ctype, body = exc.status, "application/json", json.dumps({"error": str(exc)})
        except (ValueError, KeyError, ConfigError) as exc:
            status, ctype, body = "400 Bad Request", "application/json", json.dumps({"error": str(exc)})
        payload = body.encode() if isinstance(body, str) else body
        headers = [("Content-Type", ctype), ("Content-Length", str(len(payload))),
                   ("X-Content-Type-Options", "nosniff"), ("Referrer-Policy", "no-referrer")]
        if ctype.startswith("text/html"):
            headers += [("Content-Security-Policy", admin.CSP), ("X-Frame-Options", "DENY"),
                        ("Cache-Control", "no-store")]
        if status.startswith("401") and ctype == "application/json" and environ.get("PATH_INFO") == "/api/stats":
            headers.append(("WWW-Authenticate", 'Basic realm="CRM API"'))
        start_response(status, headers + extra)
        return [payload]

    return app


def _body(environ):
    try:
        length = int(environ.get("CONTENT_LENGTH") or 0)
    except ValueError:
        raise HTTPError("400 Bad Request", "bad Content-Length") from None
    if length > MAX_BODY:
        raise HTTPError("413 Payload Too Large", "body too large")
    return environ["wsgi.input"].read(length) if length else b""


def _json(body):
    try:
        data = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise HTTPError("400 Bad Request", "body is not valid JSON") from None
    if not isinstance(data, dict):
        raise HTTPError("400 Bad Request", "JSON body must be an object")
    return data


def _ok(result):
    return "200 OK", "application/json", json.dumps(result)


def _route(crm, secrets, environ, state):
    method = environ["REQUEST_METHOD"]
    path = environ.get("PATH_INFO") or "/"

    if path == "/health":
        return _ok({"ok": True})

    if path == "/webhooks/woocommerce" and method == "POST":
        body = _body(environ)
        if body.startswith(b"webhook_id="):
            return _ok({"ping": True})  # WooCommerce's test ping when a webhook is saved; nothing to process
        signing.verify_woo(secrets.get("woo"), body, environ.get("HTTP_X_WC_WEBHOOK_SIGNATURE"))
        topic = environ.get("HTTP_X_WC_WEBHOOK_TOPIC", "")
        payload = _json(body)
        if topic.startswith("order."):
            event_id = ingest.woo_order(crm, topic, payload)
        elif topic.startswith("customer."):
            event_id = ingest.woo_customer(crm, topic, payload)
        else:
            return "202 Accepted", "application/json", json.dumps({"ignored": topic})
        return _ok({"event_id": event_id, "duplicate": event_id is None, "steps_run": crm.run_due()})

    if path in ("/webhooks/form", "/webhooks/event") and method == "POST":
        body = _body(environ)
        signing.verify_inbound(secrets.get("inbound"), body, environ.get("HTTP_X_CRM_SIGNATURE"))
        payload = _json(body)
        handler = ingest.form_submission if path.endswith("form") else ingest.generic_event
        event_id = handler(crm, payload)
        return _ok({"event_id": event_id, "duplicate": event_id is None, "steps_run": crm.run_due()})

    if path == "/webhooks/resend" and method == "POST":
        body = _body(environ)
        msg_id = environ.get("HTTP_SVIX_ID")
        signing.verify_svix(secrets.get("resend_webhook"), msg_id, environ.get("HTTP_SVIX_TIMESTAMP"), body,
                            environ.get("HTTP_SVIX_SIGNATURE"), now=crm.now())
        event_id = ingest.resend_event(crm, _json(body), msg_id)
        return _ok({"event_id": event_id, "steps_run": crm.run_due()})

    if path == "/webhooks/twilio" and method == "POST":
        body = _body(environ)
        params = dict(urllib.parse.parse_qsl(body.decode("utf-8", "replace"), keep_blank_values=True))
        # Twilio signs the public URL it called, so build it from settings.base_url (works behind a proxy).
        url = (crm.settings.get("base_url") or "").rstrip("/") + path
        signing.verify_twilio(secrets.get("twilio_token"), url, params, environ.get("HTTP_X_TWILIO_SIGNATURE"))
        ingest.sms_inbound(crm, params.get("From", ""), params.get("Body", ""))
        return "200 OK", "text/xml", '<?xml version="1.0" encoding="UTF-8"?><Response></Response>'

    if path.startswith("/u/"):
        return _unsubscribe(crm, method, path[3:])

    if path == "/api/stats" and method == "GET":
        _require_api(crm, secrets, environ)
        return _ok(crm.stats())

    return admin.handle(crm, secrets, environ, state)


def _require_api(crm, secrets, environ):
    """A signed-in staff session, or HTTP Basic with CRM_ADMIN_PASSWORD (for scripts)."""
    user, _ = auth.session_user(crm.db, auth.parse_cookies(environ.get("HTTP_COOKIE")).get(auth.COOKIE), now=crm.now())
    if user:
        return
    password = secrets.get("admin_password")
    header = environ.get("HTTP_AUTHORIZATION", "")
    supplied = ""
    if header.startswith("Basic "):
        try:
            supplied = base64.b64decode(header[6:]).decode().partition(":")[2]
        except (ValueError, UnicodeDecodeError):
            supplied = ""
    if not password or not hmac.compare_digest(supplied.encode(), password.encode()):
        raise HTTPError("401 Unauthorized", "sign in, or use HTTP Basic with CRM_ADMIN_PASSWORD")


# ------------------------------------------------------------------ unsubscribe
def _mask(email):
    name, _, domain = email.partition("@")
    return f"{name[:1]}***@{domain}"


def _page(title, inner):
    return (f"<!doctype html><html><head><meta charset='utf-8'><meta name='viewport' content='width=device-width,"
            f"initial-scale=1'><title>{esc(title)}</title><style>body{{font:16px/1.5 system-ui,sans-serif;"
            f"max-width:880px;margin:32px auto;padding:0 16px;color:#1d1d1f;background:#fff}}table{{border-collapse:"
            f"collapse;width:100%;margin:8px 0 24px;font-size:14px}}td,th{{border-bottom:1px solid #e5e5e5;padding:6px 8px;"
            f"text-align:left;vertical-align:top}}th{{background:#f6f6f6}}code{{font-size:13px}}.muted{{color:#666}}"
            f"button{{font:inherit;padding:8px 16px;cursor:pointer}}</style></head><body>{inner}</body></html>")


def _unsubscribe(crm, method, token):
    business = esc(crm.settings.get("business_name") or "")
    try:
        cid = signing.read_unsub_token(crm.secret, token)
        contact = crm.get_contact(cid)
    except (SignatureError, KeyError):
        return "400 Bad Request", "text/html; charset=utf-8", _page(
            "Link not valid", "<h1>This unsubscribe link isn't valid</h1><p>Reply to any of our emails and we'll "
                              "remove you by hand.</p>")
    if method == "POST":  # the button below, or a mail app's one-click unsubscribe (RFC 8058)
        crm.unsubscribe(cid, source="unsubscribe link")
        return "200 OK", "text/html; charset=utf-8", _page(
            "Unsubscribed", f"<h1>You're unsubscribed</h1><p>{esc(_mask(contact['email']))} won't get marketing "
                            f"email from {business} any more. Order and booking emails still arrive.</p>")
    return "200 OK", "text/html; charset=utf-8", _page(
        "Unsubscribe", f"<h1>Unsubscribe</h1><p>Stop marketing email from {business} to "
                       f"{esc(_mask(contact['email']))}?</p><form method='post'><button type='submit'>"
                       f"Unsubscribe</button></form>")

