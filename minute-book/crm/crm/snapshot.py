"""Snapshots: one JSON file = a client's whole starting setup (settings, templates, SMS templates,
segments, automations). This is the "replicable starting base": copy a snapshot, fill in the
client's details, validate it, load it.

Helpers the admin UI reuses for one item at a time: catalog_from_db, validate_automation,
validate_template, validate_sms_template, upsert_automation."""
import json
import re
from pathlib import Path

from . import automations, conditions, rendering
from .errors import ConfigError

SNAPSHOT_DIR = Path(__file__).resolve().parent.parent / "snapshots"
TEMPLATE_KINDS = {"marketing", "transactional", "internal"}
REQUIRED_SETTINGS = ("business_name", "mailing_address", "from_email", "base_url")
AUTOMATION_KEY = re.compile(r"[a-z0-9][a-z0-9_]{0,63}")
SMS_MAX_TEMPLATE_CHARS = 320  # before merge fields and the added name/opt-out line; ~2 SMS segments


def read(name_or_path):
    path = Path(name_or_path)
    if not path.suffix:
        path = SNAPSHOT_DIR / f"{name_or_path}.json"
    return json.loads(path.read_text(encoding="utf-8"))


# ------------------------------------------------------------------ catalog (what steps can refer to)
def catalog_from_db(crm):
    """The installed templates, SMS templates, segments and settings, in the shape validate_automation needs."""
    return {
        "templates": {r["key"]: {"kind": r["kind"], "subject": r["subject"], "html": r["html"], "text": r["text"]}
                      for r in crm.db.execute("SELECT * FROM templates ORDER BY key")},
        "sms_templates": {r["key"]: {"kind": r["kind"], "body": r["body"]}
                          for r in crm.db.execute("SELECT * FROM sms_templates ORDER BY key")},
        "segments": {r["key"]: {"name": r["name"], "rules": json.loads(r["rules"])}
                     for r in crm.db.execute("SELECT * FROM segments ORDER BY key")},
        "settings": crm.settings,
    }


def _catalog_from_snapshot(snap):
    return {"templates": snap.get("templates") or {}, "sms_templates": snap.get("sms_templates") or {},
            "segments": snap.get("segments") or {}, "settings": snap.get("settings") or {}}


# ------------------------------------------------------------------ validation
def validate(snap):
    """Every problem found (empty list = OK to load)."""
    errors = []
    catalog = _catalog_from_snapshot(snap)
    settings = catalog["settings"]

    for key in REQUIRED_SETTINGS:
        if not settings.get(key):
            errors.append(f"settings.{key} is missing")
    if not any(settings.get(k) for k in rendering.CONTACT_METHODS):
        errors.append("settings needs one of contact_email / phone / website (sender identification)")

    for key, tpl in catalog["templates"].items():
        errors += validate_template(key, tpl, settings)
    for key, tpl in catalog["sms_templates"].items():
        errors += validate_sms_template(key, tpl, settings)
    for key, seg in catalog["segments"].items():
        errors += conditions.validate(seg.get("rules"), f"segments.{key}.rules")

    seen = set()
    for i, auto in enumerate(snap.get("automations") or []):
        if not isinstance(auto, dict):
            errors.append(f"automations[{i}] must be an object")
            continue
        key = auto.get("key")
        if key and key in seen:
            errors.append(f"automations[{i}]: duplicate key {key!r}")
        seen.add(key)
        errors += validate_automation(auto, catalog, where=f"automations.{key}" if key else f"automations[{i}]")
    return errors


def _merge_field_errors(where, text, settings, sms=False):
    errors = []
    for path in rendering.merge_paths(text):
        root = path.split(".")[0]
        if root not in rendering.MERGE_ROOTS:
            errors.append(f"{where}: unknown merge field {{{{{path}}}}}")
        elif sms and root == "unsubscribe_url":
            errors.append(f"{where}: texts can't use {{{{unsubscribe_url}}}} (the opt-out is 'Reply STOP', added for you)")
        elif root == "business" and path.count(".") == 1 and path != "business.name" \
                and not isinstance(settings.get(path.split(".")[1]), str):
            errors.append(f"{where}: {{{{{path}}}}} has no matching setting")
    return errors


