"""The Email workspace: campaigns, automations, email designs, audience and activity.

Rules this module enforces (OpenTin owner's, 2026-10-15):
- everything saves as a local draft first (data/workspace/), and may also be saved to OpenTin's
  Resend account as a draft (templates, segments, draft broadcasts, disabled automations);
- test sends go only to Resend's test inboxes (delivered@ / bounced@ / complained@resend.dev);
- a real send, or switching an automation on, needs every check green, OpenTin owner's Approve tick and
  the typed word SEND. The server re-checks all of it; the page's armed button is only a hint.

No email address is ever logged: the audit log keeps what happened, not who it went to.
"""
from __future__ import annotations

import re
import time
from dataclasses import dataclass
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from flask import abort, current_app, flash, redirect, render_template, request, url_for

from . import automations as auto
from . import config, email_store as store, live_google, live_resend
from .email_kit import (BLOCK_KINDS, STARTERS, Block, EmailDraft, can_send, check, draft_from_dict, draft_to_dict,
                        load_products, load_sender, render_html, render_text, resolve_slug, slugify)
from .email_kit.settings import SENDER_FILE, SenderSettings,save_sender
from .resend_api import Approval, ResendClient, ResendError, looks_like_email

TZ = ZoneInfo(config.TIMEZONE)
APPROVER = "OpenTin owner"
TEST_INBOXES = {"delivered": "delivered@resend.dev", "bounced": "bounced@resend.dev",
                "complained": "complained@resend.dev"}
TEST_FROM = "OpenTin test <onboarding@resend.dev>"   # Resend's own sender, usable before our domain verifies
SUBJECT_SHOWN = 60
PREHEADER_SHOWN = 90
GOALS = ("Sales", "Clicks to products", "Win back lapsed customers", "Announcement")

STEP_ICONS = {"trigger": "zap", "delay": "hourglass", "wait_for_event": "clock", "condition": "split",
              "send_email": "mail", "add_to_segment": "tag", "contact_update": "edit", "contact_delete": "trash"}
STEP_NAMES = {"trigger": "Trigger", "delay": "Wait", "wait_for_event": "Wait for an event", "condition": "If / else",
              "send_email": "Send email", "add_to_segment": "Add to segment", "contact_update": "Update contact",
              "contact_delete": "Delete contact"}
EVENT_NAMES = {"contact.subscribed": "Someone subscribes", "cart.abandoned": "A cart is left behind",
               "order.placed": "An order is placed", "customer.lapsed": "A customer hasn't ordered in a while"}
FIELD_PLAIN = {  # condition fields the recipes and quick picks use -> (the question in words, the 'no' answer)
    "wait_events.order.placed.order_id": ("an order arrived during the wait", "no order arrived during the wait"),
    "contact.properties.win_back_clicked": ("they came back through the email", "they haven't come back through the email"),
    "contact.properties.vip": ("the contact is a VIP", "the contact isn't a VIP"),
    "contact.first_name": ("we know their first name", "we don't know their first name"),
}
BRANCH_NAMES = {None: "Then", "yes": "Yes", "no": "No", "received": "Event arrives", "timeout": "Time runs out"}
ADDABLE_STEPS = ("delay", "wait_for_event", "condition", "send_email", "add_to_segment", "contact_update")
PALETTE = [  # the builder's block palette: step type, what it does
    ("send_email", "Send one of your email designs."),
    ("delay", "Pause for minutes, hours or days."),
    ("wait_for_event", "Wait for something to happen, like an order, with a time limit."),
    ("condition", "Split the flow in two: yes goes one way, no the other."),
    ("add_to_segment", "Put the contact in a Resend segment."),
    ("contact_update", "Set a property on the contact, like vip = yes."),
]
CONDITION_PRESETS = {  # friendly picks for an if/else -> Resend rule
    "ordered": ("An order arrived during the wait",
                {"type": "rule", "field": "wait_events.order.placed.order_id", "operator": "exists"}),
    "came_back": ("They came back through the win-back email",
                  {"type": "rule", "field": "contact.properties.win_back_clicked", "operator": "eq", "value": "yes"}),
    "vip": ("The contact is a VIP",
            {"type": "rule", "field": "contact.properties.vip", "operator": "eq", "value": "yes"}),
    "has_name": ("We know their first name",
                 {"type": "rule", "field": "contact.first_name", "operator": "exists"}),
}
RECIPES = [  # preset key, what it does in a sentence, the starter designs it needs
    ("welcome", "Thank new subscribers straight away, then show best sellers three days later.", ["welcome", "restock"]),
    ("abandoned_cart", "If a cart is left and no order follows within a day, send one reminder.", ["abandoned_cart"]),
    ("post_purchase", "Two days after an order, check the order arrived and how it went.", ["post_purchase"]),
    ("win_back", "When a customer goes quiet, one email; if they don't come back, tag them as lapsed.", ["win_back"]),
]
BLOCK_DEFAULTS = {
    "heading": {"text": "New heading"}, "text": {"text": ""},
    "button": {"label": "Shop now", "url": "https://opentin.ca/shop-2/"},
    "products": {"ids": [], "columns": 2}, "image": {"url": "", "alt": ""}, "divider": {},
    "spacer": {"height": 24}, "offer": {"headline": "", "code": "", "detail": ""},
}
BLOCK_LABELS = {"heading": ("Heading", "heading"), "text": ("Text", "type"), "button": ("Button", "button"),
                "products": ("Products", "box"), "image": ("Image", "image"), "divider": ("Divider", "divider"),
                "spacer": ("Space", "divider"), "offer": ("Offer code", "tag")}


def presenting_view() -> bool:
    return request.cookies.get("opentin_analytics_view" if current_app.config.get('OPENTIN_OS') else "view", "present") != "setup"


def _now() -> datetime:
    return datetime.now(TZ)


def _post_purchase_starter() -> EmailDraft:
    return EmailDraft(
        id="starter-post-purchase", name="Post-purchase check-in", campaign_slug="post-purchase",
        subject="How's your order?", preheader="A quick check that everything arrived as it should.",
        blocks=[Block("heading", {"text": "Thanks for ordering from OpenTin"}),
                Block("text", {"text": "Your order should be with you by now. If anything is missing or not "
                                       "right, reply to this email and we'll sort it out."}),
                Block("button", {"label": "Shop again", "url": "https://opentin.ca/shop-2/"})])


STARTER_DESIGNS = {**STARTERS, "post_purchase": _post_purchase_starter}
STARTER_NOTES = {"welcome": "Thanks a new subscriber", "abandoned_cart": "Brings someone back to their cart",
                 "restock": "Shows four in-stock products", "win_back": "Invites a quiet customer back",
                 "post_purchase": "Checks an order arrived"}


# ---- Resend state (cached briefly; never called in tests, where the key is switched off) ------------

_state: dict = {"at": 0.0, "value": None}


def _client() -> ResendClient:
    return ResendClient()


def resend_state(force: bool = False) -> dict:
    """The sending domain (with DNS records), segments and an error, if any. 2-minute cache."""
    if not live_resend.key_ready():
        return {"ready": False, "error": None, "domain": None, "segments": []}
    if not force and _state["value"] and time.monotonic() - _state["at"] < 120:
        return _state["value"]
    value = {"ready": True, "error": None, "domain": None, "segments": []}
    try:
        client = _client()
        found = next((d for d in client.list_domains() if d.get("name") == config.RESEND_DOMAIN), None)
        if found:
            detail = client.get_domain(found["id"])
            value["domain"] = {"id": found["id"], "name": detail.get("name"), "status": detail.get("status", "unknown"),
                               "records": [{k: r.get(k) for k in ("record", "type", "name", "value", "status", "priority")}
                                           for r in detail.get("records") or []],
                               "click_tracking": bool(detail.get("click_tracking"))}
        value["segments"] = [{"id": s["id"], "name": s.get("name") or s["id"]} for s in client.list_segments()]
    except (ResendError, OSError, ValueError) as exc:
        value["error"] = str(exc)
    _state.update(at=time.monotonic(), value=value)
    return value


