"""Admin UI + logins: setup, sign-in, roles, CSRF, and every edit path, through the real WSGI app."""
import base64
import hashlib
import hmac
import io
import json
import unittest
import urllib.parse
from wsgiref.util import setup_testing_defaults

from crm import auth
from crm.testing import SECRETS, new_crm
from crm.web import make_app

PASSWORD = "correct horse battery"


class Client:
    """In-process browser: keeps the session cookie, returns (status, headers, body)."""

    def __init__(self, app):
        self.app, self.cookie = app, None

    def request(self, method, path, body=b"", headers=None, form=None, json_body=None):
        if form is not None:
            body = urllib.parse.urlencode(form).encode()
        if json_body is not None:
            body = json.dumps(json_body).encode()
        path, _, query = path.partition("?")
        environ = {}
        setup_testing_defaults(environ)
        environ.update({"REQUEST_METHOD": method, "PATH_INFO": path, "QUERY_STRING": query,
                        "CONTENT_LENGTH": str(len(body)), "wsgi.input": io.BytesIO(body), "REMOTE_ADDR": "127.0.0.1"})
        if self.cookie:
            environ["HTTP_COOKIE"] = f"{auth.COOKIE}={self.cookie}"
        for key, value in (headers or {}).items():
            environ["HTTP_" + key.upper().replace("-", "_")] = value
        captured = {}

        def start_response(status, response_headers):
            captured["status"], captured["headers"] = status, response_headers

        out = b"".join(self.app(environ, start_response)).decode()
        hdrs = {}
        for k, v in captured["headers"]:
            hdrs.setdefault(k, v)
            if k == "Set-Cookie":
                value = v.split(";")[0].split("=", 1)[1]
                self.cookie = value or None
        return int(captured["status"].split()[0]), hdrs, out

    def get(self, path, **kw):
        return self.request("GET", path, **kw)

    def csrf(self):
        _, _, page = self.get("/account")
        marker = "name='csrf' content='"
        start = page.index(marker) + len(marker)
        return page[start:page.index("'", start)]

    def post(self, path, form=None, with_csrf=True):
        form = dict(form or {})
        if with_csrf:
            form["csrf"] = self.csrf()
        return self.request("POST", path, form=form)

    def post_json(self, path, data, with_csrf=True):
        headers = {"X-CSRF-Token": self.csrf()} if with_csrf else {}
        return self.request("POST", path, json_body=data, headers=headers)


class AdminBase(unittest.TestCase):
    def setUp(self):
        self.crm, self.clock = new_crm("ecommerce")
        self.app = make_app(self.crm, {**SECRETS, "setup_token": "setup-123"})
        self.owner_id = auth.create_user(self.crm.db, "owner@demo.example", PASSWORD, "owner", "Olive Owner")

    def client(self, email="owner@demo.example", password=PASSWORD):
        c = Client(self.app)
        status, headers, _ = c.request("POST", "/login", form={"email": email, "password": password})
        self.assertEqual(status, 303, f"login failed for {email}")
        return c


class SetupAndLogin(unittest.TestCase):
    def setUp(self):
        self.crm, self.clock = new_crm("ecommerce")
        self.app = make_app(self.crm, {**SECRETS, "setup_token": "setup-123"})

    def test_first_run_goes_to_setup_and_needs_the_token(self):
        c = Client(self.app)
        status, headers, _ = c.get("/")
        self.assertEqual((status, headers["Location"]), (303, "/setup"))
        status, _, page = c.request("POST", "/setup", form={"token": "wrong", "email": "o@demo.example", "password": PASSWORD})
        self.assertEqual(status, 403)
        self.assertEqual(auth.user_count(self.crm.db), 0)
        status, _, _ = c.request("POST", "/setup", form={"token": "setup-123", "email": "o@demo.example", "password": "short"})
        self.assertEqual(status, 400)  # weak password refused
        status, headers, _ = c.request("POST", "/setup", form={"token": "setup-123", "email": "o@demo.example", "password": PASSWORD})
        self.assertEqual(status, 303)
        self.assertEqual(auth.list_users(self.crm.db)[0]["role"], "owner")
        # One-time: a second attempt (even with the token) goes to the login page.
        status, headers, _ = c.request("POST", "/setup", form={"token": "setup-123", "email": "x@demo.example", "password": PASSWORD})
        self.assertEqual((status, headers["Location"]), (303, "/login"))

    def test_no_setup_token_means_no_setup(self):
        app = make_app(self.crm, SECRETS)
        status, _, _ = Client(app).request("POST", "/setup", form={"token": "", "email": "o@demo.example", "password": PASSWORD})
        self.assertEqual(status, 403)


