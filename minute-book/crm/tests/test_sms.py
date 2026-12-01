"""SMS: consent rules, sending, the Twilio provider (fake opener only), inbound keywords, Twilio
signatures, the database migration, and SMS validation. Nothing here talks to the network."""
import base64
import hashlib
import hmac
import io
import json
import os
import sqlite3
import tempfile
import unittest
import urllib.error
import urllib.parse

from crm import db, ingest, signing, snapshot
from crm.core import CRM, normalize_phone
from crm.errors import ConfigError, ProviderError, SignatureError
from crm.providers import OutboxProvider, SmsMessage, SmsOutboxProvider, TwilioProvider
from crm.testing import DAY, HOUR, new_crm


def add_sms_template(crm, key, kind, body):
    crm.db.execute("INSERT INTO sms_templates(key, kind, body) VALUES (?, ?, ?)", (key, kind, body))


def sms_rows(crm):
    return [dict(r) for r in crm.db.execute("SELECT * FROM sms ORDER BY id")]


class SmsTestCase(unittest.TestCase):
    def setUp(self):
        self.crm, self.clock = new_crm()
        self.crm.db.execute("UPDATE automations SET active = 0")
        add_sms_template(self.crm, "promo", "marketing", "Hi {{first_name|there}}, new arrivals are in.")
        add_sms_template(self.crm, "order_ready", "transactional", "Hi {{first_name|there}}, order #{{event.data.number}} is ready.")
        add_sms_template(self.crm, "team_ping", "internal", "New lead: {{first_name}} {{phone}}")

    def contact(self, email="kim@example.com", phone="403-555-0123", consent=None):
        cid = self.crm.upsert_contact(email, first_name="Kim", phone=phone)
        if consent == "express":
            self.crm.grant_consent(cid, "express", "test")
        elif consent == "implied":
            self.crm.grant_consent(cid, "implied", "purchase", expires_at=self.clock() + 10 * DAY)
        return cid


class ConsentTests(SmsTestCase):
    def check(self, cid, kind):
        return self.crm.can_sms(self.crm.get_contact(cid), kind)

    def test_rules(self):
        self.assertEqual(self.check(self.contact("a@example.com", phone=None), "transactional"), (False, "no phone number"))
        self.assertFalse(self.check(self.contact("b@example.com", phone="ext 12"), "transactional")[0])  # not E.164
        nobody = self.contact("c@example.com")
        self.assertEqual(self.check(nobody, "marketing"), (False, "no consent"))
        self.assertEqual(self.check(nobody, "transactional"), (True, "transactional"))  # transactional skips consent
        self.assertEqual(self.check(self.contact("d@example.com", consent="express"), "marketing"), (True, "express consent"))
        implied = self.contact("e@example.com", consent="implied")
        self.assertEqual(self.check(implied, "marketing"), (True, "implied consent"))
        self.clock.advance(days=11)
        self.assertEqual(self.check(implied, "marketing"), (False, "implied consent expired"))
        self.assertFalse(self.check(nobody, "internal")[0])

    def test_stop_and_suppression_always_win(self):
        cid = self.contact(consent="express")
        self.crm.sms_unsubscribe(cid, "test")
        self.assertEqual(self.check(cid, "marketing"), (False, "replied STOP to texts"))
        self.assertEqual(self.check(cid, "transactional"), (False, "replied STOP to texts"))
        self.crm.sms_resubscribe(cid, "test")
        self.assertTrue(self.check(cid, "marketing")[0])
        self.crm.suppress(cid, "spam complaint")
        self.assertEqual(self.check(cid, "transactional"), (False, "suppressed (spam complaint)"))

    def test_email_unsubscribe_also_stops_marketing_texts_only(self):
        cid = self.contact(consent="express")
        self.crm.unsubscribe(cid, "link")
        self.assertEqual(self.check(cid, "marketing"), (False, "unsubscribed"))
        self.assertTrue(self.check(cid, "transactional")[0])

    def test_start_never_grants_marketing_consent(self):
        cid = self.contact()
        self.crm.sms_unsubscribe(cid, "test")
        self.crm.sms_resubscribe(cid, "test")
        self.assertEqual(self.check(cid, "marketing"), (False, "no consent"))


