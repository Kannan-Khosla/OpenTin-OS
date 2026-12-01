"""The Resend client, tested with fake transports only: no network, no real key, no real sends."""
import copy
import email.message
import io
import json
import traceback
import urllib.error
from datetime import datetime

import pytest

from dashboard import resend_api
from dashboard.resend_api import Approval, HttpTransport, ResendClient, ResendError

FAKE_KEY = "re_FAKEkey1234567890abcdef"      # not a real key: only ever handed to fakes
NOW = datetime(2026, 10, 15, 21, 0)
GOOD = Approval("Abdullah", "SEND", True, NOW)


class FakeTransport:
    """Records every call; replies from `responses[(method, path)]` or raises queued errors first."""

    def __init__(self, responses=None, errors=None):
        self.calls = []
        self.responses = responses or {}
        self.errors = list(errors or [])

    def __call__(self, method, path, params, body):
        self.calls.append((method, path, copy.deepcopy(params), copy.deepcopy(body)))
        if self.errors:
            raise self.errors.pop(0)
        reply = self.responses.get((method, path))
        if callable(reply):
            return reply(params, body)
        return reply if reply is not None else {"object": "fake", "id": "fake-id"}


@pytest.fixture
def sleeps(monkeypatch):
    slept = []
    monkeypatch.setattr(resend_api, "_sleep", slept.append)
    return slept


def client(fake=None, writes=True):
    return ResendClient(transport=fake or FakeTransport(), allow_writes=writes)


WRITE_CALLS = {
    "create_template": lambda c: c.create_template("Welcome", "Hi", "<p>Hi</p>", "Hi", "OpenTin <hi@updates.opentin.ca>"),
    "update_template": lambda c: c.update_template("tpl-1", subject="New"),
    "create_segment": lambda c: c.create_segment("lapsed"),
    "create_contact": lambda c: c.create_contact("delivered@resend.dev"),
    "create_broadcast": lambda c: c.create_broadcast("seg-1", "OpenTin <hi@updates.opentin.ca>", "Hi", "<p>Hi</p>",
                                                     None, "October"),
    "update_broadcast": lambda c: c.update_broadcast("b-1", subject="New"),
    "create_automation": lambda c: c.create_automation("Welcome", [], []),
    "update_automation": lambda c: c.update_automation("a-1", name="New"),
    "create_event": lambda c: c.create_event("order.placed"),
    "send_test": lambda c: c.send_test("OpenTin <hi@updates.opentin.ca>", "delivered@resend.dev", "Hi", "<p>Hi</p>"),
    "send_broadcast": lambda c: c.send_broadcast("b-1", GOOD),
    "enable_automation": lambda c: c.enable_automation("a-1", GOOD),
}


# ---------------------------------------------------------------- the write switch

@pytest.mark.parametrize("name", sorted(WRITE_CALLS))
def test_every_write_is_refused_when_writes_are_off(name):
    fake = FakeTransport()
    with pytest.raises(ResendError) as caught:
        WRITE_CALLS[name](client(fake, writes=False))
    assert caught.value.status == 403 and caught.value.message == "Writes are switched off"
    assert fake.calls == []


@pytest.mark.parametrize("name", sorted(WRITE_CALLS))
def test_every_write_goes_through_when_writes_are_on(name):
    fake = FakeTransport()
    WRITE_CALLS[name](client(fake, writes=True))
    assert len(fake.calls) == 1 and fake.calls[0][0] in ("POST", "PATCH")


def test_write_switch_follows_the_environment(monkeypatch):
    monkeypatch.setenv("OPENTIN_RESEND_WRITES", "0")
    assert ResendClient(transport=FakeTransport()).allow_writes is False
    monkeypatch.setenv("OPENTIN_RESEND_WRITES", "1")
    assert ResendClient(transport=FakeTransport()).allow_writes is True
    monkeypatch.delenv("OPENTIN_RESEND_WRITES")
    assert ResendClient(transport=FakeTransport()).allow_writes is True     # default on
    monkeypatch.setenv("OPENTIN_RESEND_WRITES", "0")
    assert ResendClient(transport=FakeTransport(), allow_writes=True).allow_writes is True   # explicit wins


def test_reads_still_work_with_writes_off_and_follow_pagination():
    pages = {None: {"object": "list", "has_more": True, "data": [{"id": "t1"}, {"id": "t2"}]},
             "t2": {"object": "list", "has_more": False, "data": [{"id": "t3"}]}}
    fake = FakeTransport({("GET", "/templates"): lambda params, body: pages[params.get("after")]})
    assert [t["id"] for t in client(fake, writes=False).list_templates()] == ["t1", "t2", "t3"]
    assert [c[2] for c in fake.calls] == [{"limit": 100}, {"limit": 100, "after": "t2"}]