def _forget_state() -> None:
    _state.update(at=0.0, value=None)
    _tests.update(at=0.0, value=None)


_tests: dict = {"at": 0.0, "value": None}

LOG_WORDS = {  # audit events in words for the activity lists
    "test.sent": "Test email sent to Resend's test inbox", "design.created": "Email design created",
    "design.saved_to_resend": "Design saved to Resend", "design.duplicated": "Design duplicated",
    "design.deleted_locally": "Design deleted", "campaign.created": "Campaign drafted",
    "campaign.saved_to_resend": "Campaign saved to Resend", "campaign.duplicated": "Campaign duplicated",
    "campaign.deleted_locally": "Campaign deleted", "campaign.send_refused": "Send stopped by the approval gate",
    "campaign.sent": "Campaign approved and sent", "campaign.scheduled": "Campaign approved and scheduled",
    "campaign.send_failed": "Resend refused a send", "automation.created": "Automation drafted",
    "automation.synced": "Automation synced to Resend, switched off", "automation.enabled": "Automation approved and switched on",
    "automation.enable_refused": "Switch-on stopped by the approval gate", "automation.enable_failed": "Resend refused a switch-on",
    "automation.deleted_locally": "Automation deleted", "segment.created": "Segment created in Resend",
    "sender.saved": "Sender and footer saved", "domain.check_requested": "Asked Resend to re-check the DNS records",
}


def _resend_time(stamp: str | None) -> str:
    """'2026-10-16 02:31:07.1+00' (UTC) -> 'Oct 15, 20:31' Mountain Time."""
    if not stamp:
        return ""
    text = stamp.replace(" ", "T", 1)
    if text.endswith("+00"):
        text += ":00"
    try:
        dt = datetime.fromisoformat(text).astimezone(TZ)
    except ValueError:
        return stamp[:16]
    return f"{dt.strftime('%b')} {dt.day}, {dt.strftime('%H:%M')}"


def recent_tests(limit: int = 8) -> tuple[list[dict], str | None]:
    """The latest test sends, read back from Resend with their delivery status. Only emails whose every
    recipient is one of Resend's test inboxes are listed, so no real address can show up here."""
    if not live_resend.key_ready():
        return [], None
    if _tests["value"] is not None and time.monotonic() - _tests["at"] < 60:
        return _tests["value"]
    try:
        rows = []
        for e in _client().list_emails(limit=50):
            to = [str(x).strip().lower() for x in (e.get("to") or [])]
            if to and all(x.endswith("@resend.dev") for x in to):
                rows.append({"subject": e.get("subject") or "(no subject)", "inbox": to[0].split("@")[0],
                             "event": (e.get("last_event") or "sent").replace("_", " "), "at": _resend_time(e.get("created_at"))})
        value = (rows[:limit], None)
    except (ResendError, OSError, ValueError) as exc:
        value = ([], _err(exc))
    _tests.update(at=time.monotonic(), value=value)
    return value


def domain_verified(state: dict) -> bool:
    return bool(state.get("domain") and state["domain"].get("status") == "verified")


def sender_from(state: dict, sender: SenderSettings) -> str:
    return f"{sender.from_name} <{sender.from_email}>"


# ---- drafts -----------------------------------------------------------------------------------

def _template_draft(item: dict) -> EmailDraft:
    return draft_from_dict({k: item.get(k) for k in ("id", "name", "subject", "preheader", "campaign_slug", "blocks")})


def _campaign_draft(cmp: dict) -> EmailDraft | None:
    tpl = store.get("templates", cmp["template_id"]) if cmp.get("template_id") else None
    if tpl is None:
        return None
    draft = _template_draft(tpl)
    draft.id = cmp["id"]
    draft.name = cmp.get("name") or draft.name
    draft.subject = cmp.get("subject") or draft.subject
    draft.preheader = cmp.get("preheader") or draft.preheader
    draft.campaign_slug = cmp.get("campaign_slug") or slugify(cmp.get("name") or "") or draft.campaign_slug
    return draft


def _save_design(draft: EmailDraft, **extra) -> dict:
    return store.save("templates", {**draft_to_dict(draft), **extra})


def _new_design(starter: str | None) -> dict:
    if starter:
        draft = STARTER_DESIGNS[starter]()
        draft.id = store.new_id("tpl")
    else:
        draft = EmailDraft(id=store.new_id("tpl"), name="Untitled design", subject="", preheader="",
                           blocks=[Block("heading", {"text": "A clear headline"}),
                                   Block("text", {"text": "One or two short paragraphs."}),
                                   Block("button", dict(BLOCK_DEFAULTS["button"]))])
    item = _save_design(draft, origin=starter or "blank", resend_id=None)
    store.log("design.created", design=item["id"], origin=starter or "blank")
    return item


def _issues(draft: EmailDraft, real: bool = False):
    issues = check(draft, for_real_send=real)
    return issues, sum(i.level == "block" for i in issues), sum(i.level == "warn" for i in issues)


def _flows() -> list[auto.Flow]:
    return [auto.flow_from_dict(i) for i in store.list_items("automations")]


def _template_map() -> dict[str, str]:
    """Local design id -> Resend template id, for designs already saved to Resend."""
    return {t["id"]: t["resend_id"] for t in store.list_items("templates") if t.get("resend_id")}


def _design_map() -> dict[str, str]:
    """For on-screen checks: every local design counts as present. Sync pushes the missing ones to Resend
    first, and the switch-on gate checks separately that each one is in Resend."""
    return {t["id"]: t.get("resend_id") or "local" for t in store.list_items("templates")}


def _flow_saved(flow: auto.Flow, **extra) -> dict:
    return store.save("automations", {**auto.flow_to_dict(flow), **extra})


def _step_sub(step: auto.Step, designs: dict[str, dict]) -> str:
    c = step.config
    if step.type == "trigger":
        return f"Starts when Resend receives “{c.get('event_name')}” ({EVENT_NAMES.get(c.get('event_name'), 'custom event')})"
    if step.type == "delay":
        return f"Waits {c.get('duration') or '(no time set)'}"
    if step.type == "wait_for_event":
        return f"Waits up to {c.get('timeout') or '(no limit)'} for “{c.get('event_name')}”"
    if step.type == "condition":
        if c.get("type") == "rule":
            if c.get("field") in FIELD_PLAIN:
                return f"Asks whether {FIELD_PLAIN[c['field']][0]}"
            value = "" if c.get("operator") in auto.NO_VALUE_OPERATORS else f" {c.get('value')!r}"
            return f"Checks {c.get('field')} {c.get('operator')}{value}"
        return f"Checks {len(c.get('rules') or [])} rules ({c.get('type')})"
    if step.type == "send_email":
        tpl = c.get("template") or {}
        local = tpl.get("local")
        if local in designs:
            return f"Sends “{designs[local].get('name')}”"
        return "Sends a Resend template" if tpl.get("id") else "No email design chosen yet"
    if step.type == "add_to_segment":
        seg = c.get("segment") or {}
        return f"Adds the contact to “{seg.get('local') or seg.get('id') or '?'}”"
    return STEP_NAMES.get(step.type, step.type)