class LoginTests(AdminBase):
    def test_login_sets_a_safe_cookie_and_logout_ends_the_session(self):
        c = Client(self.app)
        status, headers, _ = c.get("/contacts")
        self.assertEqual(status, 303)
        self.assertTrue(headers["Location"].startswith("/login?next="))
        status, headers, _ = c.request("POST", "/login", form={"email": "OWNER@demo.example", "password": PASSWORD, "next": "/contacts"})
        self.assertEqual((status, headers["Location"]), (303, "/contacts"))
        cookie = headers["Set-Cookie"]
        for flag in ("HttpOnly", "SameSite=Lax", "Path=/"):
            self.assertIn(flag, cookie)
        self.assertNotIn("Secure", cookie)  # plain http in tests
        token = c.cookie
        self.assertEqual(c.get("/contacts")[0], 200)
        # The session token itself is never stored, only its hash.
        stored = [r[0] for r in self.crm.db.execute("SELECT token_hash FROM sessions")]
        self.assertNotIn(token, stored)
        self.assertEqual(c.post("/logout")[0], 303)
        c.cookie = token  # replaying the old cookie must not work
        self.assertEqual(c.get("/contacts")[0], 303)

    def test_wrong_password_then_lockout(self):
        c = Client(self.app)
        for _ in range(auth.MAX_FAILURES):
            status, _, page = c.request("POST", "/login", form={"email": "owner@demo.example", "password": "nope-nope-nope"})
            self.assertEqual(status, 401)
            self.assertIn("wrong email or password", page)
        status, _, _ = c.request("POST", "/login", form={"email": "owner@demo.example", "password": PASSWORD})
        self.assertEqual(status, 429)  # even the right password waits out the lockout
        self.clock.advance(minutes=16)
        status, _, _ = c.request("POST", "/login", form={"email": "owner@demo.example", "password": PASSWORD})
        self.assertEqual(status, 303)

    def test_unknown_email_gets_the_same_message(self):
        status, _, page = Client(self.app).request("POST", "/login", form={"email": "nobody@demo.example", "password": PASSWORD})
        self.assertEqual(status, 401)
        self.assertIn("wrong email or password", page)

    def test_next_never_redirects_off_site(self):
        c = Client(self.app)
        for bad in ("//evil.example/x", "https://evil.example"):
            status, headers, _ = c.request("POST", "/login", form={"email": "owner@demo.example", "password": PASSWORD, "next": bad})
            self.assertEqual(headers["Location"], "/")

    def test_disabled_user_is_signed_out_and_cannot_sign_in(self):
        auth.create_user(self.crm.db, "staff@demo.example", PASSWORD, "staff")
        staff = self.client("staff@demo.example")
        sid = self.crm.db.execute("SELECT id FROM users WHERE email = 'staff@demo.example'").fetchone()[0]
        owner = self.client()
        self.assertEqual(owner.post(f"/users/{sid}", {"do": "disable"})[0], 303)
        self.assertEqual(staff.get("/contacts")[0], 303)  # session gone
        status, _, _ = Client(self.app).request("POST", "/login", form={"email": "staff@demo.example", "password": PASSWORD})
        self.assertEqual(status, 401)

    def test_password_hashes(self):
        stored = auth.hash_password(PASSWORD)
        self.assertNotIn(PASSWORD, stored)
        self.assertTrue(auth.check_password(PASSWORD, stored))
        self.assertFalse(auth.check_password(PASSWORD + "x", stored))
        self.assertFalse(auth.check_password(PASSWORD, "garbage"))
        self.assertNotEqual(stored, auth.hash_password(PASSWORD))  # salted

    def test_change_own_password(self):
        c = self.client()
        self.assertIn("err=", c.post("/account", {"current": "wrong", "new": "another long pass"})[1]["Location"])
        status, headers, _ = c.post("/account", {"current": PASSWORD, "new": "another long pass"})
        self.assertTrue(headers["Location"].startswith("/login"))
        self.client(password="another long pass")