class SendTests(SmsTestCase):
    def test_body_names_the_sender_and_ends_with_opt_out(self):
        cid = self.contact(consent="express")
        sms_id, status = self.crm.send_sms_template(cid, "promo", "k1")
        self.assertEqual(status, "sent")
        msg, key = self.crm.sms_provider.sent[-1]
        self.assertEqual((msg.to, key), ("+14035550123", "k1"))
        self.assertEqual(msg.body, "Demo Business (fictional): Hi Kim, new arrivals are in. Reply STOP to opt out.")
        row = sms_rows(self.crm)[0]
        self.assertEqual((row["id"], row["status"], row["body"], row["provider_id"], row["to_phone"]),
                         (sms_id, "sent", msg.body, "sms_outbox_1", "+14035550123"))
        self.assertIn("sms.sent", [e["type"] for e in self.crm.timeline(cid)])

    def test_transactional_merges_event_data_and_still_has_opt_out(self):
        cid = self.contact()
        self.crm.send_sms_template(cid, "order_ready", "k", event={"data": {"number": 1042}})
        self.assertEqual(self.crm.sms_provider.sent[-1][0].body,
                         "Demo Business (fictional): Hi Kim, order #1042 is ready. Reply STOP to opt out.")

    def test_internal_goes_to_staff_without_opt_out_line(self):
        cid = self.contact()
        self.crm.send_sms_template(cid, "team_ping", "k", to="(403) 555-0999")
        msg, _ = self.crm.sms_provider.sent[-1]
        self.assertEqual((msg.to, msg.body), ("+14035550999", "New lead: Kim +14035550123"))
        with self.assertRaises(ConfigError):
            self.crm.send_sms_template(cid, "team_ping", "k2")  # internal needs a staff number
        with self.assertRaises(ConfigError):
            self.crm.send_sms_template(cid, "promo", "k3", to="+14035550999")  # customer texts never go to staff
        with self.assertRaises(ConfigError):
            self.crm.send_sms_template(cid, "nope", "k4")

    def test_no_consent_is_skipped_and_logged_not_sent(self):
        cid = self.contact()
        _, status = self.crm.send_sms_template(cid, "promo", "k")
        self.assertEqual(status, "skipped")
        row = sms_rows(self.crm)[0]
        self.assertEqual((row["status"], row["error"], row["body"]), ("skipped", "no consent", None))
        self.assertEqual(self.crm.sms_provider.sent, [])
        self.assertIn("sms.skipped", [e["type"] for e in self.crm.timeline(cid)])

    def test_idempotency_key_prevents_double_send(self):
        cid = self.contact(consent="express")
        self.assertEqual(self.crm.send_sms_template(cid, "promo", "same")[1], "sent")
        self.assertEqual(self.crm.send_sms_template(cid, "promo", "same")[1], "duplicate")
        self.assertEqual(len(self.crm.sms_provider.sent), 1)

    def test_provider_failure_is_recorded_not_raised(self):
        class Failing:
            live = False

            def send(self, msg, key):
                raise ProviderError("Twilio HTTP 400: invalid To")

        self.crm.sms_provider = Failing()
        cid = self.contact(consent="express")
        self.assertEqual(self.crm.send_sms_template(cid, "promo", "k")[1], "failed")
        self.assertEqual(sms_rows(self.crm)[0]["error"], "Twilio HTTP 400: invalid To")

    def test_live_provider_refuses_placeholder_settings(self):
        crm, _ = new_crm(demo_settings=False)
        add_sms_template(crm, "promo", "marketing", "Hi")
        crm.sms_provider.live = True  # pretend it's Twilio
        cid = crm.upsert_contact("p@example.com", phone="4035550100")
        crm.grant_consent(cid, "express", "test")
        with self.assertRaises(ConfigError):
            crm.send_sms_template(cid, "promo", "k")
        self.assertEqual(crm.sms_provider.sent, [])

    def test_refuses_without_sender_identification(self):
        self.crm.set_setting("mailing_address", "")
        cid = self.contact(consent="express")
        with self.assertRaises(ConfigError):
            self.crm.send_sms_template(cid, "promo", "k")

    def test_default_sms_provider_is_a_dry_run(self):
        crm = CRM(":memory:", OutboxProvider(), "s")
        self.assertIsInstance(crm.sms_provider, SmsOutboxProvider)
        self.assertFalse(crm.sms_provider.live)


