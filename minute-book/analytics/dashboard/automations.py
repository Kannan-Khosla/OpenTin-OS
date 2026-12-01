"""Design, check and dry-run email automations locally, then convert them to Resend's API shape.

A Resend automation is a graph: one `trigger` step (a custom event), then steps joined by
connections. Branching steps have typed connections: a condition goes on `condition_met` /
`condition_not_met`, a wait-for-event with a timeout goes on `event_received` / `timeout`
(https://resend.com/docs/dashboard/automations/connections). Locally those are the branches
"yes" / "no" and "received" / "timeout"; everything else uses the default connection.

Why a local model at all: Resend only runs an automation once it's enabled, and an enabled
automation can't be edited. So the dashboard checks a flow (`lint`), walks it with made-up
answers (`simulate`, which never sends anything) and only then syncs it as a disabled draft.

Local placeholders: a send_email step stores {"template": {"local": "welcome"}} until the
"welcome" template exists in Resend; add_to_segment stores {"segment": {"local": "lapsed"}}.
`to_resend` swaps them for real ids and refuses to guess when one is missing.

A connection to END marks a deliberate end (e.g. "ordered? yes: stop"); it isn't sent to Resend.
"""
from __future__ import annotations

import copy
import re
import secrets
from collections import Counter
from dataclasses import dataclass, field, replace
from typing import Any

STEP_TYPES = ("trigger", "condition", "delay", "wait_for_event", "send_email", "add_to_segment",
              "contact_update", "contact_delete")
END = "end"                          # reserved: a branch that ends the run on purpose
BRANCHES = {"condition": ("yes", "no"), "wait_for_event": ("received", "timeout")}
RESEND_CONNECTION_TYPE = {None: "default", "yes": "condition_met", "no": "condition_not_met",
                          "received": "event_received", "timeout": "timeout"}
_BRANCH_ALIASES = {None: None, "": None, "default": None,
                   "yes": "yes", "condition_met": "yes", "no": "no", "condition_not_met": "no",
                   "received": "received", "event_received": "received", "timeout": "timeout"}
OPERATORS = ("eq", "neq", "gt", "gte", "lt", "lte", "contains", "starts_with", "ends_with", "exists",
             "is_empty")
NO_VALUE_OPERATORS = {"exists", "is_empty"}
FIELD_NAMESPACES = ("event.", "contact.", "wait_events.")
MAX_WAIT_HOURS = 30 * 24             # Resend: delays and wait timeouts max out at 30 days
QUIET_SHARE = 0.25                   # warn when over a quarter of daytime triggers land in quiet hours
MAX_PATHS = 1000                     # flows are small; this only guards against a runaway graph

# The custom events the presets use, with the payload schema to create in Resend when syncing.
# order.placed must carry order_id: the abandoned-cart condition checks it arrived.
EVENTS: dict[str, dict[str, str] | None] = {
    "contact.subscribed": None,
    "cart.abandoned": None,
    "order.placed": {"order_id": "string"},
    "customer.lapsed": None,
}


# ---------------------------------------------------------------- the model

@dataclass
class Step:
    key: str
    type: str
    config: dict
    label: str = ""


@dataclass(frozen=True)
class Connection:
    from_key: str
    to_key: str                      # a step key, or END
    branch: str | None = None        # None = default; "yes"/"no" (condition); "received"/"timeout" (wait)


@dataclass
class Flow:
    id: str
    name: str
    description: str
    steps: list[Step]
    connections: list[Connection]
    status: str = "draft"            # local status: draft -> synced (Resend copy is always disabled)
    resend_id: str | None = None


@dataclass(frozen=True)
class Issue:
    level: str                       # "block" (can't sync) or "warn" (can sync, but look again)
    code: str
    message: str
    step_key: str | None = None


def _new_id() -> str:
    return f"auto_{secrets.token_hex(4)}"


def _norm_branch(branch: object) -> object:
    """Accept local names or Resend's connection types; unknown values pass through for lint to flag."""
    key = branch.strip().lower() if isinstance(branch, str) else branch
    return _BRANCH_ALIASES.get(key, branch)


_DURATION = re.compile(r"^\s*(\d+(?:\.\d+)?)\s*(minutes?|mins?|hours?|hrs?|days?|weeks?)\s*$", re.IGNORECASE)
_UNIT_HOURS = {"minute": 1 / 60, "min": 1 / 60, "hour": 1.0, "hr": 1.0, "day": 24.0, "week": 168.0}


