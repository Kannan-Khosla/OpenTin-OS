"""Abandoned cart (ecommerce starter): cart.updated -> wait 1 h -> stop if paid -> returning/first-time email
-> wait 23 h -> stop if paid -> final email. A cart is never consent (CASL)."""
import unittest

from crm import ingest
from crm.testing import SECRETS, call, inbound_headers, new_crm
from crm.web import make_app

CART = {"cart_id": "c-1", "items": [{"name": "Mint Pouches", "qty": 2, "price": "9.99"},
                                    {"name": "Cola Pouches", "qty": 1, "price": "9.99"}],
        "total": "29.97", "currency": "cad", "checkout_url": "https://shop.example/checkout"}


class CartTests(unittest.TestCase):
    def setUp(self):
        self.crm, self.clock = new_crm("ecommerce")

    def cart(self, email, data=None, external_id=None):
        return ingest.generic_event(self.crm, {"type": "cart.updated", "email": email, "source": "woocommerce",
                                               "external_id": external_id, "data": data or CART})

    def contact(self, email, consent=True, customer=False):
        cid = self.crm.upsert_contact(email, first_name="Kim")
        if consent:
            self.crm.grant_consent(cid, "express", "test")
        if customer:
            self.crm.add_tag(cid, "customer")
        return cid

    def emails(self, status=None):
        sql = "SELECT to_email, template_key, status FROM emails" + (" WHERE status = ?" if status else "") + " ORDER BY id"
        return [tuple(r) for r in self.crm.db.execute(sql, (status,) if status else ())]

    def run_for(self, hours=0, minutes=0):
        self.clock.advance(hours=hours, minutes=minutes)
        self.crm.run_due()

    def test_first_timer_with_consent_gets_two_reminders(self):
        self.contact("new@example.com")
        self.cart("new@example.com")
        self.run_for(minutes=59)
        self.assertEqual(self.emails(), [])  # nothing before the hour
        self.run_for(minutes=2)
        self.assertEqual(self.emails(), [("new@example.com", "cart_reminder_first", "sent")])
        msg = self.crm.provider.sent[0][0]
        self.assertIn("2 x Mint Pouches, 1 x Cola Pouches", msg.html)
        self.assertIn("https://shop.example/checkout", msg.html)
        self.assertIn("Unsubscribe", msg.html)  # marketing footer
        self.run_for(hours=23)
        self.assertEqual([t for _, t, _ in self.emails()], ["cart_reminder_first", "cart_reminder_final"])

    def test_returning_customer_gets_the_returning_version(self):
        self.contact("back@example.com", customer=True)
        self.cart("back@example.com")
        self.run_for(hours=1, minutes=1)
        self.assertEqual(self.emails(), [("back@example.com", "cart_reminder_returning", "sent")])

    def test_stranger_without_consent_is_skipped_not_emailed(self):
        self.cart("stranger@example.com")  # creates the contact; the cart grants nothing
        contact = self.crm.get_contact(self.crm.find_contact("stranger@example.com"))
        self.assertEqual(contact["consent"], "none")
        self.run_for(hours=25)
        self.assertEqual({s for _, _, s in self.emails()}, {"skipped"})
        self.assertEqual(self.crm.provider.sent, [])

    def test_paying_within_the_hour_stops_everything(self):
        cid = self.contact("buyer@example.com")
        self.cart("buyer@example.com")
        self.run_for(minutes=30)
        self.crm.record_event(cid, "order.paid", {"order_id": 1}, source="woocommerce")
        self.run_for(hours=30)
        self.assertEqual(self.emails(), [])
        status = self.crm.db.execute("SELECT status FROM enrollments WHERE automation_key = 'abandoned_cart'").fetchone()[0]
        self.assertEqual(status, "exited")

    def test_paying_after_the_first_reminder_stops_the_final_one(self):
        cid = self.contact("late@example.com")
        self.cart("late@example.com")
        self.run_for(hours=2)
        self.crm.record_event(cid, "order.completed", {"order_id": 2}, source="woocommerce")
        self.run_for(hours=30)
        self.assertEqual([t for _, t, _ in self.emails()], ["cart_reminder_first"])

    def test_cart_updates_dont_stack_reminders(self):
        self.contact("busy@example.com")
        for i in range(3):
            self.cart("busy@example.com", external_id=f"c-1:{i}")
            self.run_for(minutes=5)
        self.run_for(hours=30)
        self.assertEqual([t for _, t, _ in self.emails()], ["cart_reminder_first", "cart_reminder_final"])

    def test_empty_cart_does_not_enroll(self):
        self.contact("empty@example.com")
        self.cart("empty@example.com", {**CART, "items": []})
        self.run_for(hours=30)
        self.assertEqual(self.emails(), [])

    def test_bad_carts_are_refused_and_store_nothing(self):
        app = make_app(self.crm, SECRETS)
        for bad in ({**CART, "checkout_url": "javascript:alert(1)"}, {**CART, "items": "lots"},
                    {**CART, "items": [{"name": "", "qty": 1}]}, {**CART, "items": [{"name": "X", "qty": 0}]}):
            body = {"type": "cart.updated", "email": "bad@example.com", "data": bad}
            raw = __import__("json").dumps(body).encode()
            status, _ = call(app, "POST", "/webhooks/event", raw, inbound_headers(raw))
            self.assertEqual(status, 400, bad)
        self.assertIsNone(self.crm.find_contact("bad@example.com"))
        raw = __import__("json").dumps({"type": "cart.updated", "email": "ok@example.com", "data": CART}).encode()
        self.assertEqual(call(app, "POST", "/webhooks/event", raw, inbound_headers(raw))[0], 200)
        event = self.crm.timeline(self.crm.find_contact("ok@example.com"))
        cart = next(e for e in event if e["type"] == "cart.updated")
        self.assertEqual((cart["data"]["item_count"], cart["data"]["currency"]), (3, "CAD"))


if __name__ == "__main__":
    unittest.main()
