"""Live, read-only Resend data for the Email page.

Reads the API key from RESEND_API_KEY (the process environment, or the Windows user settings
where `setx`/SetEnvironmentVariable put it). The key is never printed or stored here.

Counts only: email addresses from the email and contact lists are read in memory to be
counted and are never kept, logged or shown. Results are cached for 10 minutes, like Google.

Resend's email list gives each email's *latest* event (delivered, bounced, clicked...), so the
counts below are "emails whose latest event is X". That's exact for bounces and complaints and a
close lower bound for clicks; it's documented on the page.
"""
import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

from . import config, live_google

API = "https://api.resend.com"
MAX_PAGES = 50                 # 5,000 emails or contacts per refresh is plenty for OpenTin
DELIVERED_EVENTS = {"delivered", "opened", "clicked", "complained"}   # reached the inbox
NOT_SENT_EVENTS = {"scheduled", "canceled", "failed"}

_cache: dict[str, tuple[float, object, str | None]] = {}


def api_key() -> str | None:
    if not config.LIVE_RESEND:
        return None
    key = os.environ.get("RESEND_API_KEY")
    if key:
        return key
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, "Environment") as h:
            return winreg.QueryValueEx(h, "RESEND_API_KEY")[0] or None
    except OSError:
        return None


def key_ready() -> bool:
    return api_key() is not None


MIN_GAP = 0.6           # Resend allows about 2 requests per second per team
_last_call = 0.0


def _get(path: str, params: dict | None = None, retries: int = 3) -> dict:
    """One GET, spaced at least MIN_GAP apart, retrying politely if Resend says 429 (too many requests)."""
    global _last_call
    url = API + path + ("?" + urllib.parse.urlencode(params) if params else "")
    request = urllib.request.Request(url, headers={"Authorization": "Bearer " + api_key(),
                                                   "User-Agent": "opentin-dashboard/1.1 (read-only)"})
    for attempt in range(retries + 1):
        wait = MIN_GAP - (time.monotonic() - _last_call)
        if wait > 0:
            time.sleep(wait)
        _last_call = time.monotonic()
        try:
            with urllib.request.urlopen(request, timeout=20) as response:
                return json.loads(response.read().decode())
        except urllib.error.HTTPError as exc:
            if exc.code != 429 or attempt == retries:
                raise
            time.sleep(float(exc.headers.get("retry-after") or 1.5))


def _pages(path: str, stop=None):
    """Yield items from a paginated Resend list; stop(item) -> True ends early (lists are newest first)."""
    after = None
    for _ in range(MAX_PAGES):
        page = _get(path, {"limit": 100, **({"after": after} if after else {})})
        items = page.get("data", [])
        for item in items:
            if stop and stop(item):
                return
            yield item
        if not page.get("has_more") or not items:
            return
        after = items[-1]["id"]


def _local_day(stamp: str) -> date:
    """Resend timestamps look like '2026-10-03 22:13:42.674981+00'."""
    text = stamp.replace(" ", "T", 1)
    if text.endswith("+00"):
        text += ":00"
    return datetime.fromisoformat(text).astimezone(ZoneInfo(config.TIMEZONE)).date()


@dataclass
class ResendStats:
    domain: str
    domain_status: str
    click_tracking: bool
    start: date
    end: date
    previous_start: date
    previous_end: date
    now: dict[str, int] = field(default_factory=dict)        # sent, delivered, clicked, bounced, complained
    before: dict[str, int] = field(default_factory=dict)
    subscribed: int = 0
    unsubscribed: int = 0


def count_emails(emails, start: date, end: date) -> dict[str, int]:
    counts = {"sent": 0, "delivered": 0, "clicked": 0, "bounced": 0, "complained": 0}
    for e in emails:
        event = (e.get("last_event") or "").lower()
        if e.get("test") or event in NOT_SENT_EVENTS or not (start <= _local_day(e["created_at"]) <= end):
            continue
        counts["sent"] += 1
        if event in DELIVERED_EVENTS:
            counts["delivered"] += 1
        if event == "clicked":
            counts["clicked"] += 1
        if event == "bounced":
            counts["bounced"] += 1
        if event == "complained":
            counts["complained"] += 1
    return counts


def build_stats(domains: list[dict], emails: list[dict], contacts: list[dict], start: date, end: date) -> ResendStats:
    domain = next((d for d in domains if d.get("name") == config.RESEND_DOMAIN), domains[0] if domains else {})
    prev_start, prev_end = live_google.previous_window(start, end)
    stats = ResendStats(domain=domain.get("name", "(no domain)"), domain_status=domain.get("status", "missing"),
                        click_tracking=bool(domain.get("click_tracking")), start=start, end=end,
                        previous_start=prev_start, previous_end=prev_end)
    stats.now = count_emails(emails, start, end)
    stats.before = count_emails(emails, prev_start, prev_end)
    stats.unsubscribed = sum(1 for c in contacts if c.get("unsubscribed"))
    stats.subscribed = len(contacts) - stats.unsubscribed
    return stats


def fetch_resend(days: int = config.LIVE_WINDOW_DAYS) -> tuple[ResendStats | None, str | None]:
    if not key_ready():
        return None, None
    start, end = live_google.window(days)
    prev_start, _ = live_google.previous_window(start, end)
    name = f"resend:{start}:{end}"
    now = time.monotonic()
    hit = _cache.get(name)
    if hit and now - hit[0] < (120 if hit[2] else 600):
        return hit[1], hit[2]
    try:
        domains = []
        for d in _get("/domains").get("data", []):
            detail = _get("/domains/" + d["id"])
            domains.append({k: detail.get(k) for k in ("name", "status", "click_tracking")})
        # A test send to Resend's own test inboxes isn't a real email: it's flagged and never counted.
        emails = [{"id": e["id"], "created_at": e["created_at"], "last_event": e.get("last_event"),
                   "test": bool(e.get("to")) and all(str(t).lower().strip().endswith("@resend.dev") for t in e["to"])}
                  for e in _pages("/emails", stop=lambda e: _local_day(e["created_at"]) < prev_start)]
        contacts = [{"unsubscribed": bool(c.get("unsubscribed"))} for c in _pages("/contacts")]
        value, error = build_stats(domains, emails, contacts, start, end), None
    except Exception as exc:  # shown as a reason on Connections, never a crash
        text = " ".join(str(exc).split())
        if "401" in text or "403" in text:
            text = "Resend refused the key (401/403): check it still exists and has Full access."
        value, error = None, f"{type(exc).__name__}: {text[:160]}" if "Resend refused" not in text else text
    _cache[name] = (now, value, error)
    return value, error