class SecurityTests(AdminBase):
    def test_posts_need_the_csrf_token(self):
        c = self.client()
        cid = self.crm.upsert_contact("a@example.com")
        self.assertEqual(c.post(f"/contacts/{cid}/note", {"note": "hi"}, with_csrf=False)[0], 403)
        self.assertEqual(c.request("POST", f"/contacts/{cid}/note", form={"note": "hi", "csrf": "forged"})[0], 403)
        self.assertEqual(c.post_json("/pipeline/move", {"deal_id": 1, "stage": "x"}, with_csrf=False)[0], 403)
        # A cross-site Origin is refused even with a valid token.
        token = c.csrf()
        status, _, _ = c.request("POST", f"/contacts/{cid}/note", form={"note": "hi", "csrf": token},
                                 headers={"Origin": "https://evil.example"})
        self.assertEqual(status, 403)
        self.assertEqual(c.post(f"/contacts/{cid}/note", {"note": "hi"})[0], 303)

    def test_roles(self):
        auth.create_user(self.crm.db, "viewer@demo.example", PASSWORD, "viewer")
        auth.create_user(self.crm.db, "staff@demo.example", PASSWORD, "staff")
        cid = self.crm.upsert_contact("a@example.com")
        viewer, staff, owner = self.client("viewer@demo.example"), self.client("staff@demo.example"), self.client()
        for path in ("/", "/contacts", f"/contacts/{cid}", "/pipeline", "/automations", "/automations/welcome_series",
                     "/templates", "/segments", "/messages"):
            self.assertEqual(viewer.get(path)[0], 200, path)
        self.assertEqual(viewer.post(f"/contacts/{cid}/note", {"note": "x"})[0], 403)
        self.assertEqual(viewer.get("/contacts/new")[0], 403)
        self.assertEqual(staff.post(f"/contacts/{cid}/note", {"note": "x"})[0], 303)
        for path in ("/settings", "/users"):
            self.assertEqual(staff.get(path)[0], 403, path)
            self.assertEqual(owner.get(path)[0], 200, path)
        self.assertEqual(staff.post("/users", {"email": "x@demo.example", "password": PASSWORD, "role": "owner"})[0], 403)
        self.assertNotIn("/users", viewer.get("/")[2].split("<main")[0])  # no Users link in the menu

    def test_last_owner_is_protected(self):
        with self.assertRaises(auth.AuthError):
            auth.update_user(self.crm.db, self.owner_id, role="staff")
        with self.assertRaises(auth.AuthError):
            auth.update_user(self.crm.db, self.owner_id, disabled=True)
        c = self.client()
        self.assertIn("err=", c.post(f"/users/{self.owner_id}", {"do": "disable"})[1]["Location"])

    def test_everything_is_escaped(self):
        cid = self.crm.upsert_contact("x@example.com", first_name="<script>alert(1)</script>")
        self.crm.add_tag(cid, "<img src=x onerror=alert(1)>")
        c = self.client()
        for path in ("/contacts", f"/contacts/{cid}", "/"):
            page = c.get(path)[2]
            self.assertNotIn("<script>alert", page, path)
            self.assertNotIn("<img src=x", page, path)

    def test_security_headers_and_static_files(self):
        c = self.client()
        status, headers, _ = c.get("/")
        self.assertIn("script-src 'self'", headers["Content-Security-Policy"])
        self.assertEqual(headers["X-Frame-Options"], "DENY")
        for name in ("admin.css", "admin.js", "builder.js"):
            self.assertEqual(c.get(f"/static/{name}")[0], 200, name)
        for bad in ("/static/../web.py", "/static/..%2fweb.py", "/static/nope.js", "/static/../../run_server.py"):
            self.assertEqual(c.get(bad)[0], 404, bad)

    def test_api_stats_needs_a_session_or_the_api_password(self):
        app = make_app(self.crm, {**SECRETS, "admin_password": "api-pw"})
        anon = Client(app)
        self.assertEqual(anon.get("/api/stats")[0], 401)
        basic = "Basic " + base64.b64encode(b"x:api-pw").decode()
        self.assertEqual(anon.get("/api/stats", headers={"Authorization": basic})[0], 200)
        self.assertEqual(self.client().get("/api/stats")[0], 200)
        no_pw = Client(make_app(self.crm, SECRETS))
        self.assertEqual(no_pw.get("/api/stats", headers={"Authorization": "Basic " + base64.b64encode(b"x:").decode()})[0], 401)


