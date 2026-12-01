"""A small Resend client for the email workspace (templates, campaigns, automations, audience).

Why it looks like this:
  * Every call goes through one `transport(method, path, params, body) -> dict`. The default one
    talks HTTPS to Resend; tests pass a fake, so they never touch the network or a key.
  * Abdullah approved three kinds of writes, and the client enforces each one in code, not in the UI:
      - drafts: templates, segments, contacts, events, broadcasts created as drafts (never `send`),
        automations created `disabled`;
      - test sends: only to Resend's test inboxes (delivered@ / bounced@ / complained@resend.dev);
      - real sends (send a broadcast, enable an automation): only with a valid `Approval`, which the
        UI builds after he ticks the checklist and types SEND.
  * Writes can be switched off entirely with OPENTIN_RESEND_WRITES=0 (read when a client is made).
  * The API key is read from live_resend.api_key() at call time and never stored, printed or put
    in an error message. Nothing here logs request bodies (they can hold email addresses).

Shapes follow Resend's API reference (https://resend.com/docs/api-reference), checked 2026-10-15.
"""
from __future__ import annotations

import json
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Callable, Iterable

from . import config, live_resend

API = "https://api.resend.com"
USER_AGENT = "opentin-dashboard/1.2"
MIN_GAP = 0.6            # seconds between calls: Resend allows about 2 requests per second per team
RETRIES = 3              # extra attempts after a 429 (too many requests)
RETRY_DEFAULT = 1.5      # seconds to wait after a 429 when Resend sends no Retry-After
RETRY_CAP = 30.0         # never sleep longer than this on one Retry-After
PAGE_SIZE = 100          # Resend's maximum page size
MAX_PAGES = 50           # 5,000 items per list is far beyond what OpenTin needs
TIMEOUT = 20             # seconds per HTTPS request

TEST_INBOXES = ("delivered", "bounced", "complained")   # the test addresses Abdullah approved
_TEST_ADDRESS = re.compile(r"^(?:%s)(?:\+[A-Za-z0-9._-]{1,64})?@resend\.dev$" % "|".join(TEST_INBOXES),
                           re.IGNORECASE)
_EMAIL_SHAPE = re.compile(r"^[^@\s<>(),;:\"\[\]\\]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?"
                          r"(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$")
_ANY_ADDRESS = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
_KEY_LIKE = re.compile(r"\bre_[A-Za-z0-9_]{8,}")
_ID_SHAPE = re.compile(r"^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$")   # UUIDs and template aliases
EVENT_SCHEMA_TYPES = {"string", "number", "boolean", "date"}

Transport = Callable[[str, str, "dict | None", "dict | None"], dict]

_sleep = time.sleep      # tests patch this to keep retry tests instant


def writes_allowed() -> bool:
    """OPENTIN_RESEND_WRITES=0 switches every write off; read fresh so a restart isn't needed.

    If config ever gains RESEND_WRITES it's used when the environment variable isn't set.
    """
    flag = os.environ.get("OPENTIN_RESEND_WRITES")
    if flag is not None:
        return flag != "0"
    return bool(getattr(config, "RESEND_WRITES", True))


WRITES_ALLOWED = writes_allowed()   # the value at import, for display; clients re-read it


def is_test_address(address: object) -> bool:
    """True only for Resend's approved test inboxes, optionally with a +label (delivered+x@resend.dev)."""
    return isinstance(address, str) and bool(_TEST_ADDRESS.match(address.strip()))


def looks_like_email(address: object) -> bool:
    return isinstance(address, str) and len(address) <= 254 and bool(_EMAIL_SHAPE.match(address.strip()))


