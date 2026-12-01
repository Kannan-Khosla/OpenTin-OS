import json
import unittest

from crm import conditions, ingest, rendering, snapshot
from crm.errors import ConfigError
from crm.testing import DAY, HOUR, new_crm, woo_order_payload


def emails(crm):
    return [dict(r) for r in crm.db.execute("SELECT * FROM emails ORDER BY id")]


class ContactTests(unittest.TestCase):
    def test_dedupes_by_email_and_never_blanks_data(self):
        crm, _ = new_crm()
        a = crm.upsert_contact(" Sam@Example.com ", first_name="Sam", phone="(403) 555-0100")
        b = crm.upsert_contact("sam@example.com", first_name="", phone=None, fields={"city": "Calgary"})
        self.assertEqual(a, b)
        c = crm.get_contact(a)
        self.assertEqual((c["email"], c["first_name"], c["phone"], c["fields"]["city"]),
                         ("sam@example.com", "Sam", "+14035550100", "Calgary"))

    def test_first_touch_fields_are_kept(self):
        crm, _ = new_crm()
        cid = crm.upsert_contact("a@example.com", fields_if_missing={"first_utm_source": "google"})
        crm.upsert_contact("a@example.com", fields_if_missing={"first_utm_source": "facebook"})
        self.assertEqual(crm.get_contact(cid)["fields"]["first_utm_source"], "google")

    def test_rejects_bad_email(self):
        crm, _ = new_crm()
        for bad in ("", "no-at-sign", "a@b", "two@@example.com"):
            with self.assertRaises(ValueError):
                crm.upsert_contact(bad)


class ConsentTests(unittest.TestCase):
    def test_rules(self):
        crm, clock = new_crm()
        cid = crm.upsert_contact("c@example.com")
        c = lambda: crm.get_contact(cid)
        self.assertEqual(crm.can_email(c(), "marketing"), (False, "no consent"))
        self.assertTrue(crm.can_email(c(), "transactional")[0])
        crm.grant_consent(cid, "implied", "purchase", expires_at=clock() + 10 * DAY)
        self.assertTrue(c()["marketable"])
        clock.advance(days=11)
        self.assertEqual(crm.can_email(c(), "marketing"), (False, "implied consent expired"))
        crm.grant_consent(cid, "express", "form")
        self.assertTrue(c()["marketable"])
        crm.unsubscribe(cid, "link")
        self.assertEqual(crm.can_email(c(), "marketing"), (False, "unsubscribed"))
        self.assertTrue(crm.can_email(c(), "transactional")[0])  # receipts/bookings still go out
        crm.grant_consent(cid, "implied", "purchase", expires_at=clock() + 700 * DAY)
        self.assertFalse(c()["marketable"])  # a purchase never overrides an unsubscribe
        crm.suppress(cid, "hard bounce")
        self.assertFalse(crm.can_email(c(), "transactional")[0])

    def test_implied_never_downgrades_express(self):
        crm, clock = new_crm()
        cid = crm.upsert_contact("d@example.com")
        crm.grant_consent(cid, "express", "form")
        crm.grant_consent(cid, "implied", "purchase", expires_at=clock() + DAY)
        clock.advance(days=5)
        self.assertEqual(crm.get_contact(cid)["consent"], "express")
        self.assertTrue(crm.get_contact(cid)["marketable"])