class ContactTests(AdminBase):
    def test_add_contact_consent_needs_proof(self):
        c = self.client()
        _, headers, _ = c.post("/contacts/new", {"email": "New@Example.com", "first_name": "Nia", "tags": "vip, VIP, lead",
                                                 "express": "1"})
        cid = self.crm.find_contact("new@example.com")
        self.assertIn("err=", headers["Location"])  # added, but consent refused without a source
        contact = self.crm.get_contact(cid)
        self.assertEqual(contact["consent"], "none")
        self.assertEqual(contact["tags"], ["lead", "vip"])
        c.post(f"/contacts/{cid}/consent", {"source": "signed the sheet at the Oct 20 event"})
        contact = self.crm.get_contact(cid)
        self.assertEqual(contact["consent"], "express")
        self.assertIn("owner@demo.example", contact["consent_source"])
        self.assertIn("already exists", urllib.parse.unquote_plus(c.post("/contacts/new", {"email": "new@example.com"})[1]["Location"]))

    def test_edit_note_field_unsubscribe(self):
        c = self.client()
        cid = self.crm.upsert_contact("e@example.com")
        self.crm.add_tag(cid, "old")
        c.post(f"/contacts/{cid}/edit", {"first_name": "Eve", "last_name": "", "phone": "403 555 0100", "tags": "new"})
        contact = self.crm.get_contact(cid)
        self.assertEqual((contact["first_name"], contact["phone"], contact["tags"]), ("Eve", "+14035550100", ["new"]))
        c.post(f"/contacts/{cid}/note", {"note": "Called, wants a sample"})
        c.post(f"/contacts/{cid}/field", {"key": "budget", "value": "500"})
        self.assertEqual(self.crm.get_contact(cid)["fields"]["budget"], 500)
        self.assertIn("err=", c.post(f"/contacts/{cid}/field", {"key": "bad key!", "value": "x"})[1]["Location"])
        c.post(f"/contacts/{cid}/field", {"key": "budget", "value": ""})
        self.assertIsNone(self.crm.get_contact(cid)["fields"]["budget"])
        c.post(f"/contacts/{cid}/unsubscribe")
        self.assertIsNotNone(self.crm.get_contact(cid)["unsubscribed_at"])
        page = c.get(f"/contacts/{cid}")[2]
        self.assertIn("Called, wants a sample", page)
        self.assertEqual(c.get("/contacts/999")[0], 404)

    def test_search_and_filters(self):
        c = self.client()
        for i in range(3):
            self.crm.upsert_contact(f"p{i}@example.com", first_name=f"Pat{i}")
        self.crm.add_tag(self.crm.find_contact("p1@example.com"), "vip")
        page = c.get("/contacts?q=Pat2")[2]
        self.assertIn("p2@example.com", page)
        self.assertNotIn("p1@example.com", page)
        page = c.get("/contacts?tag=vip")[2]
        self.assertIn("p1@example.com", page)
        self.assertNotIn("p0@example.com", page)

    def test_manual_send_checks_consent(self):
        c = self.client()
        cid = self.crm.upsert_contact("s@example.com")
        _, headers, _ = c.post(f"/contacts/{cid}/send", {"template": "welcome_1", "nonce": "n1"})
        self.assertIn("skipped: no consent", urllib.parse.unquote_plus(headers["Location"]))
        self.assertEqual(len(self.crm.provider.sent), 0)
        self.crm.grant_consent(cid, "express", "test")
        _, headers, _ = c.post(f"/contacts/{cid}/send", {"template": "welcome_1", "nonce": "n2"})
        self.assertIn("Email sent", urllib.parse.unquote_plus(headers["Location"]))
        _, headers, _ = c.post(f"/contacts/{cid}/send", {"template": "welcome_1", "nonce": "n2"})  # double click
        self.assertIn("Already sent", urllib.parse.unquote_plus(headers["Location"]))
        self.assertEqual(len(self.crm.provider.sent), 1)
        self.assertIn("err=", c.post(f"/contacts/{cid}/send", {"template": "welcome_1"})[1]["Location"])  # no nonce

    def test_manual_enroll(self):
        c = self.client()
        cid = self.crm.upsert_contact("m@example.com")
        self.crm.grant_consent(cid, "express", "test")
        c.post(f"/contacts/{cid}/enroll", {"automation": "welcome_series"})
        self.assertEqual(self.crm.db.execute("SELECT COUNT(*) FROM enrollments WHERE contact_id = ?", (cid,)).fetchone()[0], 1)
        _, headers, _ = c.post(f"/contacts/{cid}/enroll", {"automation": "welcome_series"})
        self.assertIn("err=", headers["Location"])  # re-entry 'never'

    def test_csv_import_keeps_consent_only_with_proof(self):
        c = self.client()
        csv_text = ("email,first_name,tags,consent,consent_date,consent_source\n"
                    "a1@example.com,Ann,vip;old,express,2025-05-01,newsletter form\n"
                    "a2@example.com,Bo,,express,,\n"
                    "not-an-email,Cy,,,,\n")
        status, _, page = c.post("/contacts/import", {"list_name": "mailchimp", "csv": csv_text})
        self.assertEqual(status, 200)
        self.assertIn("2 new", page)
        self.assertIn("1 invalid", page)
        self.assertEqual(self.crm.get_contact(self.crm.find_contact("a1@example.com"))["consent"], "express")
        self.assertEqual(self.crm.get_contact(self.crm.find_contact("a2@example.com"))["consent"], "none")
        self.assertIn("err=", c.post("/contacts/import", {"list_name": "x", "csv": "name\nBob\n"})[1]["Location"])