def _ordered_steps(flow: auto.Flow) -> list[auto.Step]:
    """Steps in reading order from the trigger (default path first), then anything unreachable."""
    out_conns: dict[str, list[auto.Connection]] = {}
    for c in flow.connections:
        out_conns.setdefault(c.from_key, []).append(c)
    by_key = {s.key: s for s in flow.steps}
    order: list[str] = []
    start = next((s.key for s in flow.steps if s.type == "trigger"), None)
    stack = [start] if start else []
    while stack:
        key = stack.pop(0)
        if key in order or key not in by_key:
            continue
        order.append(key)
        nexts = [c.to_key for c in out_conns.get(key, []) if c.to_key != auto.END]
        stack = [k for k in nexts if k not in order] + stack
    order += [s.key for s in flow.steps if s.key not in order]
    return [by_key[k] for k in order]


def _new_step(kind: str, designs: list[dict]) -> auto.Step:
    key = f"{kind}_{store.new_id('s').split('_')[1][:6]}"
    cfg = {"delay": {"duration": "1 day"},
           "wait_for_event": {"event_name": "order.placed", "timeout": "1 day"},
           "condition": dict(CONDITION_PRESETS["vip"][1]),
           "send_email": {"template": {"local": designs[0]["id"]}} if designs else {"template": {}},
           "add_to_segment": {"segment": {"local": "engaged"}},
           "contact_update": {"properties": {"vip": "yes"}}}[kind]
    label = {"condition": CONDITION_PRESETS["vip"][0] + "?", "wait_for_event": "Wait up to 1 day for an order"}.get(kind, STEP_NAMES[kind])
    return auto.Step(key, kind, cfg, label)


def insert_step(flow: auto.Flow, after: str, kind: str, branch: str | None = None,
                designs: list[dict] | None = None) -> str | None:
    """Put a new step after `after` (on one of its branches when given). The old next step follows the new one;
    a new if/else sends "yes" on to it and "no" to the end; a new wait goes on either way."""
    if kind not in ADDABLE_STEPS or after not in {s.key for s in flow.steps}:
        return None
    outs = [c for c in flow.connections if c.from_key == after]
    if branch:
        hit = [c for c in outs if c.branch == branch]
        if len(hit) != 1:
            return None
        old = hit[0]
    else:
        if any(c.branch for c in outs):
            return None   # a branching step: add inside one of its branches instead
        old = outs[0] if outs else None
    step = _new_step(kind, designs if designs is not None else store.list_items("templates"))
    idx = next(i for i, s in enumerate(flow.steps) if s.key == after)
    flow.steps.insert(idx + 1, step)
    nxt = old.to_key if old else None
    flow.connections = [c for c in flow.connections if c is not old]
    flow.connections.append(auto.Connection(after, step.key, branch))
    if kind == "condition":
        flow.connections.append(auto.Connection(step.key, nxt or auto.END, "yes"))
        flow.connections.append(auto.Connection(step.key, auto.END, "no"))
    elif kind == "wait_for_event":
        flow.connections.append(auto.Connection(step.key, nxt or auto.END, "received"))
        flow.connections.append(auto.Connection(step.key, nxt or auto.END, "timeout"))
    elif nxt and nxt != auto.END:
        flow.connections.append(auto.Connection(step.key, nxt))
    return step.key


def remove_step(flow: auto.Flow, key: str) -> bool:
    """Take a step out and join its neighbours. A branching step can go only when at most one of its
    branches leads anywhere (the other ends), so nothing is silently cut off."""
    step = next((s for s in flow.steps if s.key == key), None)
    if step is None or step.type == "trigger":
        return False
    outs = [c for c in flow.connections if c.from_key == key]
    targets = {c.to_key for c in outs if c.to_key != auto.END}
    if len(targets) > 1:
        return False
    nxt = next(iter(targets), None)
    new = []
    for c in flow.connections:
        if c.from_key == key:
            continue
        if c.to_key == key:
            if nxt:
                new.append(auto.Connection(c.from_key, nxt, c.branch))
            elif c.branch:
                new.append(auto.Connection(c.from_key, auto.END, c.branch))
            continue
        new.append(c)
    flow.connections = new
    flow.steps = [s for s in flow.steps if s.key != key]
    return True


BRANCH_ORDER = {"yes": 0, "received": 0, "no": 1, "timeout": 1}


def flow_tree(flow: auto.Flow) -> dict:
    """The flow as a tree for the canvas: each step, then its next item, or its branches side by side.
    A step reached a second time (two branches joining) is shown once; the other branch says where it joins."""
    steps = {s.key: s for s in flow.steps}
    outs: dict[str, list] = {}
    for c in flow.connections:
        outs.setdefault(c.from_key, []).append(c)
    seen: set[str] = set()

    def item(key):
        if key is None or key == auto.END or key not in steps:
            return {"kind": "end"}
        if key in seen:
            s = steps[key]
            return {"kind": "jump", "to": key, "label": s.label or STEP_NAMES.get(s.type, key)}
        seen.add(key)
        s = steps[key]
        mine = outs.get(key, [])
        branched = sorted([c for c in mine if c.branch], key=lambda c: BRANCH_ORDER.get(c.branch, 2))
        if not branched:
            return {"kind": "step", "step": s, "next": item(mine[0].to_key if mine else None)}
        if len({c.to_key for c in branched}) == 1:
            return {"kind": "step", "step": s, "merged": " or ".join(BRANCH_NAMES.get(c.branch, c.branch) for c in branched).lower(),
                    "next": item(branched[0].to_key)}
        return {"kind": "split", "step": s,
                "branches": [{"branch": c.branch, "label": BRANCH_NAMES.get(c.branch, c.branch), "child": item(c.to_key)}
                             for c in branched]}

    trigger = next((s.key for s in flow.steps if s.type == "trigger"), None)
    root = item(trigger)
    orphans = [steps[k] for k in steps if k not in seen]
    return {"root": root, "orphans": orphans}


@dataclass
class GateCheck:
    label: str
    ok: bool
    detail: str


def campaign_gate(cmp: dict, draft: EmailDraft | None, state: dict) -> list[GateCheck]:
    real_issues = check(draft, for_real_send=True) if draft else []
    blocks = [i for i in real_issues if i.level == "block"]
    seg = next((s for s in state["segments"] if s["id"] == cmp.get("segment_id")), None)
    planned = _planned_at(cmp)
    quiet = _in_quiet_hours(planned or _now())
    return [
        GateCheck("Email design chosen", draft is not None, "Pick an email design for this campaign."),
        GateCheck("Checks pass for a real send", draft is not None and not blocks,
                  f"{len(blocks)} to fix: " + "; ".join(i.message for i in blocks[:2]) if blocks else "Nothing blocks the send."),
        GateCheck("Sending domain verified", domain_verified(state),
                  "updates.opentin.ca is verified in Resend." if domain_verified(state)
                  else "Add the 3 DNS records at SiteGround, then Check DNS on Email home."),
        GateCheck("Audience chosen", seg is not None, f"Goes to “{seg['name']}”." if seg else "Pick a Resend segment."),
        GateCheck("Saved in Resend as a draft", bool(cmp.get("broadcast_id")),
                  "Resend holds an unsent draft of this campaign." if cmp.get("broadcast_id")
                  else "Use “Save to Resend” after the last edit."),
        GateCheck("Outside quiet hours", not quiet,
                  "Sends between 08:00 and 21:00 Mountain Time." if not quiet
                  else "21:00 to 08:00 is quiet time: plan it for the morning instead."),
    ]