class RenderingTests(unittest.TestCase):
    def test_merge_fields_escape_and_default(self):
        ctx = {"first_name": "<b>Al</b>", "fields": {"city": "Calgary"}, "event": {"data": {"n": 5}}}
        out = rendering.render("Hi {{first_name}} in {{ fields.city }}, #{{event.data.n}} {{last_name|friend}}",
                               ctx, html=True)
        self.assertEqual(out, "Hi &lt;b&gt;Al&lt;/b&gt; in Calgary, #5 friend")
        self.assertEqual(rendering.render("{{missing.path}}", ctx), "")

    def test_email_has_footer_and_unsubscribe_headers(self):
        crm, _ = new_crm()
        cid = crm.upsert_contact("e@example.com", first_name="Eve")
        crm.grant_consent(cid, "express", "test")
        _, status = crm.send_template(cid, "welcome_1", "k1")
        self.assertEqual(status, "sent")
        msg, key = crm.provider.sent[-1]
        self.assertEqual(key, "k1")
        self.assertIn("Hi Eve", msg.html)
        self.assertIn("100 Demo Ave", msg.html)
        self.assertIn("/u/", msg.headers["List-Unsubscribe"])
        self.assertEqual(msg.headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click")
        self.assertIn("Unsubscribe:", msg.text)

    def test_refuses_to_send_without_sender_identification(self):
        crm, _ = new_crm()
        crm.set_setting("mailing_address", "")
        cid = crm.upsert_contact("f@example.com")
        crm.grant_consent(cid, "express", "test")
        with self.assertRaises(ConfigError):
            crm.send_template(cid, "welcome_1", "k2")

    def test_live_provider_refuses_placeholder_settings(self):
        crm, _ = new_crm(demo_settings=False)
        crm.provider.live = True  # pretend it's Resend
        cid = crm.upsert_contact("g@example.com")
        crm.grant_consent(cid, "express", "test")
        with self.assertRaises(ConfigError):
            crm.send_template(cid, "welcome_1", "k3")
        self.assertEqual(crm.provider.sent, [])

    def test_idempotency_key_prevents_double_send(self):
        crm, _ = new_crm()
        cid = crm.upsert_contact("h@example.com")
        crm.grant_consent(cid, "express", "test")
        self.assertEqual(crm.send_template(cid, "welcome_1", "same")[1], "sent")
        self.assertEqual(crm.send_template(cid, "welcome_1", "same")[1], "duplicate")
        self.assertEqual(len(crm.provider.sent), 1)


class ConditionTests(unittest.TestCase):
    def test_operators(self):
        now = 1_800_000_000
        ctx = {"tags": ["customer"], "fields": {"spent": "520.5", "last": now - 100 * DAY, "iso": "2020-01-01T00:00:00"}}
        ok = lambda cond: conditions.evaluate(cond, ctx, now)
        self.assertTrue(ok({"has_tag": "customer"}))
        self.assertTrue(ok({"field": "fields.spent", "gte": 500}))
        self.assertFalse(ok({"field": "fields.spent", "gt": 600}))
        self.assertTrue(ok({"field": "fields.last", "older_than_days": 90}))
        self.assertFalse(ok({"field": "fields.last", "within_days": 90}))
        self.assertTrue(ok({"field": "fields.iso", "older_than_days": 365}))
        self.assertFalse(ok({"field": "fields.missing", "older_than_days": 1}))
        self.assertTrue(ok({"all": [{"has_tag": "customer"}, {"not": {"has_tag": "vip"}}]}))
        self.assertTrue(ok({"any": [{"has_tag": "vip"}, {"field": "fields.missing", "exists": False}]}))

    def test_validator_catches_bad_rules(self):
        self.assertEqual(conditions.validate({"field": "x", "gte": 1}), [])
        for bad in ({}, {"field": "x"}, {"field": "x", "bigger": 1}, {"all": []}, {"frobnicate": 1}, "text"):
            self.assertTrue(conditions.validate(bad), bad)


class AutomationTests(unittest.TestCase):
    def form(self, crm, email, form="newsletter", consent=True, **extra):
        return ingest.form_submission(crm, {"email": email, "first_name": "Jo", "form": form,
                                            "marketing_consent": consent, **extra})

    def test_welcome_series_waits_then_exits_for_customers(self):
        crm, clock = new_crm()
        self.form(crm, "jo@example.com")
        self.form(crm, "buyer@example.com")
        crm.run_due()
        self.assertEqual([e["template_key"] for e in emails(crm)], ["welcome_1", "welcome_1"])
        clock.advance(days=1)
        ingest.woo_order(crm, "order.created", woo_order_payload(1, "buyer@example.com", "processing", 40, clock()))
        crm.run_due()
        clock.advance(days=2, minutes=1)
        crm.run_due()
        sent = [(e["to_email"], e["template_key"]) for e in emails(crm)]
        self.assertIn(("jo@example.com", "welcome_2"), sent)
        self.assertNotIn(("buyer@example.com", "welcome_2"), sent)  # became a customer: exited
        self.assertEqual(crm.stats()["enrollments"].get("exited"), 1)

    def test_no_reentry_by_default(self):
        crm, _ = new_crm()
        self.form(crm, "jo@example.com", submission_id="1")
        self.form(crm, "jo@example.com", submission_id="2")
        crm.run_due()
        self.assertEqual(len(emails(crm)), 1)

    def test_reentry_after_days(self):
        crm, clock = new_crm()
        crm.db.execute("UPDATE automations SET reentry = ? WHERE key = 'welcome_series'", (json.dumps({"after_days": 10}),))
        self.form(crm, "jo@example.com", submission_id="1")
        crm.run_due()
        clock.advance(days=5)
        self.form(crm, "jo@example.com", submission_id="2")  # still active -> ignored
        crm.run_due()
        clock.advance(days=6)
        self.form(crm, "jo@example.com", submission_id="3")  # finished, 11 days since last -> allowed
        crm.run_due()
        self.assertEqual([e["template_key"] for e in emails(crm)], ["welcome_1", "welcome_2", "welcome_1"])

    def test_no_consent_means_skipped_not_sent(self):
        crm, _ = new_crm()
        self.form(crm, "noconsent@example.com", consent=False)
        crm.run_due()
        [row] = emails(crm)
        self.assertEqual((row["status"], row["error"]), ("skipped", "no consent"))
        self.assertEqual(crm.provider.sent, [])

    def test_segment_trigger_winback_and_exit_on_new_order(self):
        crm, clock = new_crm()
        ingest.woo_order(crm, "order.created", woo_order_payload(1, "lapse@example.com", "processing", 30, clock()))
        crm.run_due()
        clock.advance(days=91)
        crm.run_due()
        self.assertIn("winback", [e["template_key"] for e in emails(crm)])
        cid = crm.find_contact("lapse@example.com")
        self.assertIn("lapsed", crm.get_contact(cid)["tags"])
        clock.advance(days=3)
        ingest.woo_order(crm, "order.created", woo_order_payload(2, "lapse@example.com", "processing", 30, clock()))
        crm.run_due()
        self.assertNotIn("lapsed", crm.get_contact(cid)["tags"])
        clock.advance(days=12)
        crm.run_due()
        self.assertNotIn("winback_no_response", crm.get_contact(cid)["tags"])  # exited because they ordered
        crm.run_due()
        self.assertEqual([e["template_key"] for e in emails(crm)].count("winback"), 1)  # not re-enrolled

    def test_review_request_skipped_after_refund(self):
        crm, clock = new_crm()
        order = woo_order_payload(7, "r@example.com", "completed", 25, clock())
        ingest.woo_order(crm, "order.created", order)
        crm.run_due()
        clock.advance(days=2)
        ingest.woo_order(crm, "order.updated", {**order, "status": "refunded",
                                                "date_modified_gmt": "2026-10-03T15:00:00"})
        clock.advance(days=6)
        crm.run_due()
        self.assertNotIn("review_request", [e["template_key"] for e in emails(crm)])

    def test_broken_step_marks_error_without_blocking_others(self):
        crm, clock = new_crm()
        crm.db.execute("UPDATE automations SET steps = ? WHERE key = 'welcome_series'",
                       (json.dumps([{"action": "send_email", "template": "does_not_exist"}]),))
        self.form(crm, "x@example.com")  # enrolls in the broken welcome series
        ingest.woo_order(crm, "order.created", woo_order_payload(1, "y@example.com", "processing", 20, clock()))
        crm.run_due()
        status = {(r["automation_key"], r["contact_id"]): (r["status"], r["error"])
                  for r in crm.db.execute("SELECT * FROM enrollments")}
        x, y = crm.find_contact("x@example.com"), crm.find_contact("y@example.com")
        self.assertEqual(status[("welcome_series", x)][0], "error")
        self.assertIn("does_not_exist", status[("welcome_series", x)][1])
        self.assertEqual(status[("returning_customer", y)], ("completed", None))


class ServicesAndLeadGenTests(unittest.TestCase):
    def test_booking_reminder_fires_24h_before(self):
        crm, clock = new_crm("services-booking")
        start = clock() + 5 * DAY
        ingest.form_submission(crm, {"email": "riley@example.com", "form": "inquiry", "first_name": "Riley"})
        ingest.generic_event(crm, {"type": "booking.created", "email": "riley@example.com", "external_id": "b1",
                                   "data": {"service": "Brand shoot", "start_at": start, "start_label": "Tue 10:00"}})
        crm.run_due()
        cid = crm.find_contact("riley@example.com")
        [deal] = crm.db.execute("SELECT * FROM deals WHERE contact_id = ?", (cid,)).fetchall()
        self.assertEqual(deal["stage"], "Booked")
        clock.advance(days=3, minutes=1)
        crm.run_due()  # inquiry follow-up sees the booking and exits
        self.assertNotIn("booking_reminder", [e["template_key"] for e in emails(crm)])
        clock.t = start - 24 * HOUR
        crm.run_due()
        sent = [e["template_key"] for e in emails(crm)]
        self.assertEqual(sent, ["inquiry_alert", "inquiry_autoreply", "booking_confirmed", "booking_reminder"])
        self.assertEqual(emails(crm)[0]["to_email"], "team@demo.example")

    def test_runner_lag_does_not_stretch_waits(self):
        # Regression: the demo showed "wait 3 days" counting from when the runner first ran, not from enrollment.
        crm, clock = new_crm("services-booking")
        cid = crm.upsert_contact("late@example.com")
        crm.grant_consent(cid, "express", "test")
        crm.set_stage(cid, "projects", "Delivered")  # enrolls post_delivery_review; runner hasn't run yet
        clock.advance(days=3)
        crm.run_due()
        self.assertEqual([e["template_key"] for e in emails(crm)], ["review_request"])

    def test_lead_scoring_triggers_hot_lead_alert(self):
        crm, clock = new_crm("lead-gen")
        ingest.form_submission(crm, {"email": "casey@example.com", "form": "wizard", "marketing_consent": False,
                                     "utm_source": "google", "landing_path": "/"})
        crm.run_due()
        cid = crm.find_contact("casey@example.com")
        c = crm.get_contact(cid)
        self.assertEqual((c["consent"], c["fields"]["score"], c["fields"]["first_utm_source"]), ("implied", 10, "google"))
        ingest.generic_event(crm, {"type": "booking.created", "email": "casey@example.com", "external_id": "c1",
                                   "data": {"start_at": clock() + DAY, "start_label": "tomorrow 11:00"}})
        crm.run_due()
        self.assertEqual(crm.get_contact(cid)["fields"]["score"], 30)
        self.assertIn("hot_lead_alert", [e["template_key"] for e in emails(crm)])


class IngestTests(unittest.TestCase):
    def test_order_rollups_and_implied_consent(self):
        crm, clock = new_crm()
        ingest.woo_order(crm, "order.created", woo_order_payload(1, "s@example.com", "processing", 100, clock()))
        ingest.woo_order(crm, "order.created", woo_order_payload(2, "s@example.com", "pending", 50, clock()))
        cid = crm.find_contact("s@example.com")
        c = crm.get_contact(cid)
        self.assertEqual((c["fields"]["order_count"], c["fields"]["total_spent"]), (1, 100.0))
        self.assertEqual(c["consent"], "implied")
        self.assertEqual(c["implied_expires_at"], clock() + 730 * DAY)
        self.assertIn("customer", c["tags"])
        ingest.woo_order(crm, "order.updated", {**woo_order_payload(1, "s@example.com", "refunded", 100, clock()),
                                                "date_modified_gmt": "2026-10-02T00:00:00"})
        self.assertEqual(crm.get_contact(cid)["fields"]["total_spent"], 0)

    def test_duplicate_delivery_is_ignored(self):
        crm, clock = new_crm()
        order = woo_order_payload(1, "s@example.com", "processing", 100, clock())
        self.assertIsNotNone(ingest.woo_order(crm, "order.created", order))
        self.assertIsNone(ingest.woo_order(crm, "order.created", order))
        self.assertEqual(crm.db.execute("SELECT COUNT(*) FROM events WHERE type = 'order.paid'").fetchone()[0], 1)

    def test_checkout_optin_gives_express_consent(self):
        crm, clock = new_crm()
        crm.set_setting("consent_rules", {"purchase_days": 730, "woo_optin_meta_key": "_newsletter_optin"})
        ingest.woo_order(crm, "order.created", woo_order_payload(1, "o@example.com", "processing", 9, clock(), optin="1"))
        self.assertEqual(crm.get_contact(crm.find_contact("o@example.com"))["consent"], "express")

    def test_consent_needs_explicit_true(self):
        crm, _ = new_crm()
        ingest.form_submission(crm, {"email": "t@example.com", "form": "newsletter", "marketing_consent": "true"})
        self.assertEqual(crm.get_contact(crm.find_contact("t@example.com"))["consent"], "none")

    def test_resend_events(self):
        crm, _ = new_crm()
        cid = crm.upsert_contact("b@example.com")
        crm.grant_consent(cid, "express", "test")
        crm.send_template(cid, "welcome_1", "k")
        pid = emails(crm)[0]["provider_id"]
        ingest.resend_event(crm, {"type": "email.delivered", "data": {"email_id": pid}}, "m1")
        ingest.resend_event(crm, {"type": "email.opened", "data": {"email_id": pid}}, "m2")
        ingest.resend_event(crm, {"type": "email.delivered", "data": {"email_id": pid}}, "m3")  # late, lower rank
        self.assertEqual(emails(crm)[0]["status"], "opened")
        ingest.resend_event(crm, {"type": "email.bounced", "data": {"email_id": pid, "bounce": {"type": "Transient"}}}, "m4")
        self.assertIsNone(crm.get_contact(cid)["suppressed_at"])
        ingest.resend_event(crm, {"type": "email.bounced", "data": {"email_id": pid, "bounce": {"type": "Permanent"}}}, "m5")
        self.assertEqual(crm.get_contact(cid)["suppressed_reason"], "hard bounce")

    def test_resend_suppressed_event_suppresses(self):
        crm, _ = new_crm()
        cid = crm.upsert_contact("sup@example.com")
        crm.grant_consent(cid, "express", "test")
        crm.send_template(cid, "welcome_1", "k")
        ingest.resend_event(crm, {"type": "email.suppressed", "data": {"email_id": emails(crm)[0]["provider_id"]}}, "m")
        self.assertEqual(crm.get_contact(cid)["suppressed_reason"], "on Resend's suppression list")
        self.assertEqual(emails(crm)[0]["status"], "suppressed")

    def test_complaint_unsubscribes(self):
        crm, _ = new_crm()
        cid = crm.upsert_contact("c@example.com")
        crm.grant_consent(cid, "express", "test")
        crm.send_template(cid, "welcome_1", "k")
        ingest.resend_event(crm, {"type": "email.complained", "data": {"email_id": emails(crm)[0]["provider_id"]}}, "m")
        c = crm.get_contact(cid)
        self.assertTrue(c["suppressed_at"] and c["unsubscribed_at"])

    def test_bounced_team_alert_does_not_suppress_the_contact(self):
        crm, _ = new_crm("lead-gen")
        ingest.form_submission(crm, {"email": "lead@example.com", "form": "wizard"})
        crm.run_due()
        alert = [e for e in emails(crm) if e["template_key"] == "lead_alert"][0]
        ingest.resend_event(crm, {"type": "email.bounced", "data": {"email_id": alert["provider_id"]}}, "m")
        self.assertIsNone(crm.get_contact(crm.find_contact("lead@example.com"))["suppressed_at"])

    def test_csv_import_is_conservative_about_consent(self):
        crm, _ = new_crm()
        rows = [{"email": "a@example.com", "consent": "express", "consent_date": "2025-05-01", "consent_source": "popup",
                 "tags": "vip; newsletter"},
                {"email": "b@example.com", "consent": "express"},  # no proof -> no consent
                {"email": "not-an-email"}]
        counts = ingest.import_rows(crm, rows, "old-mailchimp")
        self.assertEqual(counts, {"created": 2, "updated": 0, "invalid": 1, "with_consent": 1})
        self.assertEqual(crm.get_contact(crm.find_contact("b@example.com"))["consent"], "none")
        self.assertEqual(crm.get_contact(crm.find_contact("a@example.com"))["tags"], ["newsletter", "vip"])

    def test_broadcast_respects_consent_and_is_rerunnable(self):
        crm, _ = new_crm()
        for email, consent in (("y1@example.com", True), ("y2@example.com", True), ("n@example.com", False)):
            ingest.form_submission(crm, {"email": email, "form": "newsletter", "marketing_consent": consent})
        crm.run_due()
        before = len(crm.provider.sent)
        self.assertEqual(crm.broadcast("winback", "newsletter", "oct-news"), {"sent": 2, "skipped": 1})
        self.assertEqual(crm.broadcast("winback", "newsletter", "oct-news"), {"duplicate": 3})
        self.assertEqual(len(crm.provider.sent) - before, 2)


class SnapshotTests(unittest.TestCase):
    def test_shipped_snapshots_are_valid(self):
        for name in ("ecommerce", "services-booking", "lead-gen"):
            self.assertEqual(snapshot.validate(snapshot.read(name)), [], name)

    def test_validator_catches_known_bad_snapshot(self):
        snap = snapshot.read("ecommerce")
        snap["settings"]["mailing_address"] = ""
        snap["templates"]["broken"] = {"kind": "promo", "subject": "Hi {{nickname}}", "html": "{{business.fax}}"}
        snap["automations"].append({"key": "welcome_series", "trigger": {"segment": "nope"}, "reentry": "sometimes",
                                    "steps": [{"action": "send_email", "template": "vip_alert"},
                                              {"action": "notify_team", "template": "welcome_1"},
                                              {"action": "wait"}, {"action": "teleport"},
                                              {"action": "exit_if", "condition": {"field": "x"}},
                                              {"action": "set_stage", "pipeline": "none", "stage": "x"}]})
        errors = "\n".join(snapshot.validate(snap))
        for expected in ("mailing_address", "kind must be", "{{nickname}}", "{{business.fax}}", "duplicate key",
                         "unknown segment", "reentry", "needs a non-internal", "needs an internal",
                         "positive", "teleport", "needs one of", "pipeline/stage"):
            self.assertIn(expected, errors)
        crm, _ = new_crm()
        with self.assertRaises(ConfigError):
            snapshot.load(crm, snap)


if __name__ == "__main__":
    unittest.main()
