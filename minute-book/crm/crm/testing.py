"""Helpers shared by the tests and the demo: a controllable clock and in-process HTTP calls."""
import io
import json
from datetime import datetime, timezone
from wsgiref.util import setup_testing_defaults

from . import signing, snapshot
from .core import CRM
from .providers import OutboxProvider

DAY, HOUR = 86400, 3600
START = 1790866800  # 2026-10-01 15:00 UTC (09:00 in Calgary)
SECRETS = {"woo": "woo-test-secret", "inbound": "inbound-test-secret",
           "resend_webhook": "whsec_dGVzdC13ZWJob29rLXNlY3JldC0xMjM0NTY=", "admin_password": ""}
DEMO_SETTINGS = {"business_name": "Demo Business (fictional)", "mailing_address": "100 Demo Ave, Calgary, AB T2P 0A0",
                 "website": "https://demo.example", "contact_email": "hello@demo.example",
                 "from_email": "Demo Business <hello@demo.example>", "team_email": "team@demo.example",
                 "booking_url": "https://demo.example/book"}


class FakeClock:
    def __init__(self, start=START):
        self.t = start

    def __call__(self):
        return self.t

    def advance(self, days=0, hours=0, minutes=0):
        self.t += int(days * DAY + hours * HOUR + minutes * 60)


def new_crm(snapshot_name="ecommerce", clock=None, db_path=":memory:", demo_settings=True):
    clock = clock or FakeClock()
    crm = CRM(db_path, OutboxProvider(), "test-secret", clock=clock)
    snapshot.load(crm, snapshot.read(snapshot_name))
    if demo_settings:
        for key, value in DEMO_SETTINGS.items():
            crm.set_setting(key, value)
    return crm, clock


def call(app, method, path, body=b"", headers=None):
    if isinstance(body, (dict, list)):
        body = json.dumps(body).encode()
    environ = {}
    setup_testing_defaults(environ)
    environ.update({"REQUEST_METHOD": method, "PATH_INFO": path, "CONTENT_LENGTH": str(len(body)),
                    "wsgi.input": io.BytesIO(body), "REMOTE_ADDR": "127.0.0.1"})
    for key, value in (headers or {}).items():
        environ["HTTP_" + key.upper().replace("-", "_")] = value
    captured = {}

    def start_response(status, response_headers):
        captured["status"], captured["headers"] = status, dict(response_headers)

    out = b"".join(app(environ, start_response))
    return int(captured["status"].split()[0]), out.decode()


def woo_headers(body, topic, secret=SECRETS["woo"]):
    return {"X-WC-Webhook-Topic": topic, "X-WC-Webhook-Signature": signing.woo_signature(secret, body)}


def inbound_headers(body, secret=SECRETS["inbound"]):
    return {"X-CRM-Signature": signing.inbound_signature(secret, body)}


def svix_headers(body, msg_id, timestamp, secret=SECRETS["resend_webhook"]):
    return {"svix-id": msg_id, "svix-timestamp": str(timestamp),
            "svix-signature": signing.svix_signature(secret, msg_id, str(timestamp), body)}


def woo_order_payload(order_id, email, status, total, created, modified=None, first_name="Sam", optin=None):
    """A trimmed WooCommerce REST v3 order, enough fields for the CRM."""
    iso = lambda ts: datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")
    payload = {"id": order_id, "number": str(order_id), "status": status, "currency": "CAD", "total": f"{total:.2f}",
               "customer_id": 0, "date_created_gmt": iso(created), "date_modified_gmt": iso(modified or created),
               "date_paid_gmt": iso(created) if status in ("processing", "completed") else None,
               "billing": {"first_name": first_name, "last_name": "Example", "email": email, "phone": "403-555-0100",
                           "city": "Calgary", "state": "AB", "postcode": "T2P 0A0", "country": "CA"},
               "line_items": [{"name": "Sample product", "sku": "SKU-1", "product_id": 11, "quantity": 1,
                               "total": f"{total:.2f}"}],
               "coupon_lines": [], "meta_data": []}
    if optin is not None:
        payload["meta_data"].append({"key": "_newsletter_optin", "value": optin})
    return payload