def automation_gate(flow: auto.Flow, issues, state: dict, designs: dict[str, dict]) -> list[GateCheck]:
    blocks = [i for i in issues if i.level == "block"]
    used = [l for l in _locals_used(flow)]
    unsynced = [designs[l].get("name") for l in used if l in designs and not designs[l].get("resend_id")]
    return [
        GateCheck("No problems in the flow", not blocks,
                  "Nothing blocks it." if not blocks else f"{len(blocks)} to fix in the flow."),
        GateCheck("Every email design saved to Resend", not unsynced,
                  "All of its emails are in Resend." if not unsynced else "Not yet: " + ", ".join(unsynced)),
        GateCheck("Synced to Resend (switched off)", bool(flow.resend_id),
                  "Resend holds a disabled copy." if flow.resend_id else "Use “Sync to Resend” first."),
        GateCheck("Sending domain verified", domain_verified(state),
                  "updates.opentin.ca is verified." if domain_verified(state)
                  else "Add the 3 DNS records at SiteGround, then Check DNS on Email home."),
    ]


def _locals_used(flow: auto.Flow) -> list[str]:
    out = []
    for s in flow.steps:
        local = (s.config.get("template") or {}).get("local") if s.type == "send_email" else None
        if local and local not in out:
            out.append(local)
    return out


def _planned_at(cmp: dict) -> datetime | None:
    d, t = cmp.get("planned_date"), cmp.get("planned_time")
    if not d:
        return None
    try:
        return datetime.fromisoformat(f"{d}T{t or '09:00'}").replace(tzinfo=TZ)
    except ValueError:
        return None


def _in_quiet_hours(when: datetime) -> bool:
    start, end = load_sender().quiet_hours
    h = when.astimezone(TZ).hour
    return h >= start or h < end if start > end else start <= h < end


def _approval(form, checks: list[GateCheck]) -> Approval:
    return Approval(approved_by=APPROVER if form.get("approve") == "yes" else "",
                    typed_confirmation=form.get("confirm", ""),
                    checklist_passed=all(c.ok for c in checks), approved_at=_now())


def _err(exc: Exception) -> str:
    return str(exc) if isinstance(exc, (ResendError, ValueError)) else f"{type(exc).__name__}: {str(exc)[:160]}"


# ---- routes -----------------------------------------------------------------------------------

