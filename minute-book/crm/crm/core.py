"""The CRM engine: contacts, consent, events, email and SMS sending, deals and segments.

One CRM instance = one client install (its own SQLite file). Everything that changes a
contact goes through here, so the contact's timeline stays complete.
"""
import json
import re
import threading
import time
from collections import Counter

from . import automations, conditions, rendering, signing
from .db import connect
from .errors import ConfigError, ProviderError
from .providers import Message, SmsMessage, SmsOutboxProvider

DAY = 86400
PLACEHOLDER = "[REPLACE"
SMS_NUMBER = re.compile(r"\+[1-9]\d{7,14}")  # E.164, what Twilio expects


def normalize_email(email):
    email = (email or "").strip().lower()
    if not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", email):
        raise ValueError(f"not an email address: {email!r}")
    return email


def normalize_phone(phone):
    """North American numbers become +1XXXXXXXXXX; other numbers typed with a leading + lose their
    spaces and dashes (+44 20 7946 0958 -> +442079460958); anything else is kept as typed."""
    if not phone:
        return None
    digits = re.sub(r"\D", "", phone)
    if len(digits) == 10:
        return "+1" + digits
    if len(digits) == 11 and digits.startswith("1"):
        return "+" + digits
    if phone.strip().startswith("+") and 8 <= len(digits) <= 15:
        return "+" + digits
    return phone.strip()