class PipelineTests(AdminBase):
    def setUp(self):
        super().setUp()
        self.crm.set_setting("pipelines", {"sales": ["New", "Quoted", "Won"]})

    def test_drag_a_deal(self):
        c = self.client()
        cid = self.crm.upsert_contact("d@example.com")
        self.crm.set_stage(cid, "sales", "New")
        deal = self.crm.db.execute("SELECT id FROM deals").fetchone()[0]
        self.assertIn("d@example.com", c.get("/pipeline")[2])
        status, _, body = c.post_json("/pipeline/move", {"deal_id": deal, "stage": "Quoted"})
        self.assertEqual(status, 200, body)
        self.assertEqual(self.crm.db.execute("SELECT stage FROM deals").fetchone()[0], "Quoted")
        self.assertEqual(c.post_json("/pipeline/move", {"deal_id": deal, "stage": "Nope"})[0], 400)
        self.assertEqual(c.post_json("/pipeline/move", {"deal_id": 999, "stage": "Won"})[0], 404)


class AutomationTests(AdminBase):
    def flow(self, **over):
        auto = {"name": "Cart follow-up", "active": True, "trigger": {"event": "cart.updated"}, "reentry": "never",
                "steps": [{"action": "wait", "hours": 1},
                          {"action": "if_else", "condition": {"has_tag": "customer"},
                           "then": [{"action": "send_email", "template": "welcome_1"}],
                           "else": [{"action": "add_tag", "tag": "prospect"}]}]}
        auto.update(over)
        return auto

    def test_builder_pages(self):
        c = self.client()
        self.assertEqual(c.get("/automations")[0], 200)
        status, _, page = c.get("/automations/welcome_series")
        self.assertEqual(status, 200)
        self.assertIn("builder-data", page)
        self.assertIn("/static/builder.js", page)
        self.assertEqual(c.get("/automations/new")[0], 200)
        self.assertEqual(c.get("/automations/nope")[0], 404)

    def test_create_validate_save_toggle_delete(self):
        c = self.client()
        status, _, body = c.post_json("/automations//save", {"automation": self.flow()})
        self.assertEqual(status, 200, body)
        key = json.loads(body)["key"]
        self.assertEqual(key, "cart_follow_up")
        row = self.crm.db.execute("SELECT * FROM automations WHERE key = ?", (key,)).fetchone()
        self.assertEqual(json.loads(row["steps"])[1]["action"], "if_else")
        # Same name again gets a new key, never overwrites.
        self.assertEqual(json.loads(c.post_json("/automations//save", {"automation": self.flow()})[2])["key"], "cart_follow_up_2")
        # Known-bad: unknown template inside a branch, empty name, nonsense trigger.
        bad = self.flow(steps=[{"action": "if_else", "condition": {"has_tag": "x"},
                                "then": [{"action": "send_email", "template": "nope"}], "else": []}])
        status, _, body = c.post_json(f"/automations/{key}/save", {"automation": bad})
        self.assertEqual(status, 422)
        self.assertIn("nope", body)
        self.assertEqual(c.post_json(f"/automations/{key}/save", {"automation": self.flow(name="")})[0], 400)
        self.assertEqual(c.post_json(f"/automations/{key}/save", {"automation": self.flow(trigger={})})[0], 422)
        # Edit and save.
        edited = self.flow(name="Cart follow-up v2")
        self.assertEqual(c.post_json(f"/automations/{key}/save", {"automation": edited})[0], 200)
        self.assertEqual(self.crm.db.execute("SELECT name FROM automations WHERE key = ?", (key,)).fetchone()[0], "Cart follow-up v2")
        # Toggle off/on, delete.
        c.post(f"/automations/{key}/toggle")
        self.assertEqual(self.crm.db.execute("SELECT active FROM automations WHERE key = ?", (key,)).fetchone()[0], 0)
        c.post(f"/automations/{key}/toggle")
        self.assertEqual(self.crm.db.execute("SELECT active FROM automations WHERE key = ?", (key,)).fetchone()[0], 1)
        c.post(f"/automations/{key}/delete")
        self.assertIsNone(self.crm.db.execute("SELECT 1 FROM automations WHERE key = ?", (key,)).fetchone())

    def test_saved_branch_actually_runs(self):
        c = self.client()
        c.post_json("/automations//save", {"automation": self.flow()})
        returning = self.crm.upsert_contact("r@example.com")
        self.crm.grant_consent(returning, "express", "test")
        self.crm.add_tag(returning, "customer")
        newbie = self.crm.upsert_contact("n@example.com")
        for cid in (returning, newbie):
            self.crm.record_event(cid, "cart.updated", {"cart_id": f"c{cid}", "items": [], "total": "10.00",
                                                       "checkout_url": "https://shop.example/checkout"})
        self.clock.advance(hours=1, minutes=1)
        self.crm.run_due()
        self.assertEqual([m.to for m, _ in self.crm.provider.sent], ["r@example.com"])
        self.assertIn("prospect", self.crm.get_contact(newbie)["tags"])

    def test_viewer_cannot_save(self):
        auth.create_user(self.crm.db, "v@demo.example", PASSWORD, "viewer")
        v = self.client("v@demo.example")
        self.assertEqual(v.post_json("/automations//save", {"automation": self.flow()})[0], 403)
        self.assertIn('"can_write": false', v.get("/automations/welcome_series")[2])