def register(app, *, load, current_range):

    def shell(template: str, *, nav_key: str, title: str, crumbs=(), summary: str = "", heading=None, **ctx):
        return render_template(template, p=load(28), days=28, slug=nav_key, title=title, nav_key=nav_key,
                               crumbs=list(crumbs), summary=summary, heading=heading, show_range=False, **ctx)

    EMAIL = ("Email", None)

    def email_crumb():
        return ("Email", url_for("email_home"))

    def get_or_404(kind: str, item_id: str) -> dict:
        try:
            item = store.get(kind, item_id)
        except ValueError:
            abort(404)
        if item is None:
            abort(404)
        return item

    @app.context_processor
    def email_helpers():
        return dict(step_icons=STEP_ICONS, step_names=STEP_NAMES, event_names=EVENT_NAMES, branch_names=BRANCH_NAMES,
                    block_labels=BLOCK_LABELS, email_results=email_results, fmt_stamp=fmt_stamp,
                    load_sender=load_sender, config_domain=config.RESEND_DOMAIN,
                    log_words=lambda e: LOG_WORDS.get(e, e.replace(".", " ").replace("_", " ").capitalize()),
                    short_date=lambda s: (lambda d: f"{d.strftime('%b')} {d.day}")(datetime.fromisoformat(s)) if s else "")

    def fmt_stamp(value: str | None) -> str:
        if not value:
            return ""
        try:
            dt = datetime.fromisoformat(value).astimezone(TZ)
        except ValueError:
            return value
        return f"{dt.strftime('%b')} {dt.day}, {dt.strftime('%H:%M')}"

    def email_results(days: int) -> dict:
        """For the Results page: Resend broadcasts and GA4 visits that came from email links."""
        out = {"broadcasts": [], "broadcasts_error": None, "visits": None, "visits_error": None}
        state = resend_state()
        if state["ready"]:
            try:
                out["broadcasts"] = [{k: b.get(k) for k in ("id", "name", "status", "created_at", "sent_at", "scheduled_at")}
                                     for b in _client().list_broadcasts()]
            except (ResendError, OSError) as exc:
                out["broadcasts_error"] = _err(exc)
        out["visits"], out["visits_error"] = live_google.fetch_email_visits(days)
        out["tests"], out["tests_error"] = recent_tests()
        return out

    # ---- Email home
    @app.get("/email")
    def email_home():
        state = resend_state()
        sender = load_sender()
        stats, stats_error = live_resend.fetch_resend()
        campaigns, flows, designs = store.list_items("campaigns"), store.list_items("automations"), store.list_items("templates")
        ready = [
            GateCheck("Resend connected", state["ready"] and not state["error"],
                      "The API key works." if state["ready"] and not state["error"]
                      else (state["error"] or "Set the RESEND_API_KEY Windows variable.")),
            GateCheck("Sending domain verified", domain_verified(state),
                      f"{config.RESEND_DOMAIN} is verified." if domain_verified(state) else
                      f"{config.RESEND_DOMAIN} is “{(state.get('domain') or {}).get('status', 'missing')}”: the 3 DNS records below go in at SiteGround."),
            GateCheck("Postal address in the footer", bool(sender.mailing_address.strip()),
                      "CASL's postal address is set." if sender.mailing_address.strip()
                      else "CASL needs OpenTin's postal address in every email: add it under Sender and footer."),
            GateCheck("Someone to email", bool(stats and stats.subscribed),
                      f"{stats.subscribed} subscribed contacts in Resend." if stats and stats.subscribed
                      else "No subscribed contacts yet: the store's sign-up form isn't connected to Resend."),
        ]
        tests, tests_error = recent_tests()
        delivered = sum(1 for x in tests if x["event"] == "delivered")
        if presenting_view():
            summary = (f"Connected to Resend. {len(designs)} email designs, {len(flows)} automations and {len(campaigns)} "
                       f"campaign{'s' if len(campaigns) != 1 else ''} drafted, every one checked before it can go out.")
        elif state["ready"]:
            summary = (f"{sum(c.ok for c in ready)} of {len(ready)} things a real send needs are in place. "
                       "Drafts, checks and test sends all work today.")
        else:
            summary = "Resend isn't connected, so drafts and checks work but nothing can be sent."
        return shell("email_home.html", nav_key="email", title="Email home", heading="Email",
                     summary=summary, state=state, sender=sender, ready=ready, stats=stats, stats_error=stats_error,
                     campaigns=campaigns, flows=flows, designs=designs, log=store.read_log(6),
                     tests=tests, tests_error=tests_error, delivered=delivered)

    @app.post("/email/sender")
    def sender_save():
        import json
        current = load_sender()
        fields = ("from_name", "from_email", "reply_to", "legal_name", "mailing_address", "city_line")
        data = {f: (request.form.get(f) or "").strip() for f in fields}
        for f in ("from_email", "reply_to"):
            if data[f] and not looks_like_email(data[f]):
                flash(f"{'From address' if f == 'from_email' else 'Reply-to'} doesn't look like an email address.", "bad")
                return redirect(url_for("email_home") + "#sender")
        if data["from_email"] and not data["from_email"].lower().endswith("@" + config.RESEND_DOMAIN):
            flash(f"The from address must end with @{config.RESEND_DOMAIN}, the domain Resend sends for.", "bad")
            return redirect(url_for("email_home") + "#sender")
        raw = (store.backend.get('settings','sender') or {}) if store.backend is not None else {}
        if store.backend is None:
            try:
                raw = json.loads(SENDER_FILE.read_text(encoding="utf-8-sig")) if SENDER_FILE.exists() else {}
            except (OSError, ValueError):
                raw = {}
        for f in fields:   # a blank box keeps the current value, except the address, which may be cleared
            raw[f] = data[f] if (data[f] or f == "mailing_address") else getattr(current, f)
        save_sender(raw,path=SENDER_FILE if store.backend is None else None)
        store.log("sender.saved", fields=",".join(f for f in fields if data[f]))
        flash("Sender and footer saved. Every email uses them from now on.", "good")
        return redirect(url_for("email_home") + "#sender")

    @app.post("/email/domain/check")
    def domain_check():
        state = resend_state(force=True)
        if not state.get("domain"):
            flash(f"Resend has no domain called {config.RESEND_DOMAIN}.", "bad")
            return redirect(url_for("email_home"))
        try:
            _client().verify_domain(state["domain"]["id"])
            store.log("domain.check_requested", domain=config.RESEND_DOMAIN)
            flash("Asked Resend to check the DNS records again. It can take a few minutes; refresh to see the result.", "good")
        except (ResendError, OSError) as exc:
            flash(f"Resend didn't accept the check: {_err(exc)}", "bad")
        _forget_state()
        return redirect(url_for("email_home") + "#dns")

    # ---- Campaigns
    @app.get("/email/campaigns")
    def campaigns():
        items = store.list_items("campaigns")
        designs = {t["id"]: t for t in store.list_items("templates")}
        rows = []
        for c in items:
            draft = _campaign_draft(c)
            _, blocks, warns = _issues(draft) if draft else ([], 1, 0)
            rows.append({"c": c, "design": designs.get(c.get("template_id")), "blocks": blocks, "warns": warns,
                         "planned": _planned_at(c)})
        summary = (f"{len(items)} campaign draft{'s' if len(items) != 1 else ''}. Nothing goes out until you approve it and type SEND."
                   if items else "One-off emails to a segment. Start one, check it, send yourself a test, then approve.")
        return shell("campaigns.html", nav_key="campaigns", title="Campaigns", crumbs=[email_crumb()], summary=summary,
                     rows=rows)

    def _campaign_form_values(cmp: dict) -> dict:
        f = request.form
        cmp = dict(cmp)
        for k in ("name", "subject", "preheader", "template_id", "segment_id", "planned_date", "planned_time", "goal"):
            if k in f:
                cmp[k] = (f.get(k) or "").strip()
        cmp["name"] = cmp.get("name") or "Untitled campaign"
        cmp["campaign_slug"] = slugify(f.get("campaign_slug") or cmp.get("campaign_slug") or cmp["name"])
        return cmp

    @app.get("/email/campaigns/new")
    def campaign_new():
        designs = store.list_items("templates")
        return shell("campaign.html", nav_key="campaigns", title="New campaign", crumbs=[email_crumb(), ("Campaigns", url_for("campaigns"))],
                     summary="Name it, pick a design and an audience, then save. Nothing is sent from here.",
                     c={"id": "", "name": "", "subject": "", "preheader": "", "template_id": designs[0]["id"] if designs else "",
                        "segment_id": "", "planned_date": "", "planned_time": "09:00", "goal": GOALS[0]},
                     designs=designs, state=resend_state(), draft=None, issues=[], gate=[], goals=GOALS, is_new=True,
                     inboxes=TEST_INBOXES, preview=None, limits=(SUBJECT_SHOWN, PREHEADER_SHOWN))

    @app.post("/email/campaigns/new")
    def campaign_create():
        cmp = _campaign_form_values({"status": "draft"})
        item = store.save("campaigns", cmp)
        store.log("campaign.created", campaign=item["id"])
        flash("Campaign saved as a draft.", "good")
        return redirect(url_for("campaign", item_id=item["id"]))

    @app.get("/email/campaigns/<item_id>")
    def campaign(item_id):
        cmp = get_or_404("campaigns", item_id)
        state = resend_state()
        draft = _campaign_draft(cmp)
        issues = check(draft) if draft else []
        return shell("campaign.html", nav_key="campaigns", title=cmp.get("name") or "Campaign",
                     crumbs=[email_crumb(), ("Campaigns", url_for("campaigns"))],
                     summary=_campaign_status_line(cmp, state), c=cmp, designs=store.list_items("templates"), state=state,
                     draft=draft, issues=issues, gate=campaign_gate(cmp, draft, state), goals=GOALS, is_new=False,
                     inboxes=TEST_INBOXES, preview=render_html(draft, preview=True) if draft else None,
                     limits=(SUBJECT_SHOWN, PREHEADER_SHOWN))

    def _campaign_status_line(cmp: dict, state: dict) -> str:
        status = cmp.get("status", "draft")
        if status == "sent":
            return f"Sent {fmt_stamp(cmp.get('sent_at'))} through Resend."
        if status == "scheduled":
            return f"Scheduled in Resend for {fmt_stamp(cmp.get('scheduled_for'))}."
        if cmp.get("broadcast_id"):
            return "Saved here and in Resend as an unsent draft."
        return "A local draft. Save it to Resend when it's ready; nothing is sent from here without your approval."

    @app.post("/email/campaigns/<item_id>")
    def campaign_action(item_id):
        cmp = get_or_404("campaigns", item_id)
        action = request.form.get("action", "save")
        if cmp.get("status") in ("sent", "scheduled") and action not in ("duplicate",):
            flash("This campaign has already gone to Resend for sending, so it's locked. Duplicate it to change it.", "warn")
            return redirect(url_for("campaign", item_id=item_id))
        if action == "delete":
            store.delete("campaigns", item_id)
            store.log("campaign.deleted_locally", campaign=item_id)
            flash("Local draft deleted." + (" The draft in Resend is still there." if cmp.get("broadcast_id") else ""), "good")
            return redirect(url_for("campaigns"))
        if action == "duplicate":
            copy = {k: v for k, v in cmp.items() if k not in ("id", "broadcast_id", "status", "sent_at", "scheduled_for", "created_at")}
            copy.update(name=(cmp.get("name") or "Campaign") + " (copy)", status="draft")
            new = store.save("campaigns", copy)
            store.log("campaign.duplicated", campaign=new["id"], source=item_id)
            return redirect(url_for("campaign", item_id=new["id"]))
        cmp = store.save("campaigns", _campaign_form_values(cmp))
        draft = _campaign_draft(cmp)
        state = resend_state()
        sender = load_sender()
        if action == "save":
            flash("Saved.", "good")
        elif action == "test":
            inbox = TEST_INBOXES.get(request.form.get("inbox", "delivered"))
            if not draft or not inbox:
                flash("Pick an email design first.", "bad")
            else:
                _send_test(draft, inbox, state, sender, campaign=item_id)
        elif action == "push":
            _push_broadcast(cmp, draft, state, sender)
        elif action == "send":
            _send_campaign(cmp, draft, state)
        return redirect(url_for("campaign", item_id=item_id) + ("#gate" if action == "send" else ""))

    def _send_test(draft: EmailDraft, inbox: str, state: dict, sender: SenderSettings, **ref):
        blocks = [i for i in check(draft) if i.level == "block"]
        if blocks:
            flash(f"Fix {len(blocks)} problem{'s' if len(blocks) > 1 else ''} first: {blocks[0].message}", "bad")
            return
        from_ = sender_from(state, sender) if domain_verified(state) else TEST_FROM
        try:
            sent = _client().send_test(from_, inbox, "[Test] " + draft.subject, render_html(draft), render_text(draft))
        except (ResendError, OSError) as exc:
            flash(f"Resend refused the test: {_err(exc)}", "bad")
            return
        store.log("test.sent", inbox=inbox.split("@")[0], resend_id=sent.get("id"), **ref)
        _tests.update(at=0.0, value=None)   # show it in the Test emails list straight away
        note = "" if domain_verified(state) else " It came from Resend's own test sender because updates.opentin.ca isn't verified yet."
        flash(f"Test sent to Resend's {inbox.split('@')[0]} test inbox (no real person gets it). "
              f"Check it under Emails in Resend.{note}", "good")

    def _push_broadcast(cmp: dict, draft: EmailDraft | None, state: dict, sender: SenderSettings):
        if not draft:
            flash("Pick an email design first.", "bad")
            return
        if not cmp.get("segment_id"):
            flash("Pick an audience (a Resend segment) first: Resend drafts need one.", "bad")
            return
        fields = dict(from_=sender_from(state, sender), subject=draft.subject, html=render_html(draft),
                      text=render_text(draft), name=cmp.get("name"))
        try:
            client = _client()
            if cmp.get("broadcast_id"):
                client.update_broadcast(cmp["broadcast_id"], segment_id=cmp["segment_id"], reply_to=sender.reply_to, **fields)
            else:
                made = client.create_broadcast(cmp["segment_id"], reply_to=sender.reply_to, **fields)
                cmp["broadcast_id"] = made.get("id")
        except (ResendError, OSError) as exc:
            flash(f"Resend didn't take the draft: {_err(exc)}", "bad")
            return
        store.save("campaigns", cmp)
        store.log("campaign.saved_to_resend", campaign=cmp["id"], broadcast=cmp.get("broadcast_id"))
        flash("Saved to Resend as an unsent draft broadcast.", "good")

    def _send_campaign(cmp: dict, draft: EmailDraft | None, state: dict):
        gate = campaign_gate(cmp, draft, resend_state(force=True))
        approval = _approval(request.form, gate)
        if not approval.is_valid():
            missing = [c.label for c in gate if not c.ok]
            flash("Not sent. " + ("Still open: " + ", ".join(missing) + "." if missing else
                                  "Tick Approve and type SEND exactly to send."), "bad")
            store.log("campaign.send_refused", campaign=cmp["id"], open_checks=len(missing))
            return
        planned = _planned_at(cmp)
        when = planned.isoformat() if planned and planned > _now() + timedelta(minutes=5) else None
        try:
            _client().send_broadcast(cmp["broadcast_id"], approval, scheduled_at=when)
        except (ResendError, OSError) as exc:
            flash(f"Resend refused the send: {_err(exc)}", "bad")
            store.log("campaign.send_failed", campaign=cmp["id"], error=_err(exc)[:120])
            return
        cmp.update(status="scheduled" if when else "sent", sent_at=None if when else _now().isoformat(),
                   scheduled_for=when, approved_by=APPROVER)
        store.save("campaigns", cmp)
        store.log("campaign.sent" if not when else "campaign.scheduled", campaign=cmp["id"], approved_by=APPROVER,
                  broadcast=cmp["broadcast_id"])
        flash("Approved and handed to Resend." + (f" It goes out {fmt_stamp(when)}." if when else " It's sending now."), "good")

    # ---- Email designs
    @app.get("/email/designs")
    def templates():
        items = store.list_items("templates")
        rows = []
        for t in items:
            _, blocks, warns = _issues(_template_draft(t))
            rows.append({"t": t, "blocks": blocks, "warns": warns})
        summary = (f"{len(items)} design{'s' if len(items) != 1 else ''}, built from blocks and OpenTin's own products. "
                   "Every one ends with the sender, postal address and unsubscribe footer."
                   if items else "Emails built from blocks and OpenTin's own products, checked before they can be sent.")
        return shell("designs.html", nav_key="templates", title="Email designs", crumbs=[email_crumb()], summary=summary,
                     rows=rows, starters=[(k, STARTER_NOTES[k]) for k in STARTER_DESIGNS])

    @app.get("/email/designs/new")
    def template_new():
        return redirect(url_for("templates") + "#new")

    @app.post("/email/designs/new")
    def template_create():
        starter = request.form.get("starter") or None
        if starter and starter not in STARTER_DESIGNS:
            abort(400)
        item = _new_design(starter)
        return redirect(url_for("template", item_id=item["id"]))

    @app.get("/email/designs/<item_id>")
    def template(item_id):
        item = get_or_404("templates", item_id)
        draft = _template_draft(item)
        issues = check(draft)
        state = resend_state()
        products = load_products()
        return shell("design.html", nav_key="templates", title=item.get("name") or "Email design",
                     crumbs=[email_crumb(), ("Email designs", url_for("templates"))],
                     summary=("Saved here and in Resend." if item.get("resend_id") else
                              "A local design. Edit the blocks on the left; the preview and checks update when you save."),
                     t=item, draft=draft, issues=issues, preview=render_html(draft, preview=True), products=products,
                     state=state, inboxes=TEST_INBOXES, block_kinds=BLOCK_KINDS, view=request.args.get("view", "desktop"),
                     limits=(SUBJECT_SHOWN, PREHEADER_SHOWN), used_by=_design_used_by(item_id))

    def _design_used_by(item_id: str) -> list[str]:
        names = [c.get("name") or c["id"] for c in store.list_items("campaigns") if c.get("template_id") == item_id]
        names += [f.name for f in _flows() if item_id in _locals_used(f)]
        return names

    def _parse_blocks(form) -> list[Block]:
        blocks = []
        for i in range(min(int(form.get("block_count") or 0), 60)):
            kind = form.get(f"b{i}-kind")
            if kind not in BLOCK_DEFAULTS:
                continue
            data: dict = {}
            for key, default in BLOCK_DEFAULTS[kind].items():
                if key == "ids":
                    data["ids"] = [x for x in form.getlist(f"b{i}-ids") if x][:12]
                elif isinstance(default, int):
                    raw = form.get(f"b{i}-{key}") or str(default)
                    data[key] = int(raw) if raw.isdigit() else default
                else:
                    data[key] = (form.get(f"b{i}-{key}") or "").strip()
            blocks.append(Block(kind, data))
        return blocks

    @app.post("/email/designs/<item_id>")
    def template_action(item_id):
        item = get_or_404("templates", item_id)
        action = request.form.get("action", "save")
        if action == "delete":
            used = _design_used_by(item_id)
            if used:
                flash("This design is used by " + ", ".join(used) + ". Pick another design there first.", "bad")
                return redirect(url_for("template", item_id=item_id))
            store.delete("templates", item_id)
            store.log("design.deleted_locally", design=item_id)
            flash("Local design deleted." + (" Its copy in Resend is still there." if item.get("resend_id") else ""), "good")
            return redirect(url_for("templates"))
        draft = _template_draft(item)
        f = request.form
        if "block_count" in f:   # the editor form; the small test form sends only the inbox
            draft.name = (f.get("name") or draft.name or "Untitled design").strip()
            draft.subject = (f.get("subject") or "").strip()
            draft.preheader = (f.get("preheader") or "").strip()
            draft.campaign_slug = slugify(f.get("campaign_slug") or draft.campaign_slug or draft.name)
            draft.blocks = _parse_blocks(f)
        anchor = ""
        verb, _, arg = action.partition(":")
        if verb == "add" and arg in BLOCK_DEFAULTS:
            draft.blocks.append(Block(arg, {k: (list(v) if isinstance(v, list) else v) for k, v in BLOCK_DEFAULTS[arg].items()}))
            anchor = f"#block-{len(draft.blocks) - 1}"
        elif verb in ("up", "down", "remove") and arg.isdigit() and int(arg) < len(draft.blocks):
            i = int(arg)
            if verb == "remove":
                draft.blocks.pop(i)
            else:
                j = i - 1 if verb == "up" else i + 1
                if 0 <= j < len(draft.blocks):
                    draft.blocks[i], draft.blocks[j] = draft.blocks[j], draft.blocks[i]
                    anchor = f"#block-{j}"
        if action == "duplicate":
            draft.id = store.new_id("tpl")
            draft.name += " (copy)"
            new = _save_design(draft, origin=f"copy:{item_id}", resend_id=None)
            store.log("design.duplicated", design=new["id"], source=item_id)
            return redirect(url_for("template", item_id=new["id"]))
        item = _save_design(draft, origin=item.get("origin"), resend_id=item.get("resend_id"))
        state = resend_state()
        if action == "test":
            inbox = TEST_INBOXES.get(f.get("inbox", "delivered"))
            if inbox:
                _send_test(draft, inbox, state, load_sender(), design=item_id)
        elif action == "push":
            _push_template(item, draft, state)
        elif verb == "save":
            flash("Saved." + (" The copy in Resend is now older: use Save to Resend to update it." if item.get("resend_id") else ""), "good")
        view = f.get("view")
        return redirect(url_for("template", item_id=item_id, **({"view": view} if view == "phone" else {})) + anchor)

    def _push_template(item: dict, draft: EmailDraft, state: dict) -> bool:
        blocks = [i for i in check(draft) if i.level == "block"]
        if blocks:
            flash(f"Fix {len(blocks)} problem{'s' if len(blocks) > 1 else ''} first: {blocks[0].message}", "bad")
            return False
        sender = load_sender()
        try:
            client = _client()
            if item.get("resend_id"):
                client.update_template(item["resend_id"], name=draft.name, subject=draft.subject,
                                       html=render_html(draft), text=render_text(draft))
            else:
                made = client.create_template(draft.name, draft.subject, render_html(draft), render_text(draft),
                                              from_=sender_from(state, sender))
                item["resend_id"] = made.get("id")
                store.save("templates", item)
        except (ResendError, OSError) as exc:
            flash(f"Resend didn't take the design: {_err(exc)}", "bad")
            return False
        store.log("design.saved_to_resend", design=item["id"], resend_template=item.get("resend_id"))
        flash(f"“{draft.name}” saved to Resend as a template draft.", "good")
        return True

    # ---- Automations
    @app.get("/email/automations")
    def automations():
        flows = _flows()
        designs = {t["id"]: t for t in store.list_items("templates")}
        tmap = _design_map()
        rows = []
        for fl in flows:
            issues = auto.lint(fl, template_map=tmap)
            rows.append({"f": fl, "blocks": sum(i.level == "block" for i in issues), "warns": sum(i.level == "warn" for i in issues),
                         "emails": sum(s.type == "send_email" for s in fl.steps), "steps": _ordered_steps(fl),
                         "trigger": next((s.config.get("event_name") for s in fl.steps if s.type == "trigger"), None)})
        summary = ("Designing is safe: automations are saved here and in Resend switched off. "
                   "One only runs after you approve it and type SEND.")
        return shell("automations.html", nav_key="automations", title="Automations", crumbs=[email_crumb()],
                     summary=summary, rows=rows, recipes=[(k, auto.PRESETS[k]().name, note, needs) for k, note, needs in RECIPES],
                     designs=designs)

    @app.post("/email/automations/new")
    def automation_create():
        key = request.form.get("recipe")
        if key not in auto.PRESETS:
            abort(400)
        flow = auto.PRESETS[key](store.new_id("auto"))
        made: dict[str, str] = {}
        for step in flow.steps:
            tpl = step.config.get("template") if step.type == "send_email" else None
            local = (tpl or {}).get("local")
            if local and local in STARTER_DESIGNS:
                if local not in made:
                    made[local] = _new_design(local)["id"]
                step.config = {"template": {"local": made[local]}}
        item = _flow_saved(flow)
        store.log("automation.created", automation=item["id"], recipe=key, designs=len(made))
        flash(f"“{flow.name}” created as a draft, with {len(made)} email design{'s' if len(made) != 1 else ''} to edit.", "good")
        return redirect(url_for("automation", item_id=item["id"]))

    @app.get("/email/automations/<item_id>")
    def automation(item_id):
        flow = auto.flow_from_dict(get_or_404("automations", item_id))
        designs = {t["id"]: t for t in store.list_items("templates")}
        tmap = _design_map()
        issues = auto.lint(flow, template_map=tmap)
        state = resend_state()
        trail = None
        if request.args.get("test"):
            events = {e: request.args.get(f"ev:{e}") == "1" for e in auto.events_used(flow)[1:]}
            props = {k[5:]: v for k, v in request.args.items() if k.startswith("prop:")}
            trail = auto.simulate(flow, events=events, contact={"properties": props})
            fields = {s.key: s.config.get("field") for s in flow.steps if s.type == "condition"}
            for r in trail:   # plain words: design names instead of ids, questions instead of field paths
                r["detail"] = re.sub(r"\(template local '([^']+)'\)",
                                     lambda m: f"(design “{designs[m.group(1)]['name']}”)" if m.group(1) in designs else "(an email design)",
                                     r.get("detail") or "")
                field = fields.get(r.get("key"))
                if field in FIELD_PLAIN and r.get("branch") in ("yes", "no"):
                    yes, no = FIELD_PLAIN[field]
                    r["detail"] = f"Yes: {yes}." if r["branch"] == "yes" else f"No: {no}."
        props_needed = sorted({s.config.get("field", "")[len("contact.properties."):] for s in flow.steps
                               if s.type == "condition" and str(s.config.get("field", "")).startswith("contact.properties.")})
        by_step = {}
        for i in issues:
            by_step.setdefault(i.step_key, []).append(i)
        out_conns: dict[str, list] = {}
        for c in flow.connections:
            out_conns.setdefault(c.from_key, []).append(c)
        labels = {s.key: (s.label or STEP_NAMES.get(s.type, s.key)) for s in flow.steps}
        sender = load_sender()
        return shell("automation.html", nav_key="automations", title=flow.name, crumbs=[email_crumb(), ("Automations", url_for("automations"))],
                     summary=flow.description, flow=flow, steps=_ordered_steps(flow), issues=issues, by_step=by_step,
                     out_conns=out_conns, labels=labels, designs=designs, state=state, trail=trail,
                     path_keys={r["key"] for r in trail or [] if r.get("key")}, step_sub=lambda s: _step_sub(s, designs),
                     wait_events=auto.events_used(flow)[1:], props_needed=props_needed, events=list(auto.EVENTS),
                     operators=auto.OPERATORS, addable=ADDABLE_STEPS, gate=automation_gate(flow, issues, state, designs),
                     tree=flow_tree(flow), palette=PALETTE, condition_presets=CONDITION_PRESETS, field_plain=FIELD_PLAIN,
                     sender=sender, end_key=auto.END)

    def _apply_step_fields(flow: auto.Flow, form) -> None:
        for s in flow.steps:
            pre = f"s:{s.key}:"
            if pre + "label" in form:
                s.label = form.get(pre + "label", "").strip()[:80]
            c = dict(s.config)
            if s.type in ("trigger", "wait_for_event") and pre + "event" in form:
                c["event_name"] = form.get(pre + "event", "").strip()
            if s.type == "delay" and pre + "duration" in form:
                c["duration"] = form.get(pre + "duration", "").strip()
            if s.type == "wait_for_event" and pre + "timeout" in form:
                c["timeout"] = form.get(pre + "timeout", "").strip()
            if s.type == "condition" and form.get(pre + "preset") in CONDITION_PRESETS:
                label, rule = CONDITION_PRESETS[form.get(pre + "preset")]
                s.config = dict(rule)
                if not form.get(pre + "label") or form.get(pre + "label") == s.label:
                    s.label = label + "?"
                continue
            if s.type == "contact_update" and pre + "prop" in form:
                name = re.sub(r"[^A-Za-z0-9_]", "_", form.get(pre + "prop", "").strip())[:40]
                c = {"properties": {name: form.get(pre + "propval", "").strip()[:80]}} if name else {}
            if s.type == "condition" and c.get("type") == "rule" and pre + "field" in form:
                c["field"] = form.get(pre + "field", "").strip()
                c["operator"] = form.get(pre + "operator", "eq")
                if c["operator"] in auto.NO_VALUE_OPERATORS:
                    c.pop("value", None)
                else:
                    c["value"] = form.get(pre + "value", "").strip()
            if s.type == "send_email" and pre + "design" in form:
                c["template"] = {"local": form.get(pre + "design", "")}
            if s.type == "add_to_segment" and pre + "segment" in form:
                c["segment"] = {"local": form.get(pre + "segment", "").strip()}
            s.config = c

    @app.post("/email/automations/<item_id>")
    def automation_action(item_id):
        raw = get_or_404("automations", item_id)
        flow = auto.flow_from_dict(raw)
        action = request.form.get("action", "save")
        verb, _, arg = action.partition(":")
        if action == "delete":
            store.delete("automations", item_id)
            store.log("automation.deleted_locally", automation=item_id)
            flash("Local draft deleted." + (" Its disabled copy in Resend is still there." if flow.resend_id else ""), "good")
            return redirect(url_for("automations"))
        if flow.status == "enabled" and action != "save_name":
            flash("This automation is switched on in Resend, so it's locked here.", "warn")
            return redirect(url_for("automation", item_id=item_id))
        flow.name = (request.form.get("name") or flow.name).strip()[:80]
        _apply_step_fields(flow, request.form)
        anchor = ""
        if verb == "add":
            parts = arg.split(":")
            new_key = insert_step(flow, parts[1] if len(parts) > 1 else "", parts[0], parts[2] if len(parts) > 2 else None)
            if new_key:
                anchor = f"#step-{new_key}"
                flash(f"{STEP_NAMES.get(parts[0], 'Step')} added. Open it to set it up.", "good")
            else:
                flash("That block can't go there. Drop it on a + inside one of the branches.", "warn")
        elif verb == "remove":
            if remove_step(flow, arg):
                flash("Step removed.", "good")
            else:
                flash("That step starts the flow or still has two live branches. Empty one branch first.", "warn")
        if flow.status == "synced" and verb in ("add", "remove", "save"):
            flow.status = "draft"   # changed since the last sync
        _flow_saved(flow)
        if verb == "save":
            flash("Saved.", "good")
        elif verb == "sync":
            _sync_flow(flow)
        elif verb == "enable":
            _enable_flow(flow)
        return redirect(url_for("automation", item_id=item_id) + anchor)

    def _sync_flow(flow: auto.Flow) -> None:
        state = resend_state()
        designs = {t["id"]: t for t in store.list_items("templates")}
        for local in _locals_used(flow):
            if local in designs and not designs[local].get("resend_id"):
                if not _push_template(designs[local], _template_draft(designs[local]), state):
                    return
        segment_ids = {s["name"].lower(): s["id"] for s in state["segments"]}
        seg_map = {}
        for s in flow.steps:
            local = (s.config.get("segment") or {}).get("local") if s.type == "add_to_segment" else None
            if local:
                if local.lower() not in segment_ids:
                    flash(f"Resend has no segment called “{local}”. Create it on Audience, then sync again.", "bad")
                    return
                seg_map[local] = segment_ids[local.lower()]
        try:
            client = _client()
            fresh = {t["id"]: t for t in store.list_items("templates")}
            for local in _locals_used(flow):   # Resend only lets automations use published templates (sends nothing)
                if local in fresh and fresh[local].get("resend_id"):
                    client.publish_template(fresh[local]["resend_id"])
                    store.save("templates", {**fresh[local], "published_at": _now().isoformat()})
            synced = auto.sync_to_resend(client, flow, _template_map(), seg_map)
        except (ResendError, ValueError, OSError) as exc:
            flash(f"Not synced: {_err(exc)}", "bad")
            return
        _flow_saved(synced)
        store.log("automation.synced", automation=flow.id, resend_automation=synced.resend_id)
        flash("Synced to Resend, switched off. It can't run until you approve it below.", "good")

    def _enable_flow(flow: auto.Flow) -> None:
        state = resend_state(force=True)
        designs = {t["id"]: t for t in store.list_items("templates")}
        issues = auto.lint(flow, template_map=_design_map())
        gate = automation_gate(flow, issues, state, designs)
        approval = _approval(request.form, gate)
        if not approval.is_valid():
            missing = [c.label for c in gate if not c.ok]
            flash("Not switched on. " + ("Still open: " + ", ".join(missing) + "." if missing else
                                         "Tick Approve and type SEND exactly."), "bad")
            store.log("automation.enable_refused", automation=flow.id, open_checks=len(missing))
            return
        try:
            client = _client()
            for local in _locals_used(flow):
                client.publish_template(designs[local]["resend_id"])
            client.enable_automation(flow.resend_id, approval)
        except (ResendError, OSError, KeyError) as exc:
            flash(f"Resend refused: {_err(exc)}", "bad")
            store.log("automation.enable_failed", automation=flow.id, error=_err(exc)[:120])
            return
        flow.status = "enabled"
        _flow_saved(flow, approved_by=APPROVER, enabled_at=_now().isoformat())
        store.log("automation.enabled", automation=flow.id, approved_by=APPROVER)
        flash("Approved and switched on in Resend. It runs whenever Resend receives its trigger event.", "good")

    # ---- Audience
    @app.get("/email/audience")
    def audience():
        state = resend_state()
        stats, stats_error = live_resend.fetch_resend()
        if not state["ready"]:
            summary = "Resend isn't connected, so there's no audience to show."
        elif stats:
            summary = (f"{stats.subscribed} subscribed and {stats.unsubscribed} unsubscribed contacts in Resend, "
                       f"in {len(state['segments'])} segment{'s' if len(state['segments']) != 1 else ''}. Counts only: no addresses are shown here.")
        else:
            summary = "Contacts and segments in Resend, as counts only."
        return shell("audience.html", nav_key="audience", title="Audience", crumbs=[email_crumb()], summary=summary,
                     state=state, stats=stats, stats_error=stats_error)

    @app.post("/email/audience/segments")
    def segment_create():
        name = (request.form.get("name") or "").strip()[:60]
        if not name:
            flash("Give the segment a name.", "bad")
            return redirect(url_for("audience"))
        try:
            made = _client().create_segment(name)
        except (ResendError, ValueError, OSError) as exc:
            flash(f"Resend didn't create it: {_err(exc)}", "bad")
            return redirect(url_for("audience"))
        _forget_state()
        store.log("segment.created", segment=made.get("id"), name=name)
        flash(f"Segment “{name}” created in Resend. It's empty until contacts are added to it.", "good")
        return redirect(url_for("audience"))

    # ---- Activity
    @app.get("/email/activity")
    def activity():
        entries = store.read_log(200)
        return shell("activity.html", nav_key="activity", title="Activity", crumbs=[("Workspace", None)],
                     summary="Everything the workspace did: drafts, syncs, tests and sends, newest first. No email addresses are kept.",
                     entries=entries)