def parse_duration(text: object) -> float | None:
    """'1 hour' -> 1.0, '3 days' -> 72.0, '30 minutes' -> 0.5 (hours). None if it isn't one."""
    match = _DURATION.match(text) if isinstance(text, str) else None
    if not match:
        return None
    unit = match.group(2).lower()
    unit = unit[:-1] if unit.endswith("s") else unit
    return float(match.group(1)) * _UNIT_HOURS[unit]


# ---------------------------------------------------------------- presets (OpenTin)

def _send(key: str, label: str, placeholder: str) -> Step:
    return Step(key, "send_email", {"template": {"local": placeholder}}, label)


def welcome(flow_id: str | None = None) -> Flow:
    return Flow(
        id=flow_id or _new_id(), name="Welcome series",
        description="New subscriber: a welcome email now, best sellers three days later.",
        steps=[Step("start", "trigger", {"event_name": "contact.subscribed"}, "Someone subscribes"),
               _send("welcome_email", "Welcome", "welcome"),
               Step("wait_3_days", "delay", {"duration": "3 days"}, "Wait 3 days"),
               _send("best_sellers", "Best sellers", "restock")],
        connections=[Connection("start", "welcome_email"), Connection("welcome_email", "wait_3_days"),
                     Connection("wait_3_days", "best_sellers")])


def abandoned_cart(flow_id: str | None = None) -> Flow:
    # 1 hour + up to 23 hours = the reminder lands a day after the cart, at the same time of day.
    # Both outcomes of the wait go to the condition, so "no order" is decided in one place.
    return Flow(
        id=flow_id or _new_id(), name="Abandoned cart",
        description="Cart left behind: wait for an order for a day; if none came, one reminder. "
                    "order.placed must include order_id.",
        steps=[Step("start", "trigger", {"event_name": "cart.abandoned"}, "Cart abandoned"),
               Step("wait_1_hour", "delay", {"duration": "1 hour"}, "Wait 1 hour"),
               Step("wait_for_order", "wait_for_event", {"event_name": "order.placed", "timeout": "23 hours"},
                    "Wait up to 23 hours for an order"),
               Step("ordered", "condition", {"type": "rule", "field": "wait_events.order.placed.order_id",
                                             "operator": "exists"}, "Ordered?"),
               _send("reminder", "You left something", "abandoned_cart")],
        connections=[Connection("start", "wait_1_hour"), Connection("wait_1_hour", "wait_for_order"),
                     Connection("wait_for_order", "ordered", "received"),
                     Connection("wait_for_order", "ordered", "timeout"),
                     Connection("ordered", END, "yes"), Connection("ordered", "reminder", "no")])


def post_purchase(flow_id: str | None = None) -> Flow:
    return Flow(
        id=flow_id or _new_id(), name="Post-purchase check-in",
        description="Two days after an order, ask how it went.",
        steps=[Step("start", "trigger", {"event_name": "order.placed"}, "Order placed"),
               Step("wait_2_days", "delay", {"duration": "2 days"}, "Wait 2 days"),
               _send("check_in", "How's your order?", "post_purchase")],
        connections=[Connection("start", "wait_2_days"), Connection("wait_2_days", "check_in")])


def win_back(flow_id: str | None = None) -> Flow:
    # Resend conditions can read event.*, contact.* and wait_events.*, not email clicks, and click
    # tracking is off on updates.opentin.ca. So "clicked?" reads a contact property the store sets
    # when someone comes back through the email's link. [NEEDS DECISION: who sets it, and how]
    return Flow(
        id=flow_id or _new_id(), name="Win-back",
        description="Lapsed customer: one email; if they haven't come back through it a week later, "
                    "move them to the 'lapsed' segment. Needs the contact property win_back_clicked.",
        steps=[Step("start", "trigger", {"event_name": "customer.lapsed"}, "Customer lapsed"),
               _send("win_back_email", "It's been a while", "win_back"),
               Step("wait_7_days", "delay", {"duration": "7 days"}, "Wait 7 days"),
               Step("clicked", "condition", {"type": "rule", "field": "contact.properties.win_back_clicked",
                                             "operator": "eq", "value": "yes"}, "Clicked?"),
               Step("add_lapsed", "add_to_segment", {"segment": {"local": "lapsed"}}, "Add to 'lapsed'")],
        connections=[Connection("start", "win_back_email"), Connection("win_back_email", "wait_7_days"),
                     Connection("wait_7_days", "clicked"), Connection("clicked", END, "yes"),
                     Connection("clicked", "add_lapsed", "no")])


PRESETS = {"welcome": welcome, "abandoned_cart": abandoned_cart, "post_purchase": post_purchase,
           "win_back": win_back}