def test_list_contacts_filters_by_segment_and_list_emails_stops_at_the_limit():
    fake = FakeTransport({("GET", "/contacts"): {"has_more": False, "data": []},
                          ("GET", "/emails"): lambda p, b: {"has_more": True,
                                                            "data": [{"id": f"{p.get('after')}-{i}"} for i in range(100)]}})
    c = client(fake)
    c.list_contacts(segment_id="seg-1")
    assert fake.calls[-1][2] == {"segment_id": "seg-1", "limit": 100}
    assert len(c.list_emails(limit=150)) == 150 and len([x for x in fake.calls if x[1] == "/emails"]) == 2


# ---------------------------------------------------------------- test sends

@pytest.mark.parametrize("to", [
    "someone@gmail.com",
    ["delivered@resend.dev", "someone@gmail.com"],
    "delivered@resend.dev, someone@gmail.com",           # two addresses smuggled in one string
    "delivered@resend.dev.example.com",
    "someone@notresend.dev",
    "random@resend.dev",                                  # not one of the approved test inboxes
    "Delivered <delivered@resend.dev>",
    [],
    "",
])
def test_send_test_refuses_anything_but_resend_test_inboxes(to):
    fake = FakeTransport()
    with pytest.raises(ResendError) as caught:
        client(fake).send_test("OpenTin <hi@updates.opentin.ca>", to, "Hi", "<p>Hi</p>")
    assert caught.value.status == 403 and "test inbox" in caught.value.message
    assert fake.calls == []


def test_send_test_sends_to_resend_test_inboxes():
    fake = FakeTransport({("POST", "/emails"): {"id": "email-1"}})
    to = ["delivered@resend.dev", "bounced+welcome@resend.dev", " Complained@Resend.dev "]
    assert client(fake).send_test("OpenTin <hi@updates.opentin.ca>", to, "Hi", "<p>Hi</p>", "Hi") == {"id": "email-1"}
    method, path, _, body = fake.calls[0]
    assert (method, path) == ("POST", "/emails")
    assert body == {"from": "OpenTin <hi@updates.opentin.ca>", "to": [t.strip() for t in to], "subject": "Hi",
                    "html": "<p>Hi</p>", "text": "Hi"}


# ---------------------------------------------------------------- drafts never send

def test_create_broadcast_is_always_a_draft():
    fake = FakeTransport()
    client(fake).create_broadcast("seg-1", "OpenTin <hi@updates.opentin.ca>", "Hi", "<p>Hi</p>", "Hi", "October",
                                  reply_to="hi@updates.opentin.ca")
    assert len(fake.calls) == 1
    method, path, _, body = fake.calls[0]
    assert (method, path) == ("POST", "/broadcasts")
    assert body["send"] is False and "scheduled_at" not in body
    assert not any(c[1].endswith("/send") for c in fake.calls)


@pytest.mark.parametrize("fields", [{"send": True}, {"scheduled_at": "in 1 min"}, {"subject": "x", "send": True}])
def test_update_broadcast_cannot_send(fields):
    fake = FakeTransport()
    with pytest.raises(ResendError) as caught:
        client(fake).update_broadcast("b-1", **fields)
    assert caught.value.status == 403 and fake.calls == []


def test_create_automation_is_always_disabled():
    fake = FakeTransport()
    client(fake).create_automation("Welcome", [{"key": "start", "type": "trigger", "config": {"event_name": "x"}}], [])
    assert fake.calls[0][:2] == ("POST", "/automations") and fake.calls[0][3]["status"] == "disabled"


def test_update_automation_refuses_enabled_without_approval():
    fake = FakeTransport()
    c = client(fake)
    for approval in (None, Approval("Abdullah", "send", True, NOW)):
        with pytest.raises(ResendError) as caught:
            c.update_automation("a-1", status="enabled", approval=approval)
        assert caught.value.status == 403
    assert fake.calls == []
    c.update_automation("a-1", status="disabled")                 # switching off needs no approval
    c.update_automation("a-1", status="enabled", approval=GOOD)
    assert [x[3] for x in fake.calls] == [{"status": "disabled"}, {"status": "enabled"}]
    with pytest.raises(ValueError):
        c.update_automation("a-1", steps=[])                      # Resend wants steps + connections together


# ---------------------------------------------------------------- approvals for real sends

