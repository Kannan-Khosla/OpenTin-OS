import base64
import json
import unittest
import urllib.error

from crm import signing
from crm.errors import ConfigError, ProviderError
from crm.providers import Message, ResendProvider
from crm.testing import (SECRETS, call, inbound_headers, new_crm, svix_headers, woo_headers, woo_order_payload)
from crm.web import make_app


class WebhookTests(unittest.TestCase):
    def setUp(self):
        self.crm, self.clock = new_crm()
        self.app = make_app(self.crm, SECRETS)

    def post(self, path, body, headers):
        return call(self.app, "POST", path, body, headers)

    def test_woocommerce_signed_unsigned_and_duplicate(self):
        body = json.dumps(woo_order_payload(5, "w@example.com", "processing", 60, self.clock())).encode()
        status, _ = self.post("/webhooks/woocommerce", body, woo_headers(body, "order.created", secret="wrong"))
        self.assertEqual(status, 401)
        self.assertIsNone(self.crm.find_contact("w@example.com"))  # nothing stored from a bad signature
        status, out = self.post("/webhooks/woocommerce", body, woo_headers(body, "order.created"))
        self.assertEqual((status, json.loads(out)["duplicate"]), (200, False))
        status, out = self.post("/webhooks/woocommerce", body, woo_headers(body, "order.created"))
        self.assertEqual((status, json.loads(out)["duplicate"]), (200, True))

    def test_woocommerce_ping_and_unknown_topic(self):
        self.assertEqual(self.post("/webhooks/woocommerce", b"webhook_id=12", {})[0], 200)
        body = b'{"id": 3}'
        self.assertEqual(self.post("/webhooks/woocommerce", body, woo_headers(body, "product.updated"))[0], 202)

    def test_unconfigured_secret_rejects_everything(self):
        app = make_app(self.crm, {**SECRETS, "woo": ""})
        body = b'{"id": 1}'
        self.assertEqual(call(app, "POST", "/webhooks/woocommerce", body, woo_headers(body, "order.created"))[0], 401)

    def test_form_webhook_runs_automations(self):
        body = json.dumps({"email": "f@example.com", "form": "newsletter", "marketing_consent": True}).encode()
        self.assertEqual(self.post("/webhooks/form", body, {"X-CRM-Signature": "sha256=00"})[0], 401)
        status, out = self.post("/webhooks/form", body, inbound_headers(body))
        self.assertEqual(status, 200)
        self.assertGreater(json.loads(out)["steps_run"], 0)
        self.assertEqual(self.crm.provider.sent[-1][0].to, "f@example.com")

    def test_bad_input_is_400_not_500(self):
        for body in (b"not json", b"[1, 2]", json.dumps({"email": "bad", "form": "x"}).encode()):
            self.assertEqual(self.post("/webhooks/form", body, inbound_headers(body))[0], 400, body)
        body = json.dumps({"type": "DROP TABLE", "email": "a@example.com"}).encode()
        self.assertEqual(self.post("/webhooks/event", body, inbound_headers(body))[0], 400)

    def test_resend_webhook(self):
        cid = self.crm.upsert_contact("r@example.com")
        self.crm.grant_consent(cid, "express", "test")
        self.crm.send_template(cid, "welcome_1", "k")
        pid = self.crm.db.execute("SELECT provider_id FROM emails").fetchone()[0]
        body = json.dumps({"type": "email.bounced", "data": {"email_id": pid, "bounce": {"type": "Permanent"}}}).encode()
        stale = svix_headers(body, "msg_1", self.clock() - 3600)
        self.assertEqual(self.post("/webhooks/resend", body, stale)[0], 401)
        self.assertEqual(self.post("/webhooks/resend", body, svix_headers(body, "msg_1", self.clock()))[0], 200)
        self.assertEqual(self.crm.get_contact(cid)["suppressed_reason"], "hard bounce")

    def test_unsubscribe_flow(self):
        cid = self.crm.upsert_contact("u@example.com")
        self.crm.grant_consent(cid, "express", "test")
        token = signing.unsub_token(self.crm.secret, cid)
        status, page = call(self.app, "GET", f"/u/{token}")
        self.assertEqual(status, 200)
        self.assertIn("u***@example.com", page)
        self.assertIsNone(self.crm.get_contact(cid)["unsubscribed_at"])  # GET alone never unsubscribes
        status, _ = call(self.app, "POST", f"/u/{token}", b"List-Unsubscribe=One-Click")
        self.assertEqual(status, 200)
        self.assertFalse(self.crm.get_contact(cid)["marketable"])
        self.assertEqual(call(self.app, "POST", f"/u/{cid}.forged")[0], 400)

    def test_admin_needs_a_login(self):
        # The admin UI is behind staff logins now (tests/test_admin.py covers it in depth).
        self.crm.upsert_contact("<script>@example.com")
        self.assertEqual(call(self.app, "GET", "/")[0], 303)            # no users yet: to /setup
        self.assertEqual(call(self.app, "GET", "/contacts/1")[0], 303)
        locked = make_app(self.crm, {**SECRETS, "admin_password": "pw"})
        auth = "Basic " + base64.b64encode(b"admin:pw").decode()
        self.assertEqual(call(locked, "GET", "/api/stats")[0], 401)
        self.assertEqual(call(locked, "GET", "/api/stats", headers={"Authorization": auth})[0], 200)
        self.assertEqual(call(locked, "GET", "/", headers={"Authorization": auth})[0], 303)  # the API password isn't a login