def events_used(flow: Flow) -> list[str]:
    """Event names the flow listens for (trigger + waits), in order, without repeats."""
    names: list[str] = []
    for step in flow.steps:
        name = step.config.get("event_name") if step.type in ("trigger", "wait_for_event") else None
        if isinstance(name, str) and name and name not in names:
            names.append(name)
    return names


def templates_used(flow: Flow) -> list[str]:
    """Local template placeholders the flow still needs mapped to Resend templates."""
    out: list[str] = []
    for step in flow.steps:
        local = (step.config.get("template") or {}).get("local") if step.type == "send_email" else None
        if local and not (step.config.get("template") or {}).get("id") and local not in out:
            out.append(local)
    return out


# ---------------------------------------------------------------- lint

def _rule_errors(rule: object, *, allow_wait_events: bool = True) -> list[str]:
    """Problems with a condition / filter rule, in Resend's shape (type rule|and|or)."""
    if not isinstance(rule, dict):
        return ["the rule isn't an object"]
    kind = rule.get("type")
    if kind in ("and", "or"):
        rules = rule.get("rules")
        if not isinstance(rules, list) or not rules:
            return [f"an '{kind}' group needs at least one rule"]
        return [e for r in rules for e in _rule_errors(r, allow_wait_events=allow_wait_events)]
    if kind != "rule":
        return ["type must be 'rule', 'and' or 'or'"]
    errors = []
    name = rule.get("field")
    spaces = FIELD_NAMESPACES if allow_wait_events else FIELD_NAMESPACES[:2]
    if not isinstance(name, str) or not name.startswith(spaces) or name.endswith("."):
        errors.append(f"field must start with {' / '.join(spaces)}")
    if rule.get("operator") not in OPERATORS:
        errors.append(f"operator must be one of {', '.join(OPERATORS)}")
    elif rule.get("operator") not in NO_VALUE_OPERATORS and "value" not in rule:
        errors.append(f"operator '{rule['operator']}' needs a value")
    return errors


def _template_ok(step: Step, template_map: dict[str, str] | None) -> str | None:
    """None when the email has a template; otherwise why not."""
    tpl = step.config.get("template")
    if not isinstance(tpl, dict):
        return "has no template"
    if isinstance(tpl.get("id"), str) and tpl["id"].strip():
        return None
    local = tpl.get("local")
    if isinstance(local, str) and local and (template_map or {}).get(local):
        return None
    if isinstance(local, str) and local:
        return f"uses the local template '{local}', which isn't linked to a Resend template yet"
    return "has no template"


def _config_issues(step: Step, template_map: dict[str, str] | None) -> list[Issue]:
    cfg, key, name = step.config if isinstance(step.config, dict) else {}, step.key, step.label or step.key
    found: list[Issue] = []

    def block(code: str, message: str) -> None:
        found.append(Issue("block", code, f"'{name}' {message}", key))

    if step.type in ("trigger", "wait_for_event"):
        event = cfg.get("event_name")
        if not isinstance(event, str) or not event.strip():
            block("bad_config", "needs an event name")
        elif event.startswith("resend:"):
            block("bad_config", "uses a 'resend:' event name, which Resend reserves")
    if step.type == "delay":
        hours = parse_duration(cfg.get("duration"))
        if hours is None:
            block("bad_config", "needs a duration like '1 hour' or '3 days'")
        elif not 0 < hours <= MAX_WAIT_HOURS:
            block("bad_config", "has a delay over Resend's 30-day maximum (or zero)")
    if step.type == "wait_for_event":
        if cfg.get("timeout") is None:
            found.append(Issue("warn", "no_timeout", f"'{name}' has no timeout, so a contact can wait forever", key))
        else:
            hours = parse_duration(cfg.get("timeout"))
            if hours is None:
                block("bad_config", "needs a timeout like '23 hours' or '3 days'")
            elif not 0 < hours <= MAX_WAIT_HOURS:
                block("bad_config", "has a timeout over Resend's 30-day maximum (or zero)")
        if cfg.get("filter_rule") is not None:
            for error in _rule_errors(cfg["filter_rule"], allow_wait_events=False):
                block("bad_config", f"filter rule: {error}")
    if step.type == "condition":
        for error in _rule_errors(cfg):
            block("bad_config", f"condition: {error}")
    if step.type == "send_email":
        why = _template_ok(step, template_map)
        if why:
            block("missing_template", why)
    if step.type == "add_to_segment":
        local = (cfg.get("segment") or {}).get("local") if isinstance(cfg.get("segment"), dict) else None
        if not (isinstance(cfg.get("segment_id"), str) and cfg["segment_id"].strip()) and not local:
            block("bad_config", "needs a segment")
    if step.type == "contact_update" and not ({"first_name", "last_name", "unsubscribed", "properties"} & set(cfg)):
        block("bad_config", "doesn't update any field")
    if step.type == "contact_delete":
        found.append(Issue("warn", "deletes_contact", f"'{name}' deletes the contact from Resend for good", key))
    return found