BAD_APPROVALS = [
    None,
    {"approved_by": "Abdullah", "typed_confirmation": "SEND", "checklist_passed": True},   # not an Approval
    Approval("Abdullah", "send", True, NOW),
    Approval("Abdullah", "SEND IT", True, NOW),
    Approval("Abdullah", "", True, NOW),
    Approval("Abdullah", "SEND", False, NOW),
    Approval("Abdullah", "SEND", "yes", NOW),           # truthy is not enough: it must be True
    Approval("", "SEND", True, NOW),
    Approval("   ", "SEND", True, NOW),
]


@pytest.mark.parametrize("approval", BAD_APPROVALS)
def test_real_sends_refuse_invalid_approvals(approval):
    fake = FakeTransport()
    c = client(fake)
    for call in (lambda: c.send_broadcast("b-1", approval), lambda: c.enable_automation("a-1", approval)):
        with pytest.raises(ResendError) as caught:
            call()
        assert caught.value.status == 403
    assert fake.calls == []


def test_real_sends_go_through_with_a_valid_approval():
    fake = FakeTransport()
    c = client(fake)
    assert Approval("Abdullah", "  SEND ", True, NOW).is_valid()
    c.send_broadcast("b-1", GOOD)
    c.send_broadcast("b-1", GOOD, scheduled_at="in 1 hour")
    c.enable_automation("a-1", GOOD)
    assert fake.calls == [("POST", "/broadcasts/b-1/send", None, {}),
                          ("POST", "/broadcasts/b-1/send", None, {"scheduled_at": "in 1 hour"}),
                          ("PATCH", "/automations/a-1", None, {"status": "enabled"})]


# ---------------------------------------------------------------- input checks

@pytest.mark.parametrize("bad", ["../domains", "a/b", "a?b=1", "..", "", " ", None, "x" * 200])
def test_ids_cannot_change_the_request_path(bad):
    fake = FakeTransport()
    with pytest.raises(ResendError) as caught:
        client(fake).get_template(bad)
    assert caught.value.status == 400 and fake.calls == []


@pytest.mark.parametrize("bad", ["not-an-email", "a@b", "a@b.com, c@d.com", "a b@c.com", "", None])
def test_create_contact_checks_the_address_and_never_echoes_it(bad):
    fake = FakeTransport()
    with pytest.raises(ResendError) as caught:
        client(fake).create_contact(bad)
    assert caught.value.status == 400 and fake.calls == []
    assert bad is None or not bad or bad not in str(caught.value)


def test_create_contact_body():
    fake = FakeTransport()
    client(fake).create_contact("delivered@resend.dev", first_name="Test", segment_ids=["seg-1"])
    assert fake.calls[0][3] == {"email": "delivered@resend.dev", "unsubscribed": False, "first_name": "Test",
                                "segments": [{"id": "seg-1"}]}


def test_create_event_rejects_reserved_names_and_bad_schemas():
    c = client()
    with pytest.raises(ValueError):
        c.create_event("resend:email.sent")
    with pytest.raises(ValueError):
        c.create_event("order.placed", {"order_id": "uuid"})
    c.create_event("order.placed", {"order_id": "string"})


def test_update_template_maps_from_and_rejects_unknown_fields():
    fake = FakeTransport()
    c = client(fake)
    c.update_template("tpl-1", from_="OpenTin <hi@updates.opentin.ca>", subject="New")
    assert fake.calls[0][1:] == ("/templates/tpl-1", None, {"from": "OpenTin <hi@updates.opentin.ca>", "subject": "New"})
    with pytest.raises(ValueError):
        c.update_template("tpl-1", status="published")


# ---------------------------------------------------------------- 429 retries

def test_429_is_retried_then_succeeds(sleeps):
    fake = FakeTransport({("GET", "/domains"): {"has_more": False, "data": [{"id": "d1"}]}},
                         errors=[ResendError(429, "Too many requests", retry_after=2.0)])
    assert client(fake).list_domains() == [{"id": "d1"}]
    assert len(fake.calls) == 2 and sleeps == [2.0]


def test_429_gives_up_after_three_retries(sleeps):
    fake = FakeTransport(errors=[ResendError(429, "Too many requests") for _ in range(5)])
    with pytest.raises(ResendError) as caught:
        client(fake).list_domains()
    assert caught.value.status == 429
    assert len(fake.calls) == 4 and sleeps == [resend_api.RETRY_DEFAULT] * 3


def test_daily_quota_429_is_not_retried(sleeps):
    fake = FakeTransport(errors=[ResendError(429, "Daily quota", name="daily_quota_exceeded")])
    with pytest.raises(ResendError):
        client(fake).list_domains()
    assert len(fake.calls) == 1 and sleeps == []


# ---------------------------------------------------------------- the HTTPS transport, with a fake urlopen

