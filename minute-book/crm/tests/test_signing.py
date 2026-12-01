import unittest

from crm import signing
from crm.errors import SignatureError


class SvixTests(unittest.TestCase):
    # Example values published in the Svix docs ("verifying webhooks manually").
    SECRET = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw"
    MSG_ID = "msg_p5jXN8AQM9LWM0D4loKWxJek"
    TS = "1614265330"
    BODY = b'{"test": 2432232314}'
    EXPECTED = "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE="

    def test_matches_published_vector(self):
        self.assertEqual(signing.svix_signature(self.SECRET, self.MSG_ID, self.TS, self.BODY), self.EXPECTED)
        signing.verify_svix(self.SECRET, self.MSG_ID, self.TS, self.BODY, self.EXPECTED, now=int(self.TS))

    def test_matches_second_published_vector(self):
        # From docs.svix.com/receiving/verifying-webhooks/manual (confirmed by the 2026-09-28 research).
        self.assertEqual(signing.svix_signature("whsec_plJ3nmyCDGBKInavdOK15jsl", "msg_loFOjxBNrRLzqYUf", "1731705121",
                                                b'{"event_type":"ping","data":{"success":true}}'),
                         "v1,rAvfW3dJ/X/qxhsaXPOyyCGmRKsaKWcsNccKXlIktD0=")

    def test_accepts_any_of_several_signatures(self):
        header = "v1,bm90LXRoZS1yaWdodC1vbmU= " + self.EXPECTED
        signing.verify_svix(self.SECRET, self.MSG_ID, self.TS, self.BODY, header, now=int(self.TS))

    def test_rejects_tampered_body(self):
        with self.assertRaises(SignatureError):
            signing.verify_svix(self.SECRET, self.MSG_ID, self.TS, b'{"test": 1}', self.EXPECTED, now=int(self.TS))

    def test_rejects_replay_outside_tolerance(self):
        with self.assertRaises(SignatureError):
            signing.verify_svix(self.SECRET, self.MSG_ID, self.TS, self.BODY, self.EXPECTED, now=int(self.TS) + 301)

    def test_rejects_missing_headers_and_unconfigured_secret(self):
        with self.assertRaises(SignatureError):
            signing.verify_svix(self.SECRET, None, self.TS, self.BODY, self.EXPECTED, now=int(self.TS))
        with self.assertRaises(SignatureError):
            signing.verify_svix("", self.MSG_ID, self.TS, self.BODY, self.EXPECTED, now=int(self.TS))


class WooAndInboundTests(unittest.TestCase):
    def test_woo_round_trip_and_tamper(self):
        body = b'{"id": 1}'
        good = signing.woo_signature("s3cret", body)
        signing.verify_woo("s3cret", body, good)
        for secret, payload, header in (("wrong", body, good), ("s3cret", b'{"id": 2}', good),
                                        ("s3cret", body, None), ("", body, good)):
            with self.assertRaises(SignatureError):
                signing.verify_woo(secret, payload, header)

    def test_inbound_round_trip_and_tamper(self):
        body = b'{"email": "a@example.com"}'
        good = signing.inbound_signature("k", body)
        self.assertTrue(good.startswith("sha256="))
        signing.verify_inbound("k", body, good)
        with self.assertRaises(SignatureError):
            signing.verify_inbound("k", body + b" ", good)


class UnsubTokenTests(unittest.TestCase):
    def test_round_trip(self):
        self.assertEqual(signing.read_unsub_token("s", signing.unsub_token("s", 42)), 42)

    def test_tampered_or_foreign_tokens_fail(self):
        token = signing.unsub_token("s", 42)
        for bad in (token.replace("42.", "43."), signing.unsub_token("other-secret", 42), "abc", "", "42."):
            with self.assertRaises(SignatureError):
                signing.read_unsub_token("s", bad)


if __name__ == "__main__":
    unittest.main()