def _find_cycle(keys: set[str], out: dict[str, list[Connection]]) -> list[str] | None:
    """One loop in the graph as [a, b, ..., a], or None."""
    color = {k: 0 for k in keys}           # 0 new, 1 on the current path, 2 done
    path: list[str] = []

    def visit(k: str) -> list[str] | None:
        color[k] = 1
        path.append(k)
        for c in out.get(k, []):
            nxt = c.to_key
            if nxt not in color:
                continue
            if color[nxt] == 1:
                return path[path.index(nxt):] + [nxt]
            if color[nxt] == 0 and (loop := visit(nxt)):
                return loop
        path.pop()
        color[k] = 2
        return None

    for k in sorted(keys):
        if color[k] == 0 and (loop := visit(k)):
            return loop
    return None


def _quiet_share(shift_hours: float, quiet_hours: tuple[int, int]) -> float:
    """Of triggers at daytime hours (outside quiet hours), the share whose email lands inside them."""
    start, end = quiet_hours
    if start == end:
        return 0.0

    def quiet(h: float) -> bool:
        h %= 24
        return (h >= start or h < end) if start > end else (start <= h < end)

    day = [t / 4 for t in range(96) if not quiet(t / 4)]       # every 15 minutes
    return sum(quiet(t + shift_hours) for t in day) / len(day) if day else 0.0


def _walk_paths(steps: dict[str, Step], out: dict[str, list[Connection]], start: str):
    """Every route from the trigger: a list of (send_key, hours_from_trigger, hours_since_activity)
    plus the pairs of emails with no pause between them. Waits count as their full timeout on the
    timeout/default route (the "nobody acted" case) and as 0 when the event arrives."""
    routes: list[list[tuple[str, float, float]]] = []
    back_to_back: list[tuple[str, str]] = []

    def go(key: str, lo: float, anchor: float, sends: list, last_email: str | None, paused: bool) -> None:
        if len(routes) >= MAX_PATHS:
            return
        step = steps[key]
        if step.type == "send_email":
            if last_email and not paused:
                back_to_back.append((last_email, key))
            sends, last_email, paused = sends + [(key, lo, anchor)], key, False
        elif step.type == "delay":
            hours = parse_duration(step.config.get("duration")) or 0.0
            lo, anchor, paused = lo + hours, anchor + hours, True
        elif step.type == "wait_for_event":
            paused = True
        nexts = [c for c in out.get(key, []) if c.to_key in steps]
        if len(nexts) < len(out.get(key, [])) or not nexts:
            routes.append(sends)                       # a deliberate END or a leaf ends this route
        for c in nexts:
            lo2, anchor2 = lo, anchor
            if step.type == "wait_for_event":
                timeout = parse_duration(step.config.get("timeout")) or 0.0
                branch = _norm_branch(c.branch)
                if branch == "timeout":
                    lo2, anchor2 = lo + timeout, anchor + timeout
                elif branch == "received":
                    anchor2 = 0.0                      # the contact just did something
                else:
                    anchor2 = anchor + timeout
            go(c.to_key, lo2, anchor2, sends, last_email, paused)

    go(start, 0.0, 0.0, [], None, True)
    return routes, back_to_back