class FakeResponse:
    def __init__(self, payload):
        self._raw = json.dumps(payload).encode()

    def read(self):
        return self._raw

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def http_error(code, payload, retry_after=None):
    headers = email.message.Message()
    if retry_after is not None:
        headers["Retry-After"] = retry_after
    return urllib.error.HTTPError("https://api.resend.com/x", code, "error", headers,
                                  io.BytesIO(json.dumps(payload).encode()))


class FakeUrlopen:
    def __init__(self, *outcomes):
        self.outcomes = list(outcomes)
        self.requests = []

    def __call__(self, request, timeout=None):
        self.requests.append(request)
        outcome = self.outcomes.pop(0)
        if isinstance(outcome, BaseException):
            raise outcome
        return FakeResponse(outcome)


def test_http_transport_retries_a_server_429_and_sends_the_right_headers(sleeps):
    opener = FakeUrlopen(http_error(429, {"name": "rate_limit_exceeded", "message": "Too many"}, retry_after="0.2"),
                         {"object": "list", "has_more": False, "data": [{"id": "d1"}]})
    c = ResendClient(transport=HttpTransport(key_source=lambda: FAKE_KEY, urlopen=opener, sleep=sleeps.append))
    assert c.list_domains() == [{"id": "d1"}]
    assert len(opener.requests) == 2 and 0.2 in sleeps
    req = opener.requests[-1]
    assert req.get_method() == "GET" and req.full_url == "https://api.resend.com/domains?limit=100"
    assert req.get_header("Authorization") == "Bearer " + FAKE_KEY
    assert req.get_header("User-agent") == "opentin-dashboard/1.2"


def test_http_transport_sends_json_bodies(sleeps):
    opener = FakeUrlopen({"object": "segment", "id": "seg-1"})
    c = ResendClient(transport=HttpTransport(key_source=lambda: FAKE_KEY, urlopen=opener, sleep=sleeps.append),
                     allow_writes=True)
    c.create_segment("lapsed")
    req = opener.requests[0]
    assert req.get_method() == "POST" and json.loads(req.data) == {"name": "lapsed"}
    assert req.get_header("Content-type") == "application/json"


def test_calls_are_spaced_at_least_min_gap_apart(monkeypatch):
    slept, now = [], [100.0]
    monkeypatch.setattr(resend_api, "_last_call", 99.8)       # the previous call was 0.2 s ago
    resend_api._space(slept.append, lambda: now[0])
    assert slept == [pytest.approx(0.4)]


def test_error_messages_never_contain_the_key_or_addresses(sleeps):
    payload = {"name": "validation_error",
               "message": f"API key {FAKE_KEY} is invalid; you can only send to owner@example.com"}
    opener = FakeUrlopen(http_error(401, payload), urllib.error.URLError(f"refused for {FAKE_KEY}"))
    c = ResendClient(transport=HttpTransport(key_source=lambda: FAKE_KEY, urlopen=opener, sleep=sleeps.append))
    for _ in range(2):
        with pytest.raises(ResendError) as caught:
            c.list_domains()
        shown = str(caught.value) + repr(caught.value.args) + "".join(traceback.format_exception(caught.value))
        assert FAKE_KEY not in shown and "owner@example.com" not in shown
    assert caught.value.status == 0
    assert ResendError(400, "bad key re_abcdefgh12345678 here").message == "bad key [key] here"


def test_http_error_keeps_resends_message_and_type(sleeps):
    opener = FakeUrlopen(http_error(422, {"name": "missing_required_field", "message": "Missing `html` field."}))
    c = ResendClient(transport=HttpTransport(key_source=lambda: FAKE_KEY, urlopen=opener, sleep=sleeps.append),
                     allow_writes=True)
    with pytest.raises(ResendError) as caught:
        c.create_segment("x")
    assert (caught.value.status, caught.value.name, caught.value.message) == \
        (422, "missing_required_field", "Missing `html` field.")


def test_no_key_means_no_network_call(sleeps):
    opener = FakeUrlopen()     # would fail with IndexError if it were ever called
    c = ResendClient(transport=HttpTransport(key_source=lambda: None, urlopen=opener))
    with pytest.raises(ResendError) as caught:
        c.list_domains()
    assert caught.value.status == 401 and opener.requests == []


def test_default_transport_finds_no_key_in_tests(monkeypatch, sleeps):
    # conftest sets OPENTIN_LIVE_RESEND=0, so live_resend.api_key() is None and nothing leaves the machine.
    def boom(*a, **k):
        raise AssertionError("tests must never reach the network")
    monkeypatch.setattr(resend_api.urllib.request, "urlopen", boom)
    with pytest.raises(ResendError) as caught:
        ResendClient().list_domains()
    assert caught.value.status == 401
