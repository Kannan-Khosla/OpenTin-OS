"""Who OpenTin's marketing emails come from, and the CASL lines every one of them carries.

CASL (Canada's anti-spam law) requires each commercial email to identify the sender, give a
postal address and a contact method, and offer a working unsubscribe. The defaults below cover
everything except the postal address, which nobody has confirmed yet: it stays empty until it's
set in data/workspace/sender.json, and the compliance guard refuses a real send without it.
"""
import json
from dataclasses import dataclass, fields, replace
from pathlib import Path

from .. import config,email_store

SENDER_FILE = config.DATA_DIR / "workspace" / "sender.json"
UNSUBSCRIBE_TOKEN = "{{{RESEND_UNSUBSCRIBE_URL}}}"   # Resend substitutes this in broadcasts


@dataclass(frozen=True)
class SenderSettings:
    from_name: str = "OpenTin"
    from_email: str = "hello@updates.opentin.ca"
    reply_to: str = "support@opentin.ca"
    legal_name: str = "OpenTin Ltd."
    mailing_address: str = ""          # CASL needs a full postal address; empty = not configured
    city_line: str = "Edmonton, Alberta, Canada"
    site_url: str = "https://opentin.ca"
    quiet_hours: tuple[int, int] = (21, 8)    # no sends 21:00-08:00 Mountain
    max_emails_per_7_days: int = 3


SENDER = SenderSettings()


def _coerce(value, default):
    """The override if it has the right shape, else None (a bad value never replaces a good default)."""
    if isinstance(default, str):
        return value.strip() if isinstance(value, str) else None
    if isinstance(default, tuple):
        ok = (isinstance(value, (list, tuple)) and len(value) == 2
              and all(isinstance(h, int) and not isinstance(h, bool) and 0 <= h <= 23 for h in value))
        return tuple(value) if ok else None
    if isinstance(default, int):
        return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else None
    return None


def load_sender(path: Path | None = None) -> SenderSettings:
    """SENDER with overrides from data/workspace/sender.json (keys = field names).

    Unknown keys and values of the wrong type are ignored, and a missing or unreadable file
    means the defaults, so a typo can't break the email pages.
    """
    if path is None and email_store.backend is not None:
        raw=email_store.backend.get('settings','sender') or {}
    else:
        path = path or SENDER_FILE
        try:
            raw = json.loads(path.read_text(encoding="utf-8-sig"))
        except (OSError, ValueError):
            return SENDER
    if not isinstance(raw, dict):
        return SENDER
    overrides = {}
    for f in fields(SenderSettings):
        if f.name in raw and (value := _coerce(raw[f.name], getattr(SENDER, f.name))) is not None:
            overrides[f.name] = value
    return replace(SENDER, **overrides)


def save_sender(raw,path=None):
    if not isinstance(raw,dict):raise ValueError('Sender settings require an object.')
    if path is None and email_store.backend is not None:
        email_store.backend.save('settings',{**raw,'id':'sender'})
    else:
        path=path or SENDER_FILE
        path.parent.mkdir(parents=True,exist_ok=True)
        email_store._write_json(path,raw)
