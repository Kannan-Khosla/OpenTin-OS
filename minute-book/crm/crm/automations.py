"""Automation engine: trigger -> enrollment -> steps.

An automation is JSON: {"key", "name", "trigger", "steps", "reentry"}.
  trigger: {"event": "order.paid", "where": <condition on the event>}  or  {"segment": "lapsed_90"}
  reentry: "never" (default) | "always" | {"after_days": N}
Triggers only *enroll* a contact; run_due() executes the steps. So an automation can never
recurse into itself mid-step, and a crash leaves the enrollment where it was.

Branches: {"action": "if_else", "condition": <condition>, "then": [steps], "else": [steps]}.
The step tree is compiled into a flat program (see compile_steps), so an enrollment's position is
still one integer (enrollments.step). Each enrollment keeps a copy of the steps it started with
(context["steps"]), so editing an automation never changes the path of contacts already in it.
"""
import hashlib
import json
from collections import namedtuple

from . import conditions
from .errors import ConfigError

DAY, HOUR, MINUTE = 86400, 3600, 60
MAX_STEPS_PER_RUN = 2000
MAX_BRANCH_DEPTH = 5  # if_else inside if_else, at most this many levels

ACTIONS = {
    "send_email":  "email the contact a marketing or transactional template (consent checked at send time)",
    "send_sms":    "text the contact a marketing or transactional SMS template (consent checked at send time); "
                   "an internal SMS template goes to staff (settings.team_phone)",
    "notify_team": "email staff (settings.team_email) an internal template about the contact",
    "add_tag":     "add a tag",
    "remove_tag":  "remove a tag",
    "set_field":   "set a custom field to a fixed value",
    "add_score":   "add points to the contact's lead score (fields.score)",
    "set_stage":   "create or move the contact's deal in a pipeline",
    "wait":        "pause for days/hours/minutes",
    "wait_until":  "pause until a date in the trigger event (e.g. 24 h before a booking)",
    "exit_if":     "leave the automation if a condition is true (the 'goal' check)",
    "if_else":     "check a condition on the contact: run the 'then' steps if it's true, otherwise the 'else' "
                   "steps, then carry on with the next step",
}

# One instruction of a compiled program.
#   kind "step":   run `step` (a normal action)
#   kind "branch": `step` is the if_else; if its condition is false, jump to `target` (else part or the end)
#   kind "jump":   end of a 'then' part: jump to `target` (past the 'else' part)
# path names the step's place in the tree ("2", "2.then.0", "2.else.1") and goes into idempotency keys.
Instruction = namedtuple("Instruction", "kind step target path")


def load(crm, active_only=True):
    sql = "SELECT * FROM automations" + (" WHERE active = 1" if active_only else "")
    return [_parse(r) for r in crm.db.execute(sql)]


def get(crm, key):
    row = crm.db.execute("SELECT * FROM automations WHERE key = ?", (key,)).fetchone()
    return _parse(row) if row else None


def _parse(row):
    return {"key": row["key"], "name": row["name"], "active": bool(row["active"]),
            "trigger": json.loads(row["trigger"]), "steps": json.loads(row["steps"]),
            "reentry": json.loads(row["reentry"])}


def steps_version(steps):
    """Short fingerprint of a step list, stored with each enrollment (lets a UI show 'on an older version')."""
    return hashlib.sha256(json.dumps(steps, sort_keys=True).encode()).hexdigest()[:12]


def compile_steps(steps):
    """Flatten a step tree into a list of Instructions. Deterministic: the same steps always give the
    same program, and every jump goes forward, so a program can't loop. Raises ConfigError for a
    malformed tree (the snapshot validator catches these earlier)."""
    program = []

    def emit(items, prefix, depth):
        if not isinstance(items, list):
            raise ConfigError(f"steps at {prefix.rstrip('.') or 'the top level'} must be a list")
        for i, step in enumerate(items):
            path = f"{prefix}{i}"
            if not isinstance(step, dict):
                raise ConfigError(f"step {path} is not an object")
            if step.get("action") != "if_else":
                program.append(Instruction("step", step, None, path))
                continue
            if depth >= MAX_BRANCH_DEPTH:
                raise ConfigError(f"step {path}: if_else nested more than {MAX_BRANCH_DEPTH} levels deep")
            if not step.get("condition"):
                raise ConfigError(f"step {path}: if_else has no condition")
            branch_at = len(program)
            program.append(None)  # filled in below, once we know where the 'else' part starts
            emit(step.get("then") if step.get("then") is not None else [], f"{path}.then.", depth + 1)
            otherwise = step.get("else") if step.get("else") is not None else []
            if otherwise:
                jump_at = len(program)
                program.append(None)
                else_at = len(program)
                emit(otherwise, f"{path}.else.", depth + 1)
                program[jump_at] = Instruction("jump", None, len(program), f"{path}.end")
            else:
                emit(otherwise, f"{path}.else.", depth + 1)  # type check only: an empty list emits nothing
                else_at = len(program)
            program[branch_at] = Instruction("branch", step, else_at, path)

    emit(steps, "", 0)
    return program