def validate_template(key, tpl, settings):
    """Problems with one email template (empty list = OK)."""
    where = f"templates.{key}"
    if not isinstance(tpl, dict):
        return [f"{where} must be an object"]
    errors = []
    if tpl.get("kind") not in TEMPLATE_KINDS:
        errors.append(f"{where}.kind must be one of {sorted(TEMPLATE_KINDS)}")
    for part in ("subject", "html"):
        if not tpl.get(part):
            errors.append(f"{where}.{part} is missing")
    text = str(tpl.get("subject") or "") + str(tpl.get("html") or "") + str(tpl.get("text") or "")
    return errors + _merge_field_errors(where, text, settings or {})


def validate_sms_template(key, tpl, settings):
    """Problems with one SMS template (empty list = OK). The sender name and 'Reply STOP to opt out.'
    are added at send time for marketing and transactional texts, so they don't belong in the body."""
    where = f"sms_templates.{key}"
    if not isinstance(tpl, dict):
        return [f"{where} must be an object"]
    errors = []
    if tpl.get("kind") not in TEMPLATE_KINDS:
        errors.append(f"{where}.kind must be one of {sorted(TEMPLATE_KINDS)}")
    body = tpl.get("body")
    if not isinstance(body, str) or not body.strip():
        return errors + [f"{where}.body is missing"]
    if len(body) > SMS_MAX_TEMPLATE_CHARS:
        errors.append(f"{where}.body is {len(body)} characters; keep texts under {SMS_MAX_TEMPLATE_CHARS}")
    return errors + _merge_field_errors(where, body, settings or {}, sms=True)


def validate_automation(auto, catalog, where=None):
    """Problems with one automation (empty list = OK): key, trigger, reentry and every step, including
    if_else nesting and send_sms. catalog: {"templates", "sms_templates", "segments", "settings"},
    e.g. from catalog_from_db(crm)."""
    if not isinstance(auto, dict):
        return [f"{where or 'automation'} must be an object"]
    errors = []
    key = auto.get("key")
    where = where or (f"automations.{key}" if key else "automation")
    if not key:
        errors.append(f"{where}.key is missing")
    elif not isinstance(key, str) or not AUTOMATION_KEY.fullmatch(key):
        errors.append(f"{where}.key must be lowercase letters, numbers and _ (up to 64)")

    segments = catalog.get("segments") or {}
    trigger = auto.get("trigger")
    if not isinstance(trigger, dict):
        errors.append(f"{where}.trigger must be an object")
        trigger = {}
    if ("event" in trigger) == ("segment" in trigger):
        errors.append(f"{where}.trigger needs exactly one of 'event' or 'segment'")
    if "event" in trigger:
        types = trigger["event"] if isinstance(trigger["event"], list) else [trigger["event"]]
        if not types or not all(isinstance(t, str) and t for t in types):
            errors.append(f"{where}.trigger.event must be an event type or a list of them")
    if "segment" in trigger and trigger["segment"] not in segments:
        errors.append(f"{where}.trigger: unknown segment {trigger['segment']!r}")
    errors += conditions.validate(trigger.get("where"), f"{where}.trigger.where")

    reentry = auto.get("reentry", "never")
    if reentry not in ("never", "always") and not (isinstance(reentry, dict)
                                                   and isinstance(reentry.get("after_days"), (int, float))
                                                   and not isinstance(reentry.get("after_days"), bool)
                                                   and reentry["after_days"] > 0):
        errors.append(f"{where}.reentry must be 'never', 'always' or {{'after_days': N}}")
    if "segment" in trigger and reentry == "always":
        errors.append(f"{where}: a segment trigger can't use reentry 'always' (it would re-enroll on every run)")

    steps = auto.get("steps")
    if not isinstance(steps, list) or not steps:
        errors.append(f"{where}.steps is empty" if not steps else f"{where}.steps must be a list")
    else:
        errors += _validate_steps(steps, f"{where}.steps", catalog, depth=0)
    return errors


def _validate_steps(steps, where, catalog, depth):
    if not isinstance(steps, list):
        return [f"{where} must be a list (use [] for an empty branch)"]
    errors = []
    for n, step in enumerate(steps):
        errors += _validate_step(step, f"{where}[{n}]", catalog, depth)
    return errors


