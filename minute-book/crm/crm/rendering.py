"""Email rendering: merge fields, the identification/unsubscribe footer, and a plain-text fallback.

Merge fields look like {{first_name}}, {{fields.city}}, {{event.data.number}} or {{first_name|there}}
(the part after | is the fallback when the value is empty). Values are HTML-escaped in HTML bodies.
"""
import html as htmllib
import json
import re

from .conditions import resolve
from .errors import ConfigError

MERGE_TAG = re.compile(r"\{\{\s*([A-Za-z0-9_.]+)\s*(?:\|\s*(.*?)\s*)?\}\}")
MERGE_ROOTS = {"first_name", "last_name", "email", "phone", "fields", "tags", "business", "event", "unsubscribe_url"}
REQUIRED_IDENTITY = ("business_name", "mailing_address")
CONTACT_METHODS = ("contact_email", "phone", "website")


def build_context(contact, settings, event, unsub_url):
    business = {k: v for k, v in settings.items() if isinstance(v, str)}
    business["name"] = settings.get("business_name")
    return {
        "first_name": contact.get("first_name"),
        "last_name": contact.get("last_name"),
        "email": contact.get("email"),
        "phone": contact.get("phone"),
        "fields": contact.get("fields") or {},
        "tags": contact.get("tags") or [],
        "business": business,
        "event": event or {},
        "unsubscribe_url": unsub_url,
    }


def render(template, ctx, html=False):
    def substitute(match):
        value = resolve(ctx, match.group(1))
        if value is None or value == "":
            value = match.group(2) or ""
        value = json.dumps(value) if isinstance(value, (dict, list)) else str(value)
        return htmllib.escape(value) if html else value
    return MERGE_TAG.sub(substitute, template or "")


def merge_paths(template):
    """Every merge-field path a template uses (for the snapshot validator)."""
    return [m.group(1) for m in MERGE_TAG.finditer(template or "")]


def check_identification(settings):
    """Commercial email must identify the sender (name + mailing address + one way to reach them)."""
    missing = [k for k in REQUIRED_IDENTITY if not settings.get(k)]
    if not any(settings.get(k) for k in CONTACT_METHODS):
        missing.append("one of " + "/".join(CONTACT_METHODS))
    if not settings.get("base_url"):
        missing.append("base_url (needed for unsubscribe links)")
    if missing:
        raise ConfigError("sender identification incomplete, missing: " + ", ".join(missing))


def footer_html(settings, unsub_url):
    esc = htmllib.escape
    reach = " &middot; ".join(esc(settings[k]) for k in CONTACT_METHODS if settings.get(k))
    reason = esc(settings.get("footer_reason") or "")
    return (
        '<hr style="border:none;border-top:1px solid #ddd;margin:24px 0 12px">'
        '<p style="font-size:12px;color:#666;line-height:1.5">'
        f'{esc(settings["business_name"])} &middot; {esc(settings["mailing_address"])}<br>{reach}<br>'
        f'{reason} <a href="{esc(unsub_url)}">Unsubscribe</a></p>'
    )


def footer_text(settings, unsub_url):
    reach = " | ".join(settings[k] for k in CONTACT_METHODS if settings.get(k))
    return (f"\n\n--\n{settings['business_name']} | {settings['mailing_address']}\n{reach}\n"
            f"{settings.get('footer_reason') or ''}\nUnsubscribe: {unsub_url}\n")


SMS_OPT_OUT = "Reply STOP to opt out."


def sms_text(settings, body):
    """A customer-facing text: sender name first, opt-out line last (CASL identification + unsubscribe).
    Internal texts to staff don't get this."""
    name = settings.get("business_name")
    if not name:
        raise ConfigError("settings.business_name is needed to identify the sender in texts")
    return f"{name}: {body.strip()} {SMS_OPT_OUT}"


def html_to_text(markup):
    text = re.sub(r"(?i)<br\s*/?>", "\n", markup)
    text = re.sub(r"(?i)</p\s*>", "\n\n", text)
    text = re.sub(r'(?i)<a\s[^>]*href="([^"]*)"[^>]*>(.*?)</a>', r"\2 (\1)", text)
    text = htmllib.unescape(re.sub(r"<[^>]+>", "", text))
    return re.sub(r"\n{3,}", "\n\n", text).strip()