def lint(flow: Flow, template_map: dict[str, str] | None = None, quiet_hours: tuple[int, int] | None = (21, 8),
         max_per_7_days: int = 3) -> list[Issue]:
    """Check a flow before it goes to Resend. "block" issues stop a sync; "warn" ones are advice.

    template_map: local placeholder -> Resend template id (e.g. {"welcome": "34a0..."}).
    quiet_hours: (start, end) local hours; Resend sends the moment a delay ends, so a delay that
    isn't close to whole days moves daytime triggers into the night. None skips that check.
    """
    issues: list[Issue] = []
    steps: dict[str, Step] = {}
    for s in flow.steps:
        if s.key == END:
            issues.append(Issue("block", "reserved_key", f"'{END}' is reserved for deliberate ends", s.key))
        elif s.key in steps:
            issues.append(Issue("block", "duplicate_key", f"Two steps share the key '{s.key}'", s.key))
        else:
            steps[s.key] = s
        if s.type not in STEP_TYPES:
            issues.append(Issue("block", "unknown_type", f"'{s.key}' has an unknown step type '{s.type}'", s.key))

    triggers = [s for s in steps.values() if s.type == "trigger"]
    if not triggers:
        issues.append(Issue("block", "no_trigger", "The flow has no trigger, so nothing would start it"))
    for extra in triggers[1:]:
        issues.append(Issue("block", "many_triggers", "A Resend automation has exactly one trigger", extra.key))

    out: dict[str, list[Connection]] = {k: [] for k in steps}
    for c in flow.connections:
        if c.from_key not in steps or (c.to_key != END and c.to_key not in steps):
            issues.append(Issue("block", "bad_connection",
                                f"A connection {c.from_key} -> {c.to_key} points at a missing step",
                                c.from_key if c.from_key in steps else None))
            continue
        out[c.from_key].append(c)
        if c.to_key in steps and steps[c.to_key].type == "trigger":
            issues.append(Issue("block", "trigger_has_input", "Nothing can lead back into the trigger", c.to_key))

    for key, conns in out.items():
        step, allowed = steps[key], BRANCHES.get(steps[key].type, ())
        counts = Counter(_norm_branch(c.branch) for c in conns)
        for branch, n in counts.items():
            if branch is None and step.type == "condition":
                issues.append(Issue("block", "bad_branch", f"'{step.label or key}' needs 'yes'/'no' paths, "
                                                           "not a plain next step", key))
            elif branch is not None and branch not in allowed:
                issues.append(Issue("block", "bad_branch", f"'{step.label or key}' can't have a '{branch}' path", key))
            elif n > 1:
                what = "next steps" if branch is None else f"'{branch}' paths"
                issues.append(Issue("block", "many_next", f"'{step.label or key}' has {n} {what}; Resend allows one",
                                    key))
        if step.type == "wait_for_event" and None in counts and set(counts) - {None}:
            issues.append(Issue("block", "bad_branch", f"'{step.label or key}' mixes a plain next step with "
                                                       "received/timeout paths", key))
        if step.type == "condition":
            for branch in ("yes", "no"):
                if branch not in counts:
                    issues.append(Issue("block", "missing_branch", f"'{step.label or key}' has no '{branch}' path: "
                                                                   "connect it, or end it on purpose", key))

    for step in steps.values():
        issues.extend(_config_issues(step, template_map))

    reached: set[str] = set()
    todo = [t.key for t in triggers]
    while todo:
        key = todo.pop()
        if key not in reached:
            reached.add(key)
            todo.extend(c.to_key for c in out.get(key, []) if c.to_key in steps)
    for key, step in steps.items():
        if key not in reached and step.type != "trigger":
            issues.append(Issue("block", "unreachable", f"'{step.label or key}' can't be reached from the trigger",
                                key))

    loop = _find_cycle(set(steps), out)
    if loop:
        issues.append(Issue("block", "cycle", "Steps loop back on themselves: " + " -> ".join(loop), loop[0]))

    if len(triggers) == 1 and not loop:
        issues.extend(_pacing_issues(steps, out, triggers[0].key, quiet_hours, max_per_7_days))
    return issues


def _pacing_issues(steps, out, start, quiet_hours, max_per_7_days) -> list[Issue]:
    found: list[Issue] = []
    routes, back_to_back = _walk_paths(steps, out, start)
    label = lambda k: steps[k].label or k   # noqa: E731
    for first, second in dict.fromkeys(back_to_back):
        found.append(Issue("warn", "back_to_back", f"'{label(second)}' follows '{label(first)}' with no delay "
                                                   "between them", second))
    crowded: dict[str, int] = {}
    for sends in routes:
        for i, (_, at, _) in enumerate(sends):
            window = [k for k, t, _ in sends[i:] if t - at < 7 * 24]
            if len(window) > max_per_7_days:
                crowded.setdefault(window[max_per_7_days], len(window))
    for key, n in crowded.items():
        found.append(Issue("warn", "too_many_emails", f"Up to {n} emails can reach one contact within 7 days "
                                                      f"(limit {max_per_7_days})", key))
    if quiet_hours:
        seen: set[str] = set()
        for sends in routes:
            for key, _, since in sends:
                share = _quiet_share(since % 24, quiet_hours)
                if key not in seen and share > QUIET_SHARE:
                    seen.add(key)
                    found.append(Issue(
                        "warn", "quiet_hours",
                        f"'{label(key)}' goes out {since:g} h after the trigger; Resend sends as soon as a delay "
                        f"ends, so about {share:.0%} of daytime triggers would get it between "
                        f"{quiet_hours[0]:02d}:00 and {quiet_hours[1]:02d}:00. Whole days keep the time of day.", key))
    return found