class TemplateSegmentSettingsTests(AdminBase):
    def test_email_template_save_validate_preview(self):
        c = self.client()
        self.assertEqual(c.get("/templates")[0], 200)
        self.assertEqual(c.get("/templates/email/welcome_1")[0], 200)
        status, _, page = c.post("/templates/email/new", {"key": "promo_1", "kind": "marketing", "subject": "Hi {{first_name|there}}",
                                                          "html": "<p>{{nonsense.path}}</p>"})
        self.assertEqual(status, 422)
        self.assertIn("nonsense", page)
        status, headers, _ = c.post("/templates/email/new", {"key": "promo_1", "kind": "marketing", "subject": "Hi {{first_name|there}}",
                                                             "html": "<p>Hello {{first_name|there}}</p>"})
        self.assertEqual(status, 303)
        self.assertEqual(self.crm.db.execute("SELECT subject FROM templates WHERE key = 'promo_1'").fetchone()[0], "Hi {{first_name|there}}")
        self.assertEqual(c.post("/templates/email/new", {"key": "promo_1", "kind": "marketing", "subject": "x", "html": "x"})[0], 422)
        status, _, body = c.post_json("/templates/preview", {"channel": "email", "kind": "marketing",
                                                              "subject": "Hi {{first_name}}", "html": "<p>{{event.data.items_summary}}</p>"})
        data = json.loads(body)
        self.assertEqual(data["subject"], "Hi Sam")
        self.assertIn("2 x Mint Pouches", data["html"])
        self.assertIn("Unsubscribe", data["html"])  # footer added

    def test_template_in_use_is_protected(self):
        c = self.client()
        _, headers, _ = c.post("/templates/email/welcome_1/delete")
        self.assertIn("err=", headers["Location"])
        self.assertIsNotNone(self.crm.db.execute("SELECT 1 FROM templates WHERE key = 'welcome_1'").fetchone())
        tpl = self.crm.db.execute("SELECT * FROM templates WHERE key = 'welcome_1'").fetchone()
        status, _, page = c.post("/templates/email/welcome_1", {"kind": "internal", "subject": tpl["subject"], "html": tpl["html"]})
        self.assertEqual(status, 422)

    def test_sms_template(self):
        c = self.client()
        status, _, _ = c.post("/templates/sms/new", {"key": "promo_sms", "kind": "marketing", "body": "Hi {{first_name|there}}, new stock is in."})
        self.assertEqual(status, 303)
        self.assertEqual(c.get("/templates/sms/promo_sms")[0], 200)
        _, _, body = c.post_json("/templates/preview", {"channel": "sms", "kind": "marketing", "body": "Hi {{first_name}}"})
        self.assertIn("Reply STOP", json.loads(body)["text"])

    def test_segments(self):
        c = self.client()
        self.assertEqual(c.get("/segments")[0], 200)
        cid = self.crm.upsert_contact("vip@example.com")
        self.crm.add_tag(cid, "vip")
        rules = json.dumps({"all": [{"has_tag": "vip"}, {"field": "email", "contains": "@"}]})
        self.assertEqual(c.post("/segments/new", {"key": "vips", "name": "VIPs", "rules": rules})[0], 303)
        status, _, page = c.get("/segments/vips")
        self.assertIn("vip@example.com", page)
        self.assertEqual(c.post("/segments/new", {"key": "bad", "name": "Bad", "rules": '{"bogus": 1}'})[0], 422)
        self.assertEqual(c.post("/segments/new", {"key": "bad", "name": "Bad", "rules": "not json"})[0], 422)

    def test_settings(self):
        c = self.client()
        form = {key: self.crm.settings.get(key) or "" for key, _, _ in __import__("crm.admin", fromlist=["x"]).SETTING_FIELDS}
        status, _, page = c.post("/settings", {**form, "business_name": "", "pipelines": "sales: New, Won"})
        self.assertEqual(status, 422)
        self.assertIn("Business name is required", page)
        status, _, page = c.post("/settings", {**form, "base_url": "ftp://x", "pipelines": "sales: New, Won"})
        self.assertEqual(status, 422)
        status, _, _ = c.post("/settings", {**form, "business_name": "Renamed Co", "pipelines": "sales: New, Won\nbad line"})
        self.assertEqual(status, 422)
        status, _, _ = c.post("/settings", {**form, "business_name": "Renamed Co", "pipelines": "sales: New, Won"})
        self.assertEqual(status, 303)
        self.assertEqual(self.crm.settings["business_name"], "Renamed Co")
        self.assertEqual(self.crm.settings["pipelines"], {"sales": ["New", "Won"]})

    def test_users(self):
        c = self.client()
        self.assertIn("ok=", c.post("/users", {"email": "s2@demo.example", "name": "Sam", "role": "staff", "password": PASSWORD})[1]["Location"])
        self.assertIn("err=", c.post("/users", {"email": "s2@demo.example", "role": "staff", "password": PASSWORD})[1]["Location"])
        self.assertIn("err=", c.post("/users", {"email": "s3@demo.example", "role": "staff", "password": "short"})[1]["Location"])
        uid = self.crm.db.execute("SELECT id FROM users WHERE email = 's2@demo.example'").fetchone()[0]
        c.post(f"/users/{uid}", {"do": "role", "role": "viewer"})
        self.assertEqual(auth.get_user(self.crm.db, uid)["role"], "viewer")
        self.assertIn("err=", c.post(f"/users/{self.owner_id}", {"do": "role", "role": "staff"})[1]["Location"])

    def test_messages_and_overview(self):
        c = self.client()
        cid = self.crm.upsert_contact("o@example.com")
        self.crm.grant_consent(cid, "express", "test")
        self.crm.send_template(cid, "welcome_1", "k1")
        page = c.get("/messages")[2]
        self.assertIn("o@example.com", page)
        self.assertIn("Dry run", page)
        self.assertIn("Emails sent, 30 days", c.get("/")[2])


