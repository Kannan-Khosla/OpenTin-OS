"""Email and SMS providers.

Email: OutboxProvider = dry run (nothing leaves the machine); ResendProvider = real sending.
SMS:   SmsOutboxProvider = dry run;                          TwilioProvider = real sending.
"""
import base64
import json
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field

from .errors import ConfigError, ProviderError

USER_AGENT = "pathworks-crm-prototype/0.1"


@dataclass
class Message:
    to: str
    sender: str
    subject: str
    html: str
    text: str
    headers: dict = field(default_factory=dict)
    tags: dict = field(default_factory=dict)
    reply_to: str | None = None


class OutboxProvider:
    """Keeps messages in memory instead of sending them. Used by tests, the demo, and installs without a key."""
    live = False

    def __init__(self):
        self.sent = []

    def send(self, msg, idempotency_key):
        self.sent.append((msg, idempotency_key))
        return f"outbox_{len(self.sent)}"


def _tag_safe(value):
    # Resend tag names/values: ASCII letters, numbers, underscores and dashes only.
    return re.sub(r"[^A-Za-z0-9_-]", "_", str(value))[:256]


class ResendProvider:
    """Sends through the Resend REST API (https://resend.com/docs/api-reference/emails/send-email)."""
    live = True
    API = "https://api.resend.com"

    def __init__(self, api_key, min_interval=0.2, opener=urllib.request.urlopen,
                 sleep=time.sleep, clock=time.monotonic):
        if not api_key:
            raise ConfigError("RESEND_API_KEY is not set")
        self._key = api_key
        # Resend's default limit is 10 requests/second per team, shared by every key: stay at half of it.
        self._min_interval = min_interval
        self._opener, self._sleep, self._clock = opener, sleep, clock
        self._last = None

    def __repr__(self):
        return "ResendProvider(key=***)"

    def _request(self, method, path, body=None, extra_headers=None):
        if self._last is not None:
            wait = self._min_interval - (self._clock() - self._last)
            if wait > 0:
                self._sleep(wait)
        self._last = self._clock()
        headers = {"Authorization": f"Bearer {self._key}", "Content-Type": "application/json",
                   "User-Agent": USER_AGENT, **(extra_headers or {})}
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(self.API + path, data=data, method=method, headers=headers)
        try:
            with self._opener(req, timeout=20) as resp:
                return json.loads(resp.read().decode() or "{}")
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode(errors="replace")[:300]
            raise ProviderError(f"Resend HTTP {exc.code}: {detail}") from None
        except urllib.error.URLError as exc:
            raise ProviderError(f"Resend unreachable: {exc.reason}") from None

    def send(self, msg, idempotency_key):
        body = {"from": msg.sender, "to": [msg.to], "subject": msg.subject, "html": msg.html, "text": msg.text}
        if msg.headers:
            body["headers"] = msg.headers
        if msg.tags:
            body["tags"] = [{"name": _tag_safe(k), "value": _tag_safe(v)} for k, v in msg.tags.items()]
        if msg.reply_to:
            body["reply_to"] = msg.reply_to
        result = self._request("POST", "/emails", body, {"Idempotency-Key": idempotency_key[:256]})
        if "id" not in result:
            raise ProviderError(f"Resend returned no id: {str(result)[:200]}")
        return result["id"]

    def get_email(self, email_id):
        return self._request("GET", "/emails/" + urllib.parse.quote(email_id, safe=""))


# ------------------------------------------------------------------ SMS
@dataclass
class SmsMessage:
    to: str      # +E.164, e.g. +14035550100
    body: str    # final text, opt-out line already added


class SmsOutboxProvider:
    """Keeps text messages in memory instead of sending them (tests, the demo, installs without Twilio)."""
    live = False

    def __init__(self):
        self.sent = []

    def send(self, msg, idempotency_key):
        self.sent.append((msg, idempotency_key))
        return f"sms_outbox_{len(self.sent)}"


class TwilioProvider:
    """Sends SMS through Twilio's Messages API (POST /2010-04-01/Accounts/{sid}/Messages.json,
    form-encoded To/From/Body, HTTP Basic auth with the account SID and auth token).

    Every failure raises (ConfigError when not configured, ProviderError when Twilio refuses or is
    unreachable); it never returns without a message SID. Twilio's create-message call takes no
    idempotency key (not found in their docs when this was written), so the guard against double
    sends is the CRM's own sms.idempotency_key row, written before this is called."""
    live = True
    API = "https://api.twilio.com/2010-04-01"

    def __init__(self, account_sid, auth_token, from_number, opener=urllib.request.urlopen):
        missing = [name for name, value in (("account_sid", account_sid), ("auth_token", auth_token),
                                            ("from_number", from_number)) if not value]
        if missing:
            raise ConfigError("Twilio is not configured, missing: " + ", ".join(missing))
        self._sid, self._token, self.from_number = account_sid, auth_token, from_number
        self._opener = opener

    def __repr__(self):
        return "TwilioProvider(sid=***, token=***)"

    def send(self, msg, idempotency_key):
        url = f"{self.API}/Accounts/{urllib.parse.quote(self._sid, safe='')}/Messages.json"
        data = urllib.parse.urlencode({"To": msg.to, "From": self.from_number, "Body": msg.body}).encode()
        auth = base64.b64encode(f"{self._sid}:{self._token}".encode()).decode()
        req = urllib.request.Request(url, data=data, method="POST", headers={
            "Authorization": f"Basic {auth}", "Content-Type": "application/x-www-form-urlencoded",
            "Accept": "application/json", "User-Agent": USER_AGENT})
        try:
            with self._opener(req, timeout=20) as resp:
                raw = resp.read()
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode(errors="replace")[:300]
            raise ProviderError(f"Twilio HTTP {exc.code}: {detail}") from None
        except urllib.error.URLError as exc:
            raise ProviderError(f"Twilio unreachable: {exc.reason}") from None
        try:
            result = json.loads(raw.decode() or "{}")
        except ValueError:
            raise ProviderError("Twilio returned a response that isn't JSON") from None
        if not isinstance(result, dict) or not result.get("sid"):
            raise ProviderError(f"Twilio returned no message sid: {str(result)[:200]}")
        if result.get("status") in ("failed", "undelivered"):
            raise ProviderError(f"Twilio says {result['status']}: {result.get('error_message') or result.get('error_code')}")
        return result["sid"]