class FakeResponse:
    def __init__(self, payload):
        self.payload = payload

    def read(self):
        return json.dumps(self.payload).encode()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class ResendProviderTests(unittest.TestCase):
    def msg(self):
        return Message(to="delivered@resend.dev", sender="Demo <onboarding@resend.dev>", subject="Hi", html="<p>x</p>",
                       text="x", headers={"List-Unsubscribe": "<https://x/u/1.a>"}, tags={"template": "welcome 1"})

    def test_builds_the_request_resend_expects(self):
        seen = []

        def opener(req, timeout):
            seen.append(req)
            return FakeResponse({"id": "re_123"})

        sleeps = []
        provider = ResendProvider("re_test_key", opener=opener, sleep=sleeps.append, clock=lambda: 100.0)
        self.assertEqual(provider.send(self.msg(), "enr1:s2"), "re_123")
        self.assertEqual(provider.send(self.msg(), "enr1:s3"), "re_123")
        req = seen[0]
        body = json.loads(req.data)
        self.assertEqual((req.full_url, req.get_method()), ("https://api.resend.com/emails", "POST"))
        self.assertEqual(req.get_header("Authorization"), "Bearer re_test_key")
        self.assertEqual(req.get_header("Idempotency-key"), "enr1:s2")
        self.assertEqual(body["to"], ["delivered@resend.dev"])
        self.assertEqual(body["tags"], [{"name": "template", "value": "welcome_1"}])
        self.assertEqual(sleeps, [0.2])  # second call waited to respect the rate limit
        self.assertNotIn("re_test_key", repr(provider))

    def test_http_error_becomes_provider_error(self):
        def opener(req, timeout):
            raise urllib.error.HTTPError(req.full_url, 422, "Unprocessable", {}, __import__("io").BytesIO(b'{"message":"bad from"}'))

        with self.assertRaises(ProviderError) as ctx:
            ResendProvider("k", opener=opener).send(self.msg(), "x")
        self.assertIn("422", str(ctx.exception))

    def test_needs_a_key(self):
        with self.assertRaises(ConfigError):
            ResendProvider("")

    def test_failed_send_is_recorded_not_raised(self):
        crm, _ = new_crm()

        class Failing:
            live = False

            def send(self, msg, key):
                raise ProviderError("Resend HTTP 500: boom")

        crm.provider = Failing()
        cid = crm.upsert_contact("p@example.com")
        crm.grant_consent(cid, "express", "test")
        self.assertEqual(crm.send_template(cid, "welcome_1", "k")[1], "failed")
        self.assertEqual(crm.db.execute("SELECT error FROM emails").fetchone()[0], "Resend HTTP 500: boom")


if __name__ == "__main__":
    unittest.main()