class TwilioWebhookTests(AdminBase):
    def sign(self, url, params, token="tw-token"):
        data = url + "".join(k + params[k] for k in sorted(params))
        return base64.b64encode(hmac.new(token.encode(), data.encode(), hashlib.sha1).digest()).decode()

    def test_stop_reply(self):
        app = make_app(self.crm, {**SECRETS, "twilio_token": "tw-token"})
        self.crm.set_setting("base_url", "https://crm.demo.example")
        cid = self.crm.upsert_contact("t@example.com", phone="403-555-0199")
        params = {"From": "+14035550199", "Body": " stop ", "MessageSid": "SM1"}
        body = urllib.parse.urlencode(params).encode()
        c = Client(app)
        self.assertEqual(c.request("POST", "/webhooks/twilio", body=body, headers={"X-Twilio-Signature": "bad"})[0], 401)
        sig = self.sign("https://crm.demo.example/webhooks/twilio", params)
        status, headers, out = c.request("POST", "/webhooks/twilio", body=body, headers={"X-Twilio-Signature": sig})
        self.assertEqual(status, 200)
        self.assertIn("<Response>", out)
        self.assertIsNotNone(self.crm.get_contact(cid)["sms_unsubscribed_at"])


if __name__ == "__main__":
    unittest.main()