def enrolled_steps(auto, ctx):
    """The steps this enrollment runs: its own copy from enroll time, or (enrollments made before
    copies were kept) the automation's current steps."""
    steps = ctx.get("steps")
    return steps if isinstance(steps, list) else auto["steps"]


def trigger_matches(trigger, event, now):
    types = trigger.get("event")
    if isinstance(types, str):
        types = [types]
    if not types or event["type"] not in types:
        return False
    return conditions.evaluate(trigger.get("where"), event, now)


def enroll_for_event(crm, cid, event):
    now = crm.now()
    for auto in load(crm):
        if "event" in auto["trigger"] and trigger_matches(auto["trigger"], event, now):
            enroll(crm, auto, cid, {"event": event})


def enroll(crm, auto, cid, context):
    """Start a contact on an automation, respecting its re-entry rule. Returns the enrollment id or None."""
    now = crm.now()
    last = crm.db.execute("SELECT status, created_at FROM enrollments WHERE automation_key = ? AND contact_id = ? "
                          "ORDER BY id DESC LIMIT 1", (auto["key"], cid)).fetchone()
    if last is not None:
        reentry = auto["reentry"]
        if last["status"] == "active" or reentry == "never":
            return None
        if isinstance(reentry, dict) and now - last["created_at"] < reentry["after_days"] * DAY:
            return None
    # Remember the newest event id: exit checks only look at events that happen after enrolling.
    # Keep a copy of the steps: later edits to the automation only affect new enrollments.
    context = {**context, "since_event_id": crm.db.execute("SELECT COALESCE(MAX(id), 0) FROM events").fetchone()[0],
               "steps": auto["steps"], "steps_version": steps_version(auto["steps"])}
    cur = crm.db.execute("INSERT INTO enrollments(automation_key, contact_id, step, status, next_run_at, context, "
                         "created_at, updated_at) VALUES (?, ?, 0, 'active', ?, ?, ?, ?)",
                         (auto["key"], cid, now, json.dumps(context), now, now))
    crm._log(cid, "automation.enrolled", {"automation": auto["key"]})
    return cur.lastrowid


def scan_segment_triggers(crm):
    """Segment triggers are time-based ("no order in 90 days"), so they're checked on every run."""
    for auto in load(crm):
        segment = auto["trigger"].get("segment")
        if segment:
            for cid in crm.segment_members(segment):
                enroll(crm, auto, cid, {})


def run_due(crm, max_steps=MAX_STEPS_PER_RUN):
    steps = 0
    while steps < max_steps:
        scan_segment_triggers(crm)  # re-checked each pass: a step may have just moved someone into a segment
        due = crm.db.execute("SELECT * FROM enrollments WHERE status = 'active' AND next_run_at <= ? "
                             "ORDER BY next_run_at, id LIMIT 50", (crm.now(),)).fetchall()
        if not due:
            break
        for enrollment in due:
            steps += max(1, advance(crm, dict(enrollment)))
    return steps