class ResendError(Exception):
    """A refused or failed Resend call: `.status` (HTTP code, 0 = no response) and a short `.message`.

    The message is cleaned before it's stored: the API key (and anything shaped like a Resend key)
    and email addresses are replaced, whitespace collapsed, length capped, so it's safe to show or log.
    """

    def __init__(self, status: int, message: str, *, name: str | None = None,
                 retry_after: float | None = None, secret: str | None = None):
        self.status = int(status)
        self.message = _clean(message, secret)
        self.name = name                    # Resend's error type, e.g. "validation_error"
        self.retry_after = retry_after
        super().__init__(self.message)

    def __str__(self) -> str:
        return f"Resend {self.status}: {self.message}"


def _clean(message: object, secret: str | None = None) -> str:
    text = " ".join(str(message or "Request failed").split())
    if secret:
        text = text.replace(secret, "[key]")
    text = _KEY_LIKE.sub("[key]", text)
    text = _ANY_ADDRESS.sub("[address]", text)
    return text[:200]


@dataclass(frozen=True)
class Approval:
    """Abdullah's go for one real send, built by the UI after the checklist and the typed word SEND."""
    approved_by: str
    typed_confirmation: str
    checklist_passed: bool
    approved_at: datetime

    def is_valid(self) -> bool:
        return (isinstance(self.typed_confirmation, str) and self.typed_confirmation.strip() == "SEND"
                and self.checklist_passed is True
                and isinstance(self.approved_by, str) and bool(self.approved_by.strip())
                and isinstance(self.approved_at, datetime))


# ---------------------------------------------------------------- the real transport (HTTPS)

_gap_lock = threading.Lock()
_last_call = 0.0


def _space(sleep: Callable[[float], None], clock: Callable[[], float]) -> None:
    """Keep calls at least MIN_GAP apart across every client in this process (one shared limit)."""
    global _last_call
    with _gap_lock:
        wait = MIN_GAP - (clock() - _last_call)
        if wait > 0:
            sleep(wait)
        _last_call = clock()


def _retry_after(value: str | None) -> float | None:
    try:
        return max(0.0, min(RETRY_CAP, float(value))) if value else None
    except ValueError:
        return None   # an HTTP-date Retry-After: fall back to RETRY_DEFAULT


class HttpTransport:
    """HTTPS to api.resend.com with a Bearer key. Raises ResendError on 4xx/5xx with Resend's message.

    `key_source`, `urlopen`, `sleep` and `clock` can be swapped in tests; by default the key comes from
    live_resend.api_key() (RESEND_API_KEY in the environment or the Windows user settings).
    """

    def __init__(self, key_source: Callable[[], str | None] | None = None, urlopen=None,
                 sleep: Callable[[float], None] | None = None, clock: Callable[[], float] | None = None):
        self._key_source = key_source or live_resend.api_key
        self._urlopen = urlopen or urllib.request.urlopen
        self._sleep = sleep
        self._clock = clock or time.monotonic

    def __call__(self, method: str, path: str, params: dict | None, body: dict | None) -> dict:
        key = self._key_source()
        if not key:
            raise ResendError(401, "No Resend API key: set RESEND_API_KEY (and OPENTIN_LIVE_RESEND isn't 0)")
        url = API + path + ("?" + urllib.parse.urlencode(params) if params else "")
        data = None if body is None else json.dumps(body).encode("utf-8")
        headers = {"Authorization": "Bearer " + key, "User-Agent": USER_AGENT, "Accept": "application/json"}
        if data is not None:
            headers["Content-Type"] = "application/json"
        request = urllib.request.Request(url, data=data, headers=headers, method=method)
        _space(self._sleep or (lambda s: _sleep(s)), self._clock)
        try:
            with self._urlopen(request, timeout=TIMEOUT) as response:
                raw = response.read()
        except urllib.error.HTTPError as exc:
            raise _http_error(exc, key) from None      # `from None`: no traceback holding the request
        except (urllib.error.URLError, OSError) as exc:
            raise ResendError(0, f"Couldn't reach Resend ({type(exc).__name__})", secret=key) from None
        if not raw:
            return {}
        try:
            return json.loads(raw.decode("utf-8"))
        except ValueError:
            raise ResendError(502, "Resend sent a reply that isn't JSON", secret=key) from None