# ---------------------------------------------------------------- simulate ("test a path")

_MISSING, _PRESENT, _UNKNOWN, _VALUE = "missing", "present", "unknown", "value"


@dataclass
class _Context:
    events: dict[str, bool]
    received: dict[str, bool]
    contact: dict | None
    payload: dict | None
    wait_names: set[str] = field(default_factory=set)


def _dig(data: Any, path: str) -> tuple[str, Any]:
    for part in path.split("."):
        if not isinstance(data, dict) or part not in data:
            return _MISSING, None
        data = data[part]
    return _VALUE, data


def _resolve(path: str, ctx: _Context) -> tuple[str, Any, str]:
    """(status, value, reason): status is value / present (exists, value not simulated) / missing / unknown."""
    if path.startswith("event."):
        rest = path[len("event."):]
        if ctx.payload is None:
            return _UNKNOWN, None, f"needs the trigger event's '{rest}' (pass payload={{...}})"
        return (*_dig(ctx.payload, rest), "")
    if path.startswith("contact."):
        rest = path[len("contact."):]
        if ctx.contact is None:
            return _UNKNOWN, None, f"needs the contact's '{rest}' (pass contact={{...}})"
        status, value = _dig(ctx.contact, rest)
        if status == _MISSING and rest.startswith("properties."):
            status, value = _dig(ctx.contact, rest[len("properties."):])
        return status, value, ""
    if path.startswith("wait_events."):
        rest = path[len("wait_events."):]
        for name in sorted(set(ctx.received) | set(ctx.events) | ctx.wait_names, key=len, reverse=True):
            if rest == name or rest.startswith(name + "."):
                arrived = ctx.received.get(name, ctx.events.get(name))
                if arrived is None:
                    return _UNKNOWN, None, f"needs to know whether '{name}' arrived (pass events={{'{name}': True}})"
                if not arrived:
                    return _MISSING, None, ""
                return (_VALUE, True, "") if rest == name else (_PRESENT, None, "")
        return _UNKNOWN, None, f"no wait step for '{rest}'"
    return _UNKNOWN, None, f"can't read '{path}'"


def _compare(op: str, left: Any, right: Any) -> bool:
    try:
        if op == "eq":
            return left == right
        if op == "neq":
            return left != right
        if op in ("gt", "gte", "lt", "lte"):
            a, b = float(left), float(right)
            return {"gt": a > b, "gte": a >= b, "lt": a < b, "lte": a <= b}[op]
        if op == "contains":
            return (right in left) if isinstance(left, (list, tuple)) else str(right) in str(left)
        if op == "starts_with":
            return str(left).startswith(str(right))
        if op == "ends_with":
            return str(left).endswith(str(right))
    except (TypeError, ValueError):
        return False
    return False


def _decide(rule: dict, ctx: _Context) -> tuple[bool | None, str]:
    """(True/False, why) like Resend would decide, or (None, what's missing) when the run can't tell."""
    kind = rule.get("type")
    if kind in ("and", "or"):
        results = [_decide(r, ctx) for r in rule.get("rules") or []]
        verdicts = [v for v, _ in results]
        decisive = False if kind == "and" else True
        if decisive in verdicts:
            return decisive, next(why for v, why in results if v is decisive)
        if None in verdicts:
            return None, next(why for v, why in results if v is None)
        return (not decisive), "; ".join(why for _, why in results)
    name, op = rule.get("field", ""), rule.get("operator")
    status, value, reason = _resolve(name, ctx)
    if status == _UNKNOWN:
        return None, reason
    if op == "exists":
        result = status == _PRESENT or (status == _VALUE and value is not None)
        return result, f"{name} {'exists' if result else 'is missing'}"
    if op == "is_empty":
        result = status == _MISSING or (status == _VALUE and value in (None, "", [], {}))
        return result, f"{name} {'is empty' if result else 'is not empty'}"
    if status == _MISSING:
        return False, f"{name} is missing, so it can't match"
    if status == _PRESENT:
        return None, f"compares {name}, a field of a received event the simulation doesn't have"
    expected = rule.get("value")
    if isinstance(expected, dict) and "var" in expected:
        e_status, expected, e_reason = _resolve(str(expected["var"]), ctx)
        if e_status == _UNKNOWN:
            return None, e_reason
        if e_status != _VALUE:
            return False, f"{rule['value']['var']} is missing, so it can't match"
    result = _compare(op, value, expected)
    return result, f"{name} {op} {expected!r} is {'true' if result else 'false'}"