class CRM:
    def __init__(self, db_path, provider, secret, clock=time.time, sms_provider=None, initialize=True, execution_enabled=True):
        if not secret:
            raise ConfigError("a CRM secret is required (it signs unsubscribe links)")
        self.db = connect(db_path,initialize=initialize)
        self.execution_enabled=execution_enabled
        self.provider = provider
        self.sms_provider = sms_provider if sms_provider is not None else SmsOutboxProvider()  # dry run by default
        self.secret = secret
        self.clock = clock
        self.lock = threading.RLock()  # the web server and the background runner share one connection

    def now(self):
        return int(self.clock())

    # ---------------------------------------------------------------- settings
    @property
    def settings(self):
        return {r["key"]: json.loads(r["value"]) for r in self.db.execute("SELECT key, value FROM settings")}

    def set_setting(self, key, value):
        self.db.execute("INSERT INTO settings(key, value) VALUES (?, ?) "
                        "ON CONFLICT(key) DO UPDATE SET value = excluded.value", (key, json.dumps(value)))

    # ---------------------------------------------------------------- contacts
    def find_contact(self, email):
        row = self.db.execute("SELECT id FROM contacts WHERE email = ?", (normalize_email(email),)).fetchone()
        return row["id"] if row else None

    def upsert_contact(self, email, first_name=None, last_name=None, phone=None,
                       fields=None, fields_if_missing=None):
        """Create or update a contact by email (the dedupe key). Blank values never overwrite real ones.
        fields_if_missing only fills empty keys, e.g. first-touch UTM source."""
        email = normalize_email(email)
        now = self.now()
        row = self.db.execute("SELECT id, fields FROM contacts WHERE email = ?", (email,)).fetchone()
        merged = json.loads(row["fields"]) if row else {}
        for key, value in (fields_if_missing or {}).items():
            if value not in (None, "") and merged.get(key) in (None, ""):
                merged[key] = value
        for key, value in (fields or {}).items():
            if value not in (None, ""):
                merged[key] = value
        phone = normalize_phone(phone)
        if row is None:
            cur = self.db.execute(
                "INSERT INTO contacts(email, first_name, last_name, phone, fields, created_at, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?)",
                (email, first_name or None, last_name or None, phone, json.dumps(merged), now, now))
            self._log(cur.lastrowid, "contact.created", {"email": email})
            return cur.lastrowid
        self.db.execute(
            "UPDATE contacts SET first_name = COALESCE(NULLIF(?, ''), first_name), "
            "last_name = COALESCE(NULLIF(?, ''), last_name), phone = COALESCE(?, phone), "
            "fields = ?, updated_at = ? WHERE id = ?",
            (first_name, last_name, phone, json.dumps(merged), now, row["id"]))
        return row["id"]

    def get_contact(self, cid):
        row = self.db.execute("SELECT * FROM contacts WHERE id = ?", (cid,)).fetchone()
        if row is None:
            raise KeyError(f"no contact with id {cid}")
        contact = dict(row)
        contact["fields"] = json.loads(contact["fields"])
        contact["tags"] = [r["tag"] for r in self.db.execute(
            "SELECT tag FROM tags WHERE contact_id = ? ORDER BY tag", (cid,))]
        contact["marketable"] = self.can_email(contact, "marketing")[0]
        return contact

    def contact_ids(self):
        return [r["id"] for r in self.db.execute("SELECT id FROM contacts ORDER BY id")]

    def set_fields(self, cid, values):
        """Set custom fields exactly (None clears a field)."""
        row = self.db.execute("SELECT fields FROM contacts WHERE id = ?", (cid,)).fetchone()
        fields = json.loads(row["fields"])
        fields.update(values)
        self.db.execute("UPDATE contacts SET fields = ?, updated_at = ? WHERE id = ?",
                        (json.dumps(fields), self.now(), cid))

    def add_tag(self, cid, tag):
        cur = self.db.execute("INSERT OR IGNORE INTO tags(contact_id, tag, added_at) VALUES (?, ?, ?)",
                              (cid, tag, self.now()))
        if cur.rowcount:
            self.record_event(cid, "tag.added", {"tag": tag}, source="crm")

    def remove_tag(self, cid, tag):
        cur = self.db.execute("DELETE FROM tags WHERE contact_id = ? AND tag = ?", (cid, tag))
        if cur.rowcount:
            self._log(cid, "tag.removed", {"tag": tag})

    # ---------------------------------------------------------------- consent
    def grant_consent(self, cid, kind, source, expires_at=None):
        """express: an explicit opt-in (it also reverses an earlier unsubscribe).
        implied: from a purchase or an inquiry, with an expiry date. It never overrides
        an unsubscribe and never downgrades express consent; a later purchase extends it."""
        c = self.get_contact(cid)
        now = self.now()
        if kind == "express":
            self.db.execute("UPDATE contacts SET consent = 'express', consent_source = ?, consent_at = ?, "
                            "unsubscribed_at = NULL, updated_at = ? WHERE id = ?", (source, now, now, cid))
        elif kind == "implied":
            if expires_at is None:
                raise ValueError("implied consent needs an expiry")
            if c["unsubscribed_at"]:
                return
            new_expiry = max(c["implied_expires_at"] or 0, expires_at)
            if c["consent"] == "express":
                self.db.execute("UPDATE contacts SET implied_expires_at = ? WHERE id = ?", (new_expiry, cid))
                return
            self.db.execute("UPDATE contacts SET consent = 'implied', consent_source = ?, consent_at = ?, "
                            "implied_expires_at = ?, updated_at = ? WHERE id = ?",
                            (source, now, new_expiry, now, cid))
        else:
            raise ValueError(f"unknown consent kind {kind!r}")
        self._log(cid, "consent.granted", {"kind": kind, "source": source, "expires_at": expires_at})

    def unsubscribe(self, cid, source):
        now = self.now()
        self.db.execute("UPDATE contacts SET unsubscribed_at = COALESCE(unsubscribed_at, ?), updated_at = ? "
                        "WHERE id = ?", (now, now, cid))
        self.record_event(cid, "contact.unsubscribed", {"source": source}, source="crm")

    def suppress(self, cid, reason):
        """Stop ALL email to this address (hard bounce or spam complaint)."""
        now = self.now()
        self.db.execute("UPDATE contacts SET suppressed_at = COALESCE(suppressed_at, ?), suppressed_reason = ?, "
                        "updated_at = ? WHERE id = ?", (now, reason, now, cid))
        self._log(cid, "contact.suppressed", {"reason": reason})

    def can_email(self, contact, kind):
        """(allowed, reason). Checked at send time, so an unsubscribe or bounce always wins."""
        if contact["suppressed_at"]:
            return False, f"suppressed ({contact['suppressed_reason']})"
        if kind == "transactional":
            return True, "transactional"
        if contact["unsubscribed_at"]:
            return False, "unsubscribed"
        if contact["consent"] == "express":
            return True, "express consent"
        if contact["consent"] == "implied":
            if (contact["implied_expires_at"] or 0) > self.now():
                return True, "implied consent"
            return False, "implied consent expired"
        return False, "no consent"

    def can_sms(self, contact, kind):
        """(allowed, reason) for a text to the contact's own phone. Suppression and a STOP reply always
        win (even for transactional texts: carriers block texts after STOP). Marketing texts need the
        same consent as marketing email, and an email unsubscribe also stops marketing texts."""
        phone = contact.get("phone")
        if not phone:
            return False, "no phone number"
        if not SMS_NUMBER.fullmatch(phone):
            return False, "phone number isn't in +1XXXXXXXXXX (E.164) form"
        if contact["suppressed_at"]:
            return False, f"suppressed ({contact['suppressed_reason']})"
        if contact.get("sms_unsubscribed_at"):
            return False, "replied STOP to texts"
        if kind == "transactional":
            return True, "transactional"
        if kind != "marketing":
            return False, f"{kind} texts go to staff only"
        return self.can_email(contact, "marketing")

    def sms_unsubscribe(self, cid, source):
        now = self.now()
        self.db.execute("UPDATE contacts SET sms_unsubscribed_at = COALESCE(sms_unsubscribed_at, ?), updated_at = ? "
                        "WHERE id = ?", (now, now, cid))
        self.record_event(cid, "sms.unsubscribed", {"source": source}, source="sms")

    def sms_resubscribe(self, cid, source):
        """Undo a STOP (the person texted START). It does NOT grant marketing consent."""
        now = self.now()
        self.db.execute("UPDATE contacts SET sms_unsubscribed_at = NULL, updated_at = ? WHERE id = ?", (now, cid))
        self.record_event(cid, "sms.resubscribed", {"source": source}, source="sms")

    # ---------------------------------------------------------------- events
    def record_event(self, contact, type, data=None, source="api", external_id=None):
        """Add an event to a contact's timeline and enroll them in matching automations.
        contact is an id or an email. Returns the event id, or None when external_id was
        already seen (a webhook delivered twice)."""
        cid = contact if isinstance(contact, int) else self.upsert_contact(contact)
        if external_id and self.db.execute("SELECT 1 FROM events WHERE external_id = ?", (external_id,)).fetchone():
            return None
        event = {"type": type, "data": data or {}, "source": source}
        cur = self.db.execute(
            "INSERT INTO events(contact_id, type, data, source, external_id, created_at) VALUES (?, ?, ?, ?, ?, ?)",
            (cid, type, json.dumps(event["data"]), source, external_id, self.now()))
        event["id"] = cur.lastrowid
        if self.execution_enabled:automations.enroll_for_event(self, cid, event)
        return event["id"]

    def _log(self, cid, type, data):
        """Timeline-only entry. Never triggers automations (so an email can't loop into another email)."""
        self.db.execute("INSERT INTO events(contact_id, type, data, source, created_at) VALUES (?, ?, ?, 'crm', ?)",
                        (cid, type, json.dumps(data), self.now()))

    def event_types_since(self, cid, event_id):
        return {r["type"] for r in self.db.execute(
            "SELECT DISTINCT type FROM events WHERE contact_id = ? AND id > ?", (cid, event_id))}

    def timeline(self, cid, limit=200):
        rows = self.db.execute("SELECT * FROM events WHERE contact_id = ? ORDER BY id DESC LIMIT ?", (cid, limit))
        return [{**dict(r), "data": json.loads(r["data"])} for r in rows]

    # ---------------------------------------------------------------- email
    def send_template(self, cid, template_key, idempotency_key, automation_key=None,
                      broadcast_id=None, event=None, to=None):
        """Render one template for one contact and send it. Returns (email id, status), where status
        is sent / skipped / failed / duplicate. `to` sends an internal alert about the contact to staff."""
        if not self.execution_enabled:raise ConfigError('CRM email sending is disabled.')
        tpl = self.db.execute("SELECT * FROM templates WHERE key = ?", (template_key,)).fetchone()
        if tpl is None:
            raise ConfigError(f"unknown template {template_key!r}")
        if (tpl["kind"] == "internal") != (to is not None):
            raise ConfigError(f"template {template_key!r} is {tpl['kind']}: internal templates go to staff only")
        dup = self.db.execute("SELECT id FROM emails WHERE idempotency_key = ?", (idempotency_key,)).fetchone()
        if dup:
            return dup["id"], "duplicate"
        contact = self.get_contact(cid)
        settings = self.settings
        now = self.now()
        allowed, reason = (True, "internal") if to else self.can_email(contact, tpl["kind"])
        to_email = to or contact["email"]
        row = (cid, template_key, automation_key, broadcast_id, to_email, idempotency_key, now, now)
        if not allowed:
            cur = self.db.execute(
                "INSERT INTO emails(contact_id, template_key, automation_key, broadcast_id, to_email, idempotency_key, "
                "created_at, updated_at, status, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'skipped', ?)", row + (reason,))
            self._log(cid, "email.skipped", {"template": template_key, "reason": reason})
            return cur.lastrowid, "skipped"

        rendering.check_identification(settings)
        if self.provider.live and PLACEHOLDER in json.dumps(settings):
            raise ConfigError("settings still contain [REPLACE] placeholders; fill them in before sending real email")
        unsub_url = f"{settings['base_url'].rstrip('/')}/u/{signing.unsub_token(self.secret, cid)}"
        ctx = rendering.build_context(contact, settings, event, unsub_url)
        subject = rendering.render(tpl["subject"], ctx)
        html = rendering.render(tpl["html"], ctx, html=True)
        text = rendering.render(tpl["text"], ctx) if tpl["text"] else rendering.html_to_text(html)
        headers = {}
        if not to:
            html += rendering.footer_html(settings, unsub_url)
            text += rendering.footer_text(settings, unsub_url)
            headers = {"List-Unsubscribe": f"<{unsub_url}>", "List-Unsubscribe-Post": "List-Unsubscribe=One-Click"}

        cur = self.db.execute(
            "INSERT INTO emails(contact_id, template_key, automation_key, broadcast_id, to_email, idempotency_key, "
            "created_at, updated_at, status, subject) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)", row + (subject,))
        email_id = cur.lastrowid
        msg = Message(to=to_email, sender=settings["from_email"], subject=subject, html=html, text=text,
                      headers=headers, reply_to=settings.get("reply_to"),
                      tags={"template": template_key, "automation": automation_key or broadcast_id or "manual"})
        try:
            provider_id = self.provider.send(msg, idempotency_key)
        except ProviderError as exc:
            self.db.execute("UPDATE emails SET status = 'failed', error = ?, updated_at = ? WHERE id = ?",
                            (str(exc), self.now(), email_id))
            self._log(cid, "email.failed", {"template": template_key, "error": str(exc)})
            return email_id, "failed"
        self.db.execute("UPDATE emails SET status = 'sent', provider_id = ?, updated_at = ? WHERE id = ?",
                        (provider_id, self.now(), email_id))
        self._log(cid, "email.sent" if not to else "email.team_alert",
                  {"template": template_key, "subject": subject, "to": to_email if to else None})
        return email_id, "sent"

    # ---------------------------------------------------------------- SMS
    def get_sms_template(self, key):
        row = self.db.execute("SELECT * FROM sms_templates WHERE key = ?", (key,)).fetchone()
        return dict(row) if row else None

    def send_sms_template(self, cid, template_key, idempotency_key, automation_key=None, event=None, to=None):
        """Render one SMS template for one contact and send it. Returns (sms id, status), where status
        is sent / skipped / failed / duplicate. `to` sends an internal text about the contact to staff."""
        if not self.execution_enabled:raise ConfigError('CRM SMS sending is disabled.')
        tpl = self.get_sms_template(template_key)
        if tpl is None:
            raise ConfigError(f"unknown SMS template {template_key!r}")
        if (tpl["kind"] == "internal") != (to is not None):
            raise ConfigError(f"SMS template {template_key!r} is {tpl['kind']}: internal templates go to staff only")
        dup = self.db.execute("SELECT id FROM sms WHERE idempotency_key = ?", (idempotency_key,)).fetchone()
        if dup:
            return dup["id"], "duplicate"
        contact = self.get_contact(cid)
        settings = self.settings
        now = self.now()
        allowed, reason = (True, "internal") if to else self.can_sms(contact, tpl["kind"])
        to_phone = normalize_phone(to) if to else contact["phone"]
        row = (cid, template_key, automation_key, to_phone, idempotency_key, now, now)
        if not allowed:
            cur = self.db.execute(
                "INSERT INTO sms(contact_id, template_key, automation_key, to_phone, idempotency_key, created_at, "
                "updated_at, status, error) VALUES (?, ?, ?, ?, ?, ?, ?, 'skipped', ?)", row + (reason,))
            self._log(cid, "sms.skipped", {"template": template_key, "reason": reason})
            return cur.lastrowid, "skipped"

        if not to:
            rendering.check_identification(settings)
        if self.sms_provider.live and PLACEHOLDER in json.dumps(settings):
            raise ConfigError("settings still contain [REPLACE] placeholders; fill them in before sending real texts")
        body = rendering.render(tpl["body"], rendering.build_context(contact, settings, event, None))
        if not to:
            body = rendering.sms_text(settings, body)
        cur = self.db.execute(
            "INSERT INTO sms(contact_id, template_key, automation_key, to_phone, idempotency_key, created_at, "
            "updated_at, status, body) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?)", row + (body,))
        sms_id = cur.lastrowid
        try:
            provider_id = self.sms_provider.send(SmsMessage(to=to_phone, body=body), idempotency_key)
        except ProviderError as exc:
            self.db.execute("UPDATE sms SET status = 'failed', error = ?, updated_at = ? WHERE id = ?",
                            (str(exc), self.now(), sms_id))
            self._log(cid, "sms.failed", {"template": template_key, "error": str(exc)})
            return sms_id, "failed"
        self.db.execute("UPDATE sms SET status = 'sent', provider_id = ?, updated_at = ? WHERE id = ?",
                        (provider_id, self.now(), sms_id))
        self._log(cid, "sms.sent" if not to else "sms.team_alert",
                  {"template": template_key, "to": to_phone if to else None})
        return sms_id, "sent"

    def broadcast(self, template_key, segment_key, broadcast_id):
        """One-off campaign to a segment. Consent is checked per contact; re-running is safe."""
        counts = Counter()
        for cid in self.segment_members(segment_key):
            _, status = self.send_template(cid, template_key, idempotency_key=f"broadcast:{broadcast_id}:{cid}",
                                           broadcast_id=broadcast_id)
            counts[status] += 1
        return dict(counts)

    # ---------------------------------------------------------------- deals
    def set_stage(self, cid, pipeline, stage, title=None):
        stages = (self.settings.get("pipelines") or {}).get(pipeline)
        if not stages or stage not in stages:
            raise ConfigError(f"unknown pipeline/stage {pipeline!r}/{stage!r}")
        now = self.now()
        row = self.db.execute("SELECT id, stage FROM deals WHERE contact_id = ? AND pipeline = ? "
                              "ORDER BY id DESC LIMIT 1", (cid, pipeline)).fetchone()
        if row and row["stage"] == stage:
            return row["id"]
        if row:
            self.db.execute("UPDATE deals SET stage = ?, updated_at = ? WHERE id = ?", (stage, now, row["id"]))
            deal_id, old = row["id"], row["stage"]
        else:
            deal_id = self.db.execute("INSERT INTO deals(contact_id, pipeline, stage, title, created_at, updated_at) "
                                      "VALUES (?, ?, ?, ?, ?, ?)", (cid, pipeline, stage, title, now, now)).lastrowid
            old = None
        self.record_event(cid, "deal.stage_changed", {"pipeline": pipeline, "from": old, "to": stage}, source="crm")
        return deal_id

    # ---------------------------------------------------------------- segments
    def segment_rules(self, key):
        row = self.db.execute("SELECT rules FROM segments WHERE key = ?", (key,)).fetchone()
        if row is None:
            raise ConfigError(f"unknown segment {key!r}")
        return json.loads(row["rules"])

    def segment_members(self, key):
        rules, now = self.segment_rules(key), self.now()
        return [cid for cid in self.contact_ids() if conditions.evaluate(rules, self.get_contact(cid), now)]

    # ---------------------------------------------------------------- running
    def run_due(self):
        """Run every automation step that is due now. Call it after webhooks and on a timer."""
        return automations.run_due(self) if self.execution_enabled else 0

    def stats(self):
        one = lambda sql, *a: self.db.execute(sql, a).fetchone()[0]
        return {
            "contacts": one("SELECT COUNT(*) FROM contacts"),
            "marketable": sum(1 for cid in self.contact_ids() if self.get_contact(cid)["marketable"]),
            "unsubscribed": one("SELECT COUNT(*) FROM contacts WHERE unsubscribed_at IS NOT NULL"),
            "suppressed": one("SELECT COUNT(*) FROM contacts WHERE suppressed_at IS NOT NULL"),
            "emails": {r[0]: r[1] for r in self.db.execute("SELECT status, COUNT(*) FROM emails GROUP BY status")},
            "enrollments": {r[0]: r[1] for r in self.db.execute(
                "SELECT status, COUNT(*) FROM enrollments GROUP BY status")},
        }