def _http_error(exc: urllib.error.HTTPError, key: str) -> ResendError:
    try:
        data = json.loads(exc.read().decode("utf-8", "replace") or "{}")
    except (ValueError, OSError):
        data = {}
    if not isinstance(data, dict):
        data = {}
    message = data.get("message") or data.get("error") or exc.reason or "Request failed"
    headers = exc.headers or {}
    return ResendError(exc.code, message, name=data.get("name"),
                       retry_after=_retry_after(headers.get("retry-after")), secret=key)


# ---------------------------------------------------------------- the client

def _seg(value: object) -> str:
    """One safe path segment (an id or alias). Rejects anything that could change the URL's path."""
    if not isinstance(value, str) or not _ID_SHAPE.match(value.strip()) or set(value.strip()) <= {"."}:
        raise ResendError(400, "That doesn't look like a Resend id")
    return urllib.parse.quote(value.strip(), safe="")


def _pick(fields: dict, allowed: Iterable[str], what: str) -> dict:
    """Keep only fields Resend accepts for `what`; `from_` (Python-safe) becomes Resend's `from`."""
    allowed = set(allowed)
    out = {}
    for name, value in fields.items():
        if name not in allowed:
            raise ValueError(f"Can't update '{name}' on {what}")
        out["from" if name == "from_" else name] = value
    if not out:
        raise ValueError(f"Nothing to update on {what}")
    return out