class AutomationTests(SmsTestCase):
    def test_booking_flow_texts_the_reminder_24h_before(self):
        crm, clock = new_crm("services-booking")
        start = clock() + 5 * DAY
        for email, phone, ext in (("riley@example.com", "403-555-0142", "b1"), ("nophone@example.com", None, "b2")):
            ingest.generic_event(crm, {"type": "booking.created", "email": email, "first_name": "Riley",
                                       "phone": phone, "external_id": ext,
                                       "data": {"service": "Brand shoot", "start_at": start, "start_label": "Tue 10:00"}})
        crm.run_due()
        self.assertEqual(crm.sms_provider.sent, [])
        clock.t = start - 24 * HOUR - 60
        crm.run_due()
        self.assertEqual(crm.sms_provider.sent, [])  # not before the reminder time
        clock.t = start - 24 * HOUR
        crm.run_due()
        [(msg, key)] = crm.sms_provider.sent
        self.assertEqual(msg.to, "+14035550142")
        self.assertEqual(msg.body, "Demo Business (fictional): Hi Riley, a reminder that your Brand shoot is on Tue 10:00. "
                                   "Anything changed? Email hello@demo.example. Reply STOP to opt out.")
        rows = {r["to_phone"]: (r["status"], r["error"], r["automation_key"]) for r in sms_rows(crm)}
        self.assertEqual(rows["+14035550142"], ("sent", None, "booking_flow"))
        self.assertEqual(rows[None], ("skipped", "no phone number", "booking_flow"))
        self.assertTrue(key.startswith("enr") and key.endswith(":s6"))

    def test_internal_sms_step_needs_team_phone_at_run_time(self):
        snapshot.upsert_automation(self.crm, {"key": "ping", "trigger": {"event": "test.go"}, "reentry": "always",
                                              "steps": [{"action": "send_sms", "template": "team_ping"}]})
        cid = self.contact()
        self.crm.record_event(cid, "test.go", {})
        self.crm.run_due()
        row = self.crm.db.execute("SELECT * FROM enrollments WHERE automation_key = 'ping'").fetchone()
        self.assertEqual(row["status"], "error")
        self.assertIn("team_phone", row["error"])
        self.crm.set_setting("team_phone", "+14035550999")
        self.crm.record_event(cid, "test.go", {})
        self.crm.run_due()
        self.assertEqual(self.crm.sms_provider.sent[-1][0].to, "+14035550999")