def _validate_step(step, where, catalog, depth):
    if not isinstance(step, dict):
        return [f"{where}: a step must be an object"]
    action = step.get("action")
    if action not in automations.ACTIONS:
        return [f"{where}: unknown action {action!r}"]
    templates = catalog.get("templates") or {}
    settings = catalog.get("settings") or {}
    pipelines = settings.get("pipelines") or {}
    errors = []
    if action in ("send_email", "notify_team"):
        tpl = templates.get(step.get("template"))
        if tpl is None:
            errors.append(f"{where}: unknown template {step.get('template')!r}")
        elif (action == "notify_team") != (tpl.get("kind") == "internal"):
            errors.append(f"{where}: {action} needs {'an internal' if action == 'notify_team' else 'a non-internal'} template")
        if action == "notify_team" and not settings.get("team_email"):
            errors.append(f"{where}: notify_team needs settings.team_email")
    elif action == "send_sms":
        tpl = (catalog.get("sms_templates") or {}).get(step.get("template"))
        if tpl is None:
            errors.append(f"{where}: unknown SMS template {step.get('template')!r}")
        elif tpl.get("kind") == "internal" and not settings.get("team_phone"):
            errors.append(f"{where}: an internal SMS goes to staff, so it needs settings.team_phone")
    elif action in ("add_tag", "remove_tag") and not step.get("tag"):
        errors.append(f"{where}: tag is missing")
    elif action == "set_field" and (not step.get("field") or "value" not in step):
        errors.append(f"{where}: field and value are required")
    elif action == "add_score" and not isinstance(step.get("points"), (int, float)):
        errors.append(f"{where}: points must be a number")
    elif action == "set_stage" and step.get("stage") not in (pipelines.get(step.get("pipeline")) or []):
        errors.append(f"{where}: unknown pipeline/stage {step.get('pipeline')!r}/{step.get('stage')!r}")
    elif action == "wait" and automations.duration(step) <= 0:
        errors.append(f"{where}: wait needs a positive days/hours/minutes")
    elif action == "wait_until" and not str(step.get("field", "")).startswith("event."):
        errors.append(f"{where}: wait_until.field must point into the trigger event (event.data...)")
    elif action in ("exit_if", "if_else"):
        errors += conditions.validate(step.get("condition"), f"{where}.condition") if step.get("condition") \
            else [f"{where}: condition is missing"]
    if action == "if_else":
        if depth >= automations.MAX_BRANCH_DEPTH:
            errors.append(f"{where}: if_else nested more than {automations.MAX_BRANCH_DEPTH} levels deep")
        else:
            for part in ("then", "else"):
                errors += _validate_steps(step.get(part), f"{where}.{part}", catalog, depth + 1)
    return errors


# ------------------------------------------------------------------ writing
def upsert_automation(crm, auto):
    """Insert or update one automation (no validation: call validate_automation first).
    Contacts already enrolled keep running the steps they started with."""
    crm.db.execute("INSERT INTO automations(key, name, trigger, steps, reentry, active) VALUES (?, ?, ?, ?, ?, ?) "
                   "ON CONFLICT(key) DO UPDATE SET name = excluded.name, trigger = excluded.trigger, "
                   "steps = excluded.steps, reentry = excluded.reentry, active = excluded.active",
                   (auto["key"], auto.get("name", auto["key"]), json.dumps(auto["trigger"]),
                    json.dumps(auto["steps"]), json.dumps(auto.get("reentry", "never")),
                    int(auto.get("active", True))))


def load(crm, snap):
    """Validate, then write settings, templates, SMS templates, segments and automations into the CRM (upsert)."""
    errors = validate(snap)
    if errors:
        raise ConfigError("snapshot is invalid:\n  " + "\n  ".join(errors))
    for key, value in snap["settings"].items():
        crm.set_setting(key, value)
    for key, tpl in (snap.get("templates") or {}).items():
        crm.db.execute("INSERT INTO templates(key, kind, subject, html, text) VALUES (?, ?, ?, ?, ?) "
                       "ON CONFLICT(key) DO UPDATE SET kind = excluded.kind, subject = excluded.subject, "
                       "html = excluded.html, text = excluded.text",
                       (key, tpl["kind"], tpl["subject"], tpl["html"], tpl.get("text")))
    for key, tpl in (snap.get("sms_templates") or {}).items():
        crm.db.execute("INSERT INTO sms_templates(key, kind, body) VALUES (?, ?, ?) "
                       "ON CONFLICT(key) DO UPDATE SET kind = excluded.kind, body = excluded.body",
                       (key, tpl["kind"], tpl["body"]))
    for key, seg in (snap.get("segments") or {}).items():
        crm.db.execute("INSERT INTO segments(key, name, rules) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET "
                       "name = excluded.name, rules = excluded.rules", (key, seg.get("name", key), json.dumps(seg["rules"])))
    for auto in snap.get("automations") or []:
        upsert_automation(crm, auto)