class ResendClient:
    """Reads, draft writes, test sends and approved sends against Resend.

    transport: callable (method, path, params, body) -> dict; default HttpTransport().
    allow_writes: None = writes_allowed() (OPENTIN_RESEND_WRITES, default on).
    """

    def __init__(self, transport: Transport | None = None, allow_writes: bool | None = None):
        self._transport = transport or HttpTransport()
        self.allow_writes = writes_allowed() if allow_writes is None else bool(allow_writes)

    # ---- plumbing
    def _call(self, method: str, path: str, params: dict | None = None, body: dict | None = None) -> dict:
        """One call, retried up to RETRIES times on 429 (Resend didn't process it, so retrying is safe)."""
        for attempt in range(RETRIES + 1):
            try:
                return self._transport(method, path, params, body) or {}
            except ResendError as exc:
                if exc.status != 429 or attempt == RETRIES or exc.name == "daily_quota_exceeded":
                    raise
                _sleep(exc.retry_after if exc.retry_after is not None else RETRY_DEFAULT)
        raise AssertionError("unreachable")

    def _list(self, path: str, params: dict | None = None, max_items: int | None = None) -> list[dict]:
        """Follow Resend's cursor pagination (limit + after = last id) and return one list."""
        items: list[dict] = []
        after = None
        page_size = min(PAGE_SIZE, max_items) if max_items else PAGE_SIZE
        for _ in range(MAX_PAGES):
            query = {**(params or {}), "limit": page_size, **({"after": after} if after else {})}
            page = self._call("GET", path, query)
            data = page.get("data") or []
            items.extend(data)
            if max_items and len(items) >= max_items:
                return items[:max_items]
            if not page.get("has_more") or not data or not data[-1].get("id"):
                break
            after = data[-1]["id"]
        return items

    def _require_writes(self) -> None:
        if not self.allow_writes:
            raise ResendError(403, "Writes are switched off")

    @staticmethod
    def _require_approval(approval: object) -> None:
        if not isinstance(approval, Approval) or not approval.is_valid():
            raise ResendError(403, "A real send needs approval: pass every checklist item, then type SEND")

    # ---- reads
    def list_domains(self) -> list[dict]:
        return self._list("/domains")

    def list_templates(self) -> list[dict]:
        return self._list("/templates")

    def get_template(self, template_id: str) -> dict:
        return self._call("GET", "/templates/" + _seg(template_id))

    def list_broadcasts(self) -> list[dict]:
        return self._list("/broadcasts")

    def get_broadcast(self, broadcast_id: str) -> dict:
        return self._call("GET", "/broadcasts/" + _seg(broadcast_id))

    def list_segments(self) -> list[dict]:
        return self._list("/segments")

    def list_contacts(self, segment_id: str | None = None) -> list[dict]:
        """Contacts hold email addresses: callers show them, never log them."""
        params = {"segment_id": _seg(segment_id)} if segment_id else None
        return self._list("/contacts", params)

    def list_automations(self) -> list[dict]:
        return self._list("/automations")

    def get_automation(self, automation_id: str) -> dict:
        return self._call("GET", "/automations/" + _seg(automation_id))

    def list_automation_runs(self, automation_id: str) -> list[dict]:
        return self._list(f"/automations/{_seg(automation_id)}/runs")

    def list_events(self) -> list[dict]:
        return self._list("/events")

    def list_emails(self, limit: int = 100) -> list[dict]:
        return self._list("/emails", max_items=max(1, int(limit)))

    # ---- draft writes
    def create_template(self, name: str, subject: str, html: str, text: str | None = None,
                        from_: str | None = None) -> dict:
        """A new template is a draft in Resend; publishing it (needed before automations can use it)
        is a separate step this client doesn't do."""
        self._require_writes()
        body = {"name": name, "subject": subject, "html": html}
        if text is not None:
            body["text"] = text
        if from_:
            body["from"] = from_
        return self._call("POST", "/templates", None, body)

    def update_template(self, template_id: str, **fields: Any) -> dict:
        self._require_writes()
        body = _pick(fields, ("name", "subject", "html", "text", "from_", "from", "alias", "reply_to",
                              "variables"), "a template")
        return self._call("PATCH", "/templates/" + _seg(template_id), None, body)

    def get_domain(self, domain_id: str) -> dict:
        """One domain with its DNS records and their status."""
        return self._call("GET", "/domains/" + _seg(domain_id))

    def publish_template(self, template_id: str) -> dict:
        """Publishing makes a template usable by automations. It sends nothing."""
        self._require_writes()
        return self._call("POST", f"/templates/{_seg(template_id)}/publish", None, {})

    def verify_domain(self, domain_id: str) -> dict:
        """Asks Resend to re-check the domain's DNS records now. It sends nothing."""
        self._require_writes()
        return self._call("POST", f"/domains/{_seg(domain_id)}/verify", None, {})

    def create_segment(self, name: str) -> dict:
        self._require_writes()
        if not isinstance(name, str) or not name.strip():
            raise ValueError("A segment needs a name")
        return self._call("POST", "/segments", None, {"name": name.strip()})

    def create_contact(self, email: str, first_name: str | None = None, unsubscribed: bool = False,
                       segment_ids: list[str] | None = None) -> dict:
        self._require_writes()
        if not looks_like_email(email):
            raise ResendError(400, "That isn't a valid email address")   # the address itself isn't echoed
        body: dict[str, Any] = {"email": email.strip(), "unsubscribed": bool(unsubscribed)}
        if first_name:
            body["first_name"] = first_name
        if segment_ids:
            body["segments"] = [{"id": _seg(s)} for s in segment_ids]
        return self._call("POST", "/contacts", None, body)

    def create_broadcast(self, segment_id: str, from_: str, subject: str, html: str, text: str | None,
                         name: str | None, reply_to: str | list[str] | None = None) -> dict:
        """Always a draft: `send` is pinned to False and `scheduled_at` is never passed."""
        self._require_writes()
        body: dict[str, Any] = {"segment_id": _seg(segment_id), "from": from_, "subject": subject,
                                "html": html, "send": False}
        if text is not None:
            body["text"] = text
        if name:
            body["name"] = name
        if reply_to:
            body["reply_to"] = reply_to
        return self._call("POST", "/broadcasts", None, body)

    def update_broadcast(self, broadcast_id: str, **fields: Any) -> dict:
        self._require_writes()
        if {"send", "scheduled_at"} & set(fields):
            raise ResendError(403, "Broadcasts are only sent through send_broadcast, with an approval")
        body = _pick(fields, ("segment_id", "from_", "from", "subject", "reply_to", "html", "text", "name",
                              "topic_id"), "a broadcast")
        return self._call("PATCH", "/broadcasts/" + _seg(broadcast_id), None, body)

    def create_automation(self, name: str, steps: list[dict], connections: list[dict]) -> dict:
        """Always created `disabled`, so nothing runs until enable_automation gets an approval."""
        self._require_writes()
        if not isinstance(steps, list) or not isinstance(connections, list):
            raise ValueError("steps and connections must be lists")
        body = {"name": name, "status": "disabled", "steps": steps, "connections": connections}
        return self._call("POST", "/automations", None, body)

    def update_automation(self, automation_id: str, *, approval: Approval | None = None,
                          **fields: Any) -> dict:
        """Rename, change the graph (steps + connections together, as Resend requires) or status.
        Setting status "enabled" needs a valid approval, like enable_automation."""
        self._require_writes()
        body = _pick(fields, ("name", "status", "steps", "connections"), "an automation")
        if ("steps" in body) != ("connections" in body):
            raise ValueError("Resend needs steps and connections updated together")
        status = body.get("status")
        if status is not None and status not in ("enabled", "disabled"):
            raise ValueError("status is 'enabled' or 'disabled'")
        if status == "enabled":
            self._require_approval(approval)
        return self._call("PATCH", "/automations/" + _seg(automation_id), None, body)

    def create_event(self, name: str, schema: dict[str, str] | None = None) -> dict:
        self._require_writes()
        if not isinstance(name, str) or not name.strip():
            raise ValueError("An event needs a name")
        if name.strip().startswith("resend:"):
            raise ValueError("Event names starting with 'resend:' are reserved by Resend")
        body: dict[str, Any] = {"name": name.strip()}
        if schema:
            bad = [k for k, v in schema.items() if v not in EVENT_SCHEMA_TYPES]
            if bad:
                raise ValueError(f"Event schema types must be one of {sorted(EVENT_SCHEMA_TYPES)}: {bad}")
            body["schema"] = dict(schema)
        return self._call("POST", "/events", None, body)

    # ---- sending
    def send_test(self, from_: str, to: str | list[str], subject: str, html: str,
                  text: str | None = None) -> dict:
        """POST /emails, but only when every recipient is one of Resend's test inboxes."""
        self._require_writes()
        recipients = [to] if isinstance(to, str) else list(to or [])
        if not recipients or len(recipients) > 50 or not all(is_test_address(r) for r in recipients):
            raise ResendError(403, "Test sends only go to Resend's test inbox")
        body: dict[str, Any] = {"from": from_, "to": [r.strip() for r in recipients], "subject": subject,
                                "html": html}
        if text is not None:
            body["text"] = text
        return self._call("POST", "/emails", None, body)

    def send_broadcast(self, broadcast_id: str, approval: Approval, scheduled_at: str | None = None) -> dict:
        """The one real-send path for campaigns. Refused without writes on and a valid approval."""
        self._require_writes()
        self._require_approval(approval)
        body = {"scheduled_at": scheduled_at} if scheduled_at else {}
        return self._call("POST", f"/broadcasts/{_seg(broadcast_id)}/send", None, body)

    def enable_automation(self, automation_id: str, approval: Approval) -> dict:
        """Turning an automation on lets it email real contacts, so it needs the same approval."""
        self._require_writes()
        self._require_approval(approval)
        return self._call("PATCH", "/automations/" + _seg(automation_id), None, {"status": "enabled"})