class InboundTests(SmsTestCase):
    def test_stop_words_start_words_and_other_replies(self):
        cid = self.contact()
        for word in (" stop ", "StopAll", "UNSUBSCRIBE", "cancel", "End", "quit\n"):
            self.crm.sms_resubscribe(cid, "reset")
            result = ingest.sms_inbound(self.crm, "+14035550123", word)
            self.assertEqual(result, {"matched": True, "action": "unsubscribed", "contact_ids": [cid]}, word)
            self.assertIsNotNone(self.crm.get_contact(cid)["sms_unsubscribed_at"], word)
        for word in ("START", " unstop"):
            self.crm.sms_unsubscribe(cid, "reset")
            self.assertEqual(ingest.sms_inbound(self.crm, "403-555-0123", word)["action"], "resubscribed")
            self.assertIsNone(self.crm.get_contact(cid)["sms_unsubscribed_at"])
        result = ingest.sms_inbound(self.crm, "+14035550123", "stop please, wrong number")  # not a bare keyword
        self.assertEqual(result["action"], "received")
        self.assertIsNone(self.crm.get_contact(cid)["sms_unsubscribed_at"])
        received = [e for e in self.crm.timeline(cid) if e["type"] == "sms.received"]
        self.assertEqual(received[0]["data"], {"from": "+14035550123", "body": "stop please, wrong number"})
        self.assertIn("sms.unsubscribed", [e["type"] for e in self.crm.timeline(cid)])

    def test_unknown_or_missing_number(self):
        self.contact()
        self.assertEqual(ingest.sms_inbound(self.crm, "+14035559999", "STOP"), {"matched": False})
        self.assertEqual(ingest.sms_inbound(self.crm, "", "STOP"), {"matched": False})
        self.assertEqual(ingest.sms_inbound(self.crm, None, "hi"), {"matched": False})

    def test_stop_covers_everyone_sharing_the_number(self):
        a = self.contact("a@example.com")
        b = self.contact("b@example.com")
        self.assertEqual(ingest.sms_inbound(self.crm, "+14035550123", "STOP")["contact_ids"], [a, b])
        for cid in (a, b):
            self.assertTrue(self.crm.get_contact(cid)["sms_unsubscribed_at"])

    def test_stop_then_transactional_text_is_skipped(self):
        cid = self.contact()
        ingest.sms_inbound(self.crm, "+14035550123", "STOP")
        self.assertEqual(self.crm.send_sms_template(cid, "order_ready", "k")[1], "skipped")
        self.assertEqual(sms_rows(self.crm)[0]["error"], "replied STOP to texts")


class TwilioSignatureTests(unittest.TestCase):
    TOKEN = "test-auth-token"
    URL = "https://crm.example/webhooks/twilio?client=demo"
    PARAMS = {"MessageSid": "SM123", "From": "+14035550123", "To": "+15875550100", "Body": "STOP", "AccountSid": "AC1"}

    def expected(self, token, url, params):
        # Computed independently of crm.signing: URL, then name+value for each param sorted by name.
        data = url + "".join(name + params[name] for name in sorted(params))
        return base64.b64encode(hmac.new(token.encode(), data.encode(), hashlib.sha1).digest()).decode()

    def test_matches_a_vector_computed_here(self):
        signature = self.expected(self.TOKEN, self.URL, self.PARAMS)
        self.assertEqual(signing.twilio_signature(self.TOKEN, self.URL, self.PARAMS), signature)
        signing.verify_twilio(self.TOKEN, self.URL, self.PARAMS, signature)

    def test_matches_the_twilio_python_test_vector(self):
        # The example in twilio-python's request-validator tests (reproduced exactly by this code).
        params = {"CallSid": "CA1234567890ABCDE", "Caller": "+14158675309", "Digits": "1234",
                  "From": "+14158675309", "To": "+18005551212"}
        signing.verify_twilio("12345", "https://mycompany.com/myapp.php?foo=1&bar=2", params,
                              "RSOYDt4T1cUTdK1PDd93/VVr8B8=")

    def test_repeated_params_are_sorted_by_value(self):
        params = {"Media": ["b", "a"], "Body": "x"}
        data = self.URL + "BodyxMediaaMediab"
        expected = base64.b64encode(hmac.new(b"t", data.encode(), hashlib.sha1).digest()).decode()
        signing.verify_twilio("t", self.URL, params, expected)

    def test_rejects_tampering_and_missing_pieces(self):
        good = self.expected(self.TOKEN, self.URL, self.PARAMS)
        bad_cases = [
            (self.TOKEN, self.URL, {**self.PARAMS, "Body": "START"}, good),        # changed value
            (self.TOKEN, self.URL, {**self.PARAMS, "Extra": "1"}, good),           # added param
            (self.TOKEN, self.URL.replace("demo", "other"), self.PARAMS, good),    # different URL
            ("other-token", self.URL, self.PARAMS, good),                          # wrong token
            ("", self.URL, self.PARAMS, good),                                     # token not configured
            (None, self.URL, self.PARAMS, good),
            (self.TOKEN, self.URL, self.PARAMS, ""),                               # header missing
            (self.TOKEN, self.URL, self.PARAMS, None),
            (self.TOKEN, self.URL, self.PARAMS, "ñ" + good[1:]),                   # non-ASCII: no crash
        ]
        for token, url, params, signature in bad_cases:
            with self.assertRaises(SignatureError):
                signing.verify_twilio(token, url, params, signature)


