"""Questions shoppers asked the opentin.ca chatbot, so staff can read them in Analytics > AI chat.

The chatbot server sends one entry per question to the OpenTin OS gateway (POST /hooks/chatbot/question,
with its own bearer token). The gateway forwards it here (POST /analytics/internal/chat-questions) with a
key derived from the private Analytics secret, so this route never trusts the public internet directly.

What is kept: the question (emails, phone numbers and postal codes masked again here, even though the bot
already masks them), what the bot did (outcome, tools, product ids shown, page offered, handoff to a person)
and a random per-tab session id. No IP address, name, email, browser details or the bot's reply text.
Anything that fails validation is refused, never stored half-cleaned.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import re
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path

from . import config

MAX_BODY = 8 * 1024
OUTCOMES = ("answered", "fallback", "unavailable", "health_redirect", "underage", "off_topic", "flavour")
OUTCOME_WORDS = {"answered": "Answered", "fallback": "Safe fallback", "unavailable": "Bot unavailable",
                 "health_redirect": "Health question redirected", "underage": "Under-age reply",
                 "off_topic": "Off topic", "flavour": "Flavour question (fixed reply)"}

_EMAIL_RE = re.compile(r"[\w.+-]+@[\w-]+\.[\w.-]+")
_PHONE_RE = re.compile(r"(?<!\d)(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}(?!\d)")
_POSTAL_RE = re.compile(r"\b[ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTV-Z][ -]?\d[ABCEGHJ-NPRSTV-Z]\d\b", re.I)
_CONTROL_RE = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")
_STAMP_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")
_SESSION_RE = re.compile(r"^[a-z0-9]{8,32}$")
_TOKEN_RE = re.compile(r"^[a-z0-9_:.-]{1,60}$")
_PAGE_RE = re.compile(r"^https://(?:www\.)?opentin\.ca/[A-Za-z0-9/_.%-]{0,200}$")

backend = None          # set to a DatabaseStore in OpenTin OS; otherwise a JSONL file under DATA_DIR
_lock = threading.Lock()


def ingest_key(secret: str) -> str:
    """The private key the Node gateway uses when forwarding chatbot questions (same derivation in Node)."""
    return hmac.new(secret.encode(), b"opentin-analytics-chat-ingest-v1", hashlib.sha256).hexdigest()


def redact(text: str) -> str:
    text = _EMAIL_RE.sub("[email]", text)
    text = _PHONE_RE.sub("[phone]", text)
    return _POSTAL_RE.sub("[postal code]", text)


def clean_entry(data) -> dict:
    """The chatbot's chat_question entry, checked field by field. Raises ValueError if it isn't one."""
    if not isinstance(data, dict):
        raise ValueError("Send one JSON object.")
    at, question = data.get("at"), data.get("question")
    if not isinstance(at, str) or not _STAMP_RE.match(at):
        raise ValueError("'at' must be a UTC time like 2026-12-01T18:04:05Z.")
    stamp = datetime.strptime(at, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
    if stamp > datetime.now(timezone.utc) + timedelta(minutes=5):
        raise ValueError("'at' is in the future.")
    if not isinstance(question, str) or not question.strip():
        raise ValueError("'question' is required.")
    question = _CONTROL_RE.sub(" ", redact(question)).strip()[:300]
    outcome = data.get("outcome", "answered")
    if outcome not in OUTCOMES:
        raise ValueError("Unknown outcome.")
    entry = {"at": at, "question": question, "outcome": outcome}
    tools = data.get("tools", [])
    if not isinstance(tools, list) or len(tools) > 20 or not all(isinstance(t, str) and _TOKEN_RE.match(t) for t in tools):
        raise ValueError("'tools' must be a short list of tool names.")
    if tools:
        entry["tools"] = tools
    products = data.get("products_shown", [])
    if (not isinstance(products, list) or len(products) > 20
            or not all(isinstance(p, int) and not isinstance(p, bool) and 0 < p < 10 ** 9 for p in products)):
        raise ValueError("'products_shown' must be product ids.")
    if products:
        entry["products_shown"] = products
    page = data.get("offered_page")
    if page is not None:
        if not isinstance(page, str) or not _PAGE_RE.match(page):
            raise ValueError("'offered_page' must be an opentin.ca page.")
        entry["offered_page"] = page
    session = data.get("session")
    if session is not None:
        if not isinstance(session, str) or not _SESSION_RE.match(session):
            raise ValueError("Bad session id.")
        entry["session"] = session
    for flag in ("handoff", "account_data"):
        if data.get(flag) is True:
            entry[flag] = True
    latency = data.get("latency_ms")
    if isinstance(latency, int) and not isinstance(latency, bool) and 0 <= latency < 600_000:
        entry["latency_ms"] = latency
    return entry


def _file() -> Path:
    return config.DATA_DIR / "chat_questions.jsonl"


def record(entry: dict) -> None:
    if backend is not None:
        backend.append_chat(entry)
        return
    path = _file()
    path.parent.mkdir(parents=True, exist_ok=True)
    with _lock, path.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(entry, ensure_ascii=False) + "\n")


def recent(days: int = 28, limit: int = 500) -> list[dict]:
    """Questions from the last `days` days, newest first."""
    since = (datetime.now(timezone.utc) - timedelta(days=days)).strftime("%Y-%m-%dT%H:%M:%SZ")
    if backend is not None:
        rows = backend.read_chats(since, limit)
    else:
        rows = []
        try:
            with _file().open(encoding="utf-8") as handle:
                for line in handle:
                    try:
                        row = json.loads(line)
                    except ValueError:
                        continue
                    if isinstance(row, dict) and str(row.get("at", "")) >= since:
                        rows.append(row)
        except FileNotFoundError:
            pass
        rows.sort(key=lambda r: r["at"], reverse=True)
        rows = rows[:limit]
    return rows


def summary(rows: list[dict]) -> dict:
    total = len(rows)
    answered = sum(r.get("outcome") == "answered" for r in rows)
    return {"questions": total, "answered": answered,
            "answered_rate": (answered / total) if total else None,
            "handoffs": sum(bool(r.get("handoff")) for r in rows),
            "chats": len({r["session"] for r in rows if r.get("session")}),
            "with_products": sum(bool(r.get("products_shown")) for r in rows)}
