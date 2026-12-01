"""Local working copies of email drafts, plus an audit log of what the workspace did.

Why local copies: the UI edits a template, campaign or automation here first, checks it, and only
then syncs it to Resend as a draft. So a half-finished edit never lands in Resend, and the
workspace still works when Resend is unreachable.

Layout (created on demand, under data\\workspace\\, which should stay out of git and the source zip):
    templates\\<id>.json   campaigns\\<id>.json   automations\\<id>.json   audit.jsonl

Writes are atomic (temp file + replace), so a crash mid-save can't leave a broken JSON file.
The audit log never stores email addresses: fields named like an address ("email", "to", "cc"...)
are dropped, and anything address-shaped left in other values is masked.
"""
from __future__ import annotations

import json
import os
import re
import secrets
import tempfile
import threading
from collections import deque
from datetime import datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

from . import config

WORKSPACE_DIR: Path = config.DATA_DIR / "workspace"     # tests point this at tmp_path
KINDS = ("templates", "campaigns", "automations")
PREFIXES = {"templates": "tpl", "campaigns": "cmp", "automations": "auto"}
AUDIT_FILE = "audit.jsonl"

_ID_SHAPE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")         # no dots, slashes or drive letters
_ADDRESS_FIELD = re.compile(r"(mail|recipient|address)|^(to|cc|bcc)$|^to_|_to$", re.IGNORECASE)
_ADDRESS_VALUE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
_RESERVED = {"at", "event", "redacted"}
_log_lock = threading.Lock()
backend = None


def _now() -> datetime:
    return datetime.now(ZoneInfo(config.TIMEZONE))


def _folder(kind: str) -> Path:
    if kind not in KINDS:
        raise ValueError(f"Unknown kind {kind!r}: use one of {', '.join(KINDS)}")
    folder = WORKSPACE_DIR / kind
    folder.mkdir(parents=True, exist_ok=True)
    return folder


def _check_id(item_id: object) -> str:
    if not isinstance(item_id, str) or not _ID_SHAPE.match(item_id):
        raise ValueError("Ids may only use letters, digits, '_' and '-'")
    return item_id


def new_id(prefix: str) -> str:
    """e.g. new_id("tpl") -> "tpl_8f3a91c2" (8 random hex digits)."""
    if not isinstance(prefix, str) or not re.fullmatch(r"[A-Za-z0-9]{1,16}", prefix):
        raise ValueError("An id prefix is 1-16 letters or digits")
    return f"{prefix}_{secrets.token_hex(4)}"


def _write_json(path: Path, data: Any) -> None:
    """Atomic write: the old file stays intact until the new one is complete on disk."""
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=path.stem + ".", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(data, handle, ensure_ascii=False, indent=2)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _read_json(path: Path) -> dict | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _stamp(item: dict) -> datetime:
    try:
        return datetime.fromisoformat(item.get("updated_at") or "")
    except (TypeError, ValueError):
        return datetime.min.replace(tzinfo=ZoneInfo("UTC"))


def list_items(kind: str) -> list[dict]:
    """Every item of a kind, most recently updated first (unreadable files are skipped)."""
    if kind not in KINDS: raise ValueError('Unknown draft kind.')
    if backend is not None: return backend.list_items(kind)
    items = [data for path in _folder(kind).glob("*.json") if (data := _read_json(path)) is not None]
    return sorted(items, key=_stamp, reverse=True)


def get(kind: str, item_id: str) -> dict | None:
    if kind not in KINDS: raise ValueError('Unknown draft kind.')
    if backend is not None: return backend.get(kind,item_id)
    return _read_json(_folder(kind) / f"{_check_id(item_id)}.json")


def save(kind: str, item: dict) -> dict:
    """Store a copy of `item`: gives it an id if it has none, keeps created_at, refreshes updated_at."""
    if kind not in KINDS: raise ValueError('Unknown draft kind.')
    if backend is not None: return backend.save(kind,item)
    if not isinstance(item, dict):
        raise ValueError("An item is a dict")
    folder = _folder(kind)
    data = dict(item)
    data["id"] = _check_id(data.get("id") or new_id(PREFIXES[kind]))
    path = folder / f"{data['id']}.json"
    now = _now().isoformat(timespec="microseconds")    # fine-grained so "newest first" is stable
    existing = _read_json(path) if path.exists() else None
    data["created_at"] = (existing or {}).get("created_at") or data.get("created_at") or now
    data["updated_at"] = now
    _write_json(path, data)
    return data


def delete(kind: str, item_id: str) -> bool:
    """Remove one local working copy. True if something was deleted."""
    if kind not in KINDS: raise ValueError('Unknown draft kind.')
    if backend is not None: return backend.delete(kind,item_id)
    path = _folder(kind) / f"{_check_id(item_id)}.json"
    try:
        path.unlink()
        return True
    except FileNotFoundError:
        return False


def _address_field(name: object, value: Any) -> bool:
    """A field named like an address ("email", "to", "reply_to", "recipients"...). Plain numbers are
    kept (a count such as recipient_count=120 can't hold an address)."""
    is_number = isinstance(value, (int, float)) and not isinstance(value, bool)
    return bool(_ADDRESS_FIELD.search(str(name))) and not is_number


def _mask(value: Any) -> Any:
    """Mask address-shaped text anywhere in a value (nested dicts and lists included)."""
    if isinstance(value, str):
        return _ADDRESS_VALUE.sub("[address removed]", value)
    if isinstance(value, dict):
        return {str(k): _mask(v) for k, v in value.items() if not _address_field(k, v)}
    if isinstance(value, (list, tuple, set)):
        return [_mask(v) for v in value]
    if value is None or isinstance(value, (bool, int, float)):
        return value
    return _mask(str(value))


def log(event: str, **fields: Any) -> dict:
    """Append one line to audit.jsonl: {"at": <Mountain time>, "event": ..., **fields}.

    Fields named like an address are dropped (their names are listed under "redacted"; plain numbers
    such as recipient_count are kept) and any address left inside other values is masked, so the
    log never holds a recipient.
    """
    if not isinstance(event, str) or not event.strip():
        raise ValueError("An audit entry needs an event name")
    entry: dict[str, Any] = {"at": _now().isoformat(timespec="seconds"), "event": event.strip()}
    dropped = sorted(k for k, v in fields.items() if _address_field(k, v))
    for name, value in fields.items():
        if name in dropped or name in _RESERVED:
            continue
        entry[name] = _mask(value)
    if dropped:
        entry["redacted"] = dropped
    if backend is not None:
        backend.append_log(entry)
        return entry
    WORKSPACE_DIR.mkdir(parents=True, exist_ok=True)
    line = json.dumps(entry, ensure_ascii=False)
    with _log_lock, open(WORKSPACE_DIR / AUDIT_FILE, "a", encoding="utf-8") as handle:
        handle.write(line + "\n")
    return entry


def read_log(limit: int = 200) -> list[dict]:
    """The newest `limit` audit entries, newest first."""
    if backend is not None: return backend.read_log(limit)
    path = WORKSPACE_DIR / AUDIT_FILE
    if not path.exists() or limit <= 0:
        return []
    with open(path, encoding="utf-8") as handle:
        tail = deque(handle, maxlen=int(limit))
    entries = []
    for line in reversed(tail):
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        if isinstance(entry, dict):
            entries.append(entry)
    return entries