class FakeResponse:
    def __init__(self, payload):
        self.payload = payload

    def read(self):
        return self.payload if isinstance(self.payload, bytes) else json.dumps(self.payload).encode()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class TwilioProviderTests(unittest.TestCase):
    MSG = SmsMessage(to="+14035550123", body="Demo: hi. Reply STOP to opt out.")

    def provider(self, respond):
        self.seen = []

        def opener(req, timeout):
            self.seen.append(req)
            return respond(req)

        return TwilioProvider("AC_test_sid", "test_token", "+15875550100", opener=opener)

    def test_builds_the_request_twilio_expects(self):
        provider = self.provider(lambda req: FakeResponse({"sid": "SM_abc", "status": "queued"}))
        self.assertEqual(provider.send(self.MSG, "enr1:s2"), "SM_abc")
        [req] = self.seen
        self.assertEqual((req.full_url, req.get_method()),
                         ("https://api.twilio.com/2010-04-01/Accounts/AC_test_sid/Messages.json", "POST"))
        self.assertEqual(req.get_header("Authorization"),
                         "Basic " + base64.b64encode(b"AC_test_sid:test_token").decode())
        self.assertEqual(req.get_header("Content-type"), "application/x-www-form-urlencoded")
        self.assertEqual(urllib.parse.parse_qs(req.data.decode()),
                         {"To": ["+14035550123"], "From": ["+15875550100"], "Body": [self.MSG.body]})
        self.assertTrue(provider.live)
        self.assertNotIn("test_token", repr(provider))

    def test_every_failure_raises(self):
        def http_error(req):
            raise urllib.error.HTTPError(req.full_url, 400, "Bad Request", {},
                                         io.BytesIO(b'{"code": 21211, "message": "Invalid To"}'))

        def unreachable(req):
            raise urllib.error.URLError("no route")

        cases = [(http_error, "400"), (unreachable, "unreachable"), (lambda r: FakeResponse({}), "no message sid"),
                 (lambda r: FakeResponse(b"<html>"), "isn't JSON"),
                 (lambda r: FakeResponse({"sid": "SM1", "status": "failed", "error_message": "blocked"}), "failed")]
        for respond, expected in cases:
            with self.assertRaises(ProviderError) as ctx:
                self.provider(respond).send(self.MSG, "k")
            self.assertIn(expected, str(ctx.exception))

    def test_needs_all_three_settings(self):
        for args in (("", "t", "+1"), ("AC", "", "+1"), ("AC", "t", ""), (None, None, None)):
            with self.assertRaises(ConfigError):
                TwilioProvider(*args)


OLD_CONTACTS = """CREATE TABLE contacts (
  id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, first_name TEXT, last_name TEXT, phone TEXT,
  fields TEXT NOT NULL DEFAULT '{}',
  consent TEXT NOT NULL DEFAULT 'none' CHECK (consent IN ('none', 'implied', 'express')),
  consent_source TEXT, consent_at INTEGER, implied_expires_at INTEGER, unsubscribed_at INTEGER,
  suppressed_at INTEGER, suppressed_reason TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)"""