def _next_key(conns: list[Connection], branch: str | None) -> str | None:
    matches = [c for c in conns if _norm_branch(c.branch) == branch]
    if not matches and branch in ("received", "timeout"):
        matches = [c for c in conns if _norm_branch(c.branch) is None]
    return matches[0].to_key if matches else None


def _final(kind: str, detail: str) -> dict:
    return {"key": None, "type": kind, "label": "End" if kind == "end" else "Stopped", "detail": detail}


def simulate(flow: Flow, *, events: dict[str, bool] | None = None, contact: dict | None = None,
             payload: dict | None = None, max_steps: int = 50) -> list[dict]:
    """Walk the flow the way Resend would for one contact, without sending anything.

    events: whether each awaited event arrives, e.g. {"order.placed": False}. contact: the contact's
    fields ({"first_name": ..., "properties": {...}}). payload: the trigger event's payload.
    Returns ordered steps {"key","type","label","detail"} (+ "branch", + "would_send" on emails),
    ending with an "end" entry, or a "stop" entry when the answers given can't decide a step.
    """
    steps = {s.key: s for s in flow.steps}
    out: dict[str, list[Connection]] = {}
    for c in flow.connections:
        out.setdefault(c.from_key, []).append(c)
    trigger = next((s for s in flow.steps if s.type == "trigger"), None)
    if trigger is None:
        return [_final("stop", "The flow has no trigger, so nothing would start it.")]
    ctx = _Context(events=dict(events or {}), received={}, contact=contact, payload=payload,
                   wait_names={s.config.get("event_name") for s in flow.steps
                               if s.type == "wait_for_event" and s.config.get("event_name")})
    trail: list[dict] = []
    key = trigger.key
    for _ in range(max_steps):
        step = steps[key]
        cfg = step.config
        record: dict[str, Any] = {"key": key, "type": step.type, "label": step.label or key, "detail": ""}
        branch = None
        if step.type == "trigger":
            record["detail"] = f"Starts when '{cfg.get('event_name')}' is received."
        elif step.type == "delay":
            record["detail"] = f"Waits {cfg.get('duration')}."
        elif step.type == "wait_for_event":
            name, timeout = cfg.get("event_name"), cfg.get("timeout")
            if name not in ctx.events:
                record["detail"] = f"Waits for '{name}'" + (f" (up to {timeout})." if timeout else ".")
                trail.append(record)
                trail.append(_final("stop", f"Can't tell whether '{name}' arrives: pass events={{'{name}': True}} "
                                            "or False."))
                return trail
            arrived = bool(ctx.events[name])
            ctx.received[name] = arrived
            if arrived:
                record["detail"], branch = f"'{name}' arrives" + (f" within {timeout}." if timeout else "."), "received"
            elif timeout:
                record["detail"], branch = f"No '{name}' within {timeout}: the wait times out.", "timeout"
            else:
                record["detail"] = f"No '{name}' and no timeout: the contact waits forever."
                trail.append(record)
                trail.append(_final("stop", "The run never continues past this wait."))
                return trail
        elif step.type == "condition":
            verdict, why = _decide(cfg, ctx)
            if verdict is None:
                record["detail"] = "Checks a condition."
                trail.append(record)
                trail.append(_final("stop", f"Can't decide '{step.label or key}': {why}."))
                return trail
            branch = "yes" if verdict else "no"
            record["detail"] = f"{step.label or key} {branch.upper()}: {why}."
        elif step.type == "send_email":
            tpl = cfg.get("template") or {}
            ref = tpl.get("id") or (f"local '{tpl['local']}'" if tpl.get("local") else "none")
            record["detail"] = f"Would send '{step.label or key}' (template {ref}). Simulation only: nothing is sent."
            record["would_send"] = True
        elif step.type == "add_to_segment":
            segment = cfg.get("segment_id") or (cfg.get("segment") or {}).get("local")
            record["detail"] = f"Adds the contact to the segment '{segment}'."
        elif step.type == "contact_update":
            record["detail"] = "Updates the contact: " + ", ".join(sorted(cfg)) + "."
        elif step.type == "contact_delete":
            record["detail"] = "Deletes the contact from Resend."
        else:
            trail.append(_final("stop", f"'{key}' has an unknown step type '{step.type}'."))
            return trail
        if branch:
            record["branch"] = branch
        trail.append(record)
        nxt = _next_key(out.get(key, []), branch)
        if nxt is None:
            trail.append(_final("end", "No next step: the run is complete."))
            return trail
        if nxt == END:
            trail.append(_final("end", f"Ends here on purpose (the '{branch}' path)."))
            return trail
        if nxt not in steps:
            trail.append(_final("stop", f"Points at a missing step '{nxt}'."))
            return trail
        key = nxt
    trail.append(_final("stop", f"Stopped after {max_steps} steps: the flow seems to loop."))
    return trail