def advance(crm, enr):
    """Run an enrollment's program until it waits, exits, finishes or errors. Returns steps run."""
    cid = enr["contact_id"]
    auto = get(crm, enr["automation_key"])
    if auto is None or not auto["active"]:
        _finish(crm, enr, "cancelled", enr["step"])
        return 0
    ctx = json.loads(enr["context"])
    try:
        program = compile_steps(enrolled_steps(auto, ctx))
    except ConfigError as exc:
        message = f"steps can't run: {exc}"
        _finish(crm, enr, "error", enr["step"], message)
        crm._log(cid, "automation.error", {"automation": auto["key"], "error": message})
        return 1
    # Waits count from when this step was *scheduled*, so a late or restarted runner doesn't stretch them.
    at = enr["next_run_at"] or crm.now()
    pc, ran = enr["step"], 0
    while pc < len(program):
        ins = program[pc]
        ran += 1
        if ins.kind == "jump":
            pc = ins.target
            continue
        try:
            if ins.kind == "branch":
                pc = pc + 1 if conditions.evaluate(ins.step["condition"], contact_view(crm, cid, ctx), crm.now()) \
                    else ins.target
                continue
            result = run_step(crm, auto, enr, ins.step, ins.path, ctx, at)
        except Exception as exc:  # one broken step must not stop every other contact's automations
            message = f"step {ins.path} ({ins.step.get('action')}): {exc}"
            _finish(crm, enr, "error", pc, message)
            crm._log(cid, "automation.error", {"automation": auto["key"], "error": message})
            return ran
        if result == "exit":
            _finish(crm, enr, "exited", pc)
            crm._log(cid, "automation.exited", {"automation": auto["key"], "step": pc})
            return ran
        if isinstance(result, int):  # wait: resume at the next instruction at this time
            crm.db.execute("UPDATE enrollments SET step = ?, next_run_at = ?, updated_at = ? WHERE id = ?",
                           (pc + 1, result, crm.now(), enr["id"]))
            return ran
        pc += 1
    _finish(crm, enr, "completed", pc)
    crm._log(cid, "automation.completed", {"automation": auto["key"]})
    return ran


def _finish(crm, enr, status, step_no, error=None):
    crm.db.execute("UPDATE enrollments SET status = ?, step = ?, error = ?, next_run_at = NULL, updated_at = ? "
                   "WHERE id = ?", (status, step_no, error, crm.now(), enr["id"]))


def duration(step):
    return int(step.get("days", 0) * DAY + step.get("hours", 0) * HOUR + step.get("minutes", 0) * MINUTE)


def contact_view(crm, cid, ctx):
    """What exit_if and if_else conditions see: the contact plus the event types since enrolling."""
    contact = crm.get_contact(cid)
    contact["events_since_enrollment"] = crm.event_types_since(cid, ctx.get("since_event_id", 0))
    return contact


def run_step(crm, auto, enr, step, position, ctx, at=None):
    """Do one step. Returns None (continue), "exit", or a timestamp to wait until.
    `position` is the step's path in the tree ("3", "2.then.0"); `at` is when it was scheduled to run."""
    cid, action, now = enr["contact_id"], step["action"], crm.now()
    idem = f"enr{enr['id']}:s{position}"  # one key per step position: a re-run can never send twice
    if action == "send_email":
        crm.send_template(cid, step["template"], idem, automation_key=auto["key"], event=ctx.get("event"))
    elif action == "send_sms":
        tpl = crm.get_sms_template(step["template"])
        if tpl is None:
            raise ConfigError(f"unknown SMS template {step['template']!r}")
        to = None
        if tpl["kind"] == "internal":
            to = crm.settings.get("team_phone")
            if not to:
                raise ConfigError("settings.team_phone is not set")
        crm.send_sms_template(cid, step["template"], idem, automation_key=auto["key"], event=ctx.get("event"), to=to)
    elif action == "notify_team":
        team = crm.settings.get("team_email")
        if not team:
            raise ConfigError("settings.team_email is not set")
        crm.send_template(cid, step["template"], idem, automation_key=auto["key"], event=ctx.get("event"), to=team)
    elif action == "add_tag":
        crm.add_tag(cid, step["tag"])
    elif action == "remove_tag":
        crm.remove_tag(cid, step["tag"])
    elif action == "set_field":
        crm.set_fields(cid, {step["field"]: step["value"]})
    elif action == "add_score":
        score = crm.get_contact(cid)["fields"].get("score") or 0
        crm.set_fields(cid, {"score": score + step["points"]})
    elif action == "set_stage":
        crm.set_stage(cid, step["pipeline"], step["stage"])
    elif action == "wait":
        return (at or now) + duration(step)
    elif action == "wait_until":
        moment = conditions.to_timestamp(conditions.resolve(ctx, step["field"]))
        if moment is None:
            raise ValueError(f"{step['field']} has no usable date")
        until = moment + int(step.get("offset_hours", 0) * HOUR)
        return until if until > now else None  # already past: carry straight on
    elif action == "exit_if":
        if conditions.evaluate(step["condition"], contact_view(crm, cid, ctx), now):
            return "exit"
    else:
        raise ConfigError(f"unknown action {action!r}")
    return None