class MigrationTests(unittest.TestCase):
    def test_old_database_gets_the_new_column_and_tables(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "old.db")
            old = sqlite3.connect(path)
            old.execute(OLD_CONTACTS)
            old.execute("INSERT INTO contacts(email, phone, created_at, updated_at) VALUES ('old@example.com', "
                        "'+14035550100', 1, 1)")
            old.commit()
            old.close()
            for _ in range(2):  # opening twice must be harmless
                conn = db.connect(path)
                columns = {r["name"] for r in conn.execute("PRAGMA table_info(contacts)")}
                tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
                conn.close()
                self.assertIn("sms_unsubscribed_at", columns)
                self.assertTrue({"sms", "sms_templates"} <= tables)
            crm = CRM(path, OutboxProvider(), "s")
            contact = crm.get_contact(crm.find_contact("old@example.com"))
            self.assertEqual(crm.can_sms(contact, "transactional"), (True, "transactional"))
            crm.db.close()


class SmsValidatorTests(unittest.TestCase):
    SETTINGS = {"business_name": "Demo", "contact_email": "hi@demo.example"}

    def test_good_template(self):
        self.assertEqual(snapshot.validate_sms_template(
            "ok", {"kind": "transactional", "body": "Hi {{first_name|there}}, see {{business.contact_email}}"},
            self.SETTINGS), [])

    def test_known_bad_templates(self):
        cases = [({"kind": "promo", "body": "Hi"}, "kind must be"),
                 ({"kind": "marketing", "body": "  "}, "body is missing"),
                 ({"kind": "marketing"}, "body is missing"),
                 ({"kind": "marketing", "body": "Hi {{nickname}}"}, "unknown merge field {{nickname}}"),
                 ({"kind": "marketing", "body": "Bye {{unsubscribe_url}}"}, "can't use {{unsubscribe_url}}"),
                 ({"kind": "marketing", "body": "Fax {{business.fax}}"}, "{{business.fax}} has no matching setting"),
                 ({"kind": "marketing", "body": "x" * 321}, "keep texts under 320"),
                 ("just text", "must be an object")]
        for tpl, expected in cases:
            self.assertIn(expected, "\n".join(snapshot.validate_sms_template("t", tpl, self.SETTINGS)), expected)

    def test_snapshot_checks_sms_steps(self):
        snap = snapshot.read("services-booking")
        snap["sms_templates"]["staff_alert"] = {"kind": "internal", "body": "New booking: {{email}}"}
        snap["automations"].append({"key": "texts", "trigger": {"event": "x.y"}, "steps": [
            {"action": "send_sms", "template": "missing"}, {"action": "send_sms", "template": "staff_alert"}]})
        errors = "\n".join(snapshot.validate(snap))
        self.assertIn("automations.texts.steps[0]: unknown SMS template 'missing'", errors)
        self.assertIn("automations.texts.steps[1]: an internal SMS goes to staff, so it needs settings.team_phone", errors)
        snap["settings"]["team_phone"] = "+14035550999"
        snap["automations"][-1]["steps"].pop(0)
        self.assertEqual(snapshot.validate(snap), [])

    def test_snapshot_load_installs_sms_templates(self):
        crm, _ = new_crm("services-booking")
        self.assertEqual(crm.get_sms_template("booking_reminder_sms")["kind"], "transactional")


class PhoneTests(unittest.TestCase):
    def test_normalisation(self):
        self.assertEqual(normalize_phone("(403) 555-0100"), "+14035550100")
        self.assertEqual(normalize_phone("1 403 555 0100"), "+14035550100")
        self.assertEqual(normalize_phone("+44 20 7946 0958"), "+442079460958")
        self.assertEqual(normalize_phone("ext 12"), "ext 12")
        self.assertIsNone(normalize_phone(""))


if __name__ == "__main__":
    unittest.main()