# ---------------------------------------------------------------- Resend shape + storage

def _resend_config(step: Step, template_ids: dict[str, str], segment_ids: dict[str, str]) -> dict:
    cfg = copy.deepcopy(step.config)
    if step.type == "send_email":
        tpl = dict(cfg.get("template") or {})
        local = tpl.pop("local", None)
        if not tpl.get("id"):
            if not local or not template_ids.get(local):
                raise ValueError(f"Step '{step.key}': the template '{local}' isn't linked to a Resend template")
            tpl["id"] = template_ids[local]
        cfg["template"] = tpl
    elif step.type == "add_to_segment":
        local = (cfg.pop("segment", None) or {}).get("local")
        if not cfg.get("segment_id"):
            if not local or not segment_ids.get(local):
                raise ValueError(f"Step '{step.key}': the segment '{local}' isn't linked to a Resend segment")
            cfg["segment_id"] = segment_ids[local]
    return cfg


def to_resend(flow: Flow, template_ids: dict[str, str] | None,
              segment_ids: dict[str, str] | None = None) -> dict:
    """{"name", "steps", "connections"} for POST/PATCH /automations. No status: Resend's default is
    disabled, and enabling is a separate, approved call. Raises ValueError for an unmapped placeholder."""
    template_ids, segment_ids = template_ids or {}, segment_ids or {}
    ordered = sorted(flow.steps, key=lambda s: s.type != "trigger")     # Resend: the trigger comes first
    steps = [{"key": s.key, "type": s.type, "config": _resend_config(s, template_ids, segment_ids)}
             for s in ordered]
    connections = []
    for c in flow.connections:
        if c.to_key == END:
            continue
        branch = _norm_branch(c.branch)
        if branch not in RESEND_CONNECTION_TYPE:
            raise ValueError(f"Connection {c.from_key} -> {c.to_key} has an unknown branch {c.branch!r}")
        connections.append({"from": c.from_key, "to": c.to_key, "type": RESEND_CONNECTION_TYPE[branch]})
    return {"name": flow.name, "steps": steps, "connections": connections}


def flow_to_dict(flow: Flow) -> dict:
    return {"id": flow.id, "name": flow.name, "description": flow.description, "status": flow.status,
            "resend_id": flow.resend_id,
            "steps": [{"key": s.key, "type": s.type, "config": copy.deepcopy(s.config), "label": s.label}
                      for s in flow.steps],
            "connections": [{"from_key": c.from_key, "to_key": c.to_key, "branch": c.branch}
                            for c in flow.connections]}


def flow_from_dict(data: dict) -> Flow:
    """Inverse of flow_to_dict. Connections may also use Resend's {"from","to","type"} spelling."""
    steps = [Step(key=str(s["key"]), type=str(s["type"]), config=dict(s.get("config") or {}),
                  label=str(s.get("label") or "")) for s in data.get("steps") or []]
    connections = []
    for c in data.get("connections") or []:
        branch = c["branch"] if "branch" in c else c.get("type")
        connections.append(Connection(str(c.get("from_key", c.get("from"))), str(c.get("to_key", c.get("to"))),
                                      _norm_branch(branch)))
    return Flow(id=str(data.get("id") or ""), name=str(data.get("name") or ""),
                description=str(data.get("description") or ""), steps=steps, connections=connections,
                status=str(data.get("status") or "draft"), resend_id=data.get("resend_id"))


def sync_to_resend(client, flow: Flow, template_ids: dict[str, str] | None,
                   segment_ids: dict[str, str] | None = None) -> Flow:
    """Send a flow to Resend as a disabled draft: create its events if missing, then create or update
    the automation. Refuses while lint finds a block. Never enables anything."""
    blocks = [i for i in lint(flow, template_map=template_ids) if i.level == "block"]
    if blocks:
        raise ValueError("Fix these first: " + "; ".join(i.message for i in blocks))
    body = to_resend(flow, template_ids, segment_ids)
    existing = {e.get("name") for e in client.list_events()}
    for name in events_used(flow):
        if name not in existing:
            client.create_event(name, EVENTS.get(name))
    if flow.resend_id:
        client.update_automation(flow.resend_id, name=body["name"], steps=body["steps"],
                                 connections=body["connections"])
        resend_id = flow.resend_id
    else:
        resend_id = client.create_automation(body["name"], body["steps"], body["connections"]).get("id")
    return replace(flow, resend_id=resend_id, status="synced")
