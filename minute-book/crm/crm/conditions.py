"""A small rule language shared by segments, automation triggers and exit checks.

    {"has_tag": "customer"}
    {"field": "fields.total_spent", "gte": 500}
    {"field": "fields.last_order_at", "older_than_days": 90}
    {"field": "data.form", "equals": "newsletter"}
    {"all": [...]}   {"any": [...]}   {"not": {...}}
    {"event_since_enrollment": "order.paid"}      (automation exit checks only)
"""
from datetime import datetime, timezone

DAY = 86400
OPS = ("equals", "not_equals", "in", "contains", "gt", "gte", "lt", "lte",
       "exists", "older_than_days", "within_days")


def resolve(ctx, path):
    """Follow a dotted path ("fields.city") through nested dicts; None if any part is missing."""
    cur = ctx
    for part in path.split("."):
        if isinstance(cur, dict) and part in cur:
            cur = cur[part]
        else:
            return None
    return cur


def to_timestamp(value):
    """Unix seconds from an int or an ISO 8601 string. Strings without a zone are read as UTC."""
    if value is None or value == "" or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return int(value)
    text = str(value).strip().replace("Z", "+00:00")
    try:
        moment = datetime.fromisoformat(text)
    except ValueError:
        return None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return int(moment.timestamp())


def evaluate(cond, ctx, now):
    """True if ctx (a contact or an event, as a dict) matches cond. An empty condition matches everything."""
    if not cond:
        return True
    if "all" in cond:
        return all(evaluate(c, ctx, now) for c in cond["all"])
    if "any" in cond:
        return any(evaluate(c, ctx, now) for c in cond["any"])
    if "not" in cond:
        return not evaluate(cond["not"], ctx, now)
    if "has_tag" in cond:
        return cond["has_tag"] in (ctx.get("tags") or ())
    if "event_since_enrollment" in cond:
        return cond["event_since_enrollment"] in (ctx.get("events_since_enrollment") or ())
    if "field" in cond:
        value = resolve(ctx, cond["field"])
        return all(_check(op, value, cond[op], now) for op in OPS if op in cond)
    raise ValueError(f"unknown condition: {cond!r}")


def _check(op, value, arg, now):
    if op == "exists":
        return (value not in (None, "")) == bool(arg)
    if op == "equals":
        return value == arg
    if op == "not_equals":
        return value != arg
    if op == "in":
        return value in arg
    if op == "contains":
        return value is not None and arg in value
    if op in ("older_than_days", "within_days"):
        ts = to_timestamp(value)
        if ts is None:
            return False
        age = now - ts
        return age > arg * DAY if op == "older_than_days" else 0 <= age <= arg * DAY
    try:
        number, limit = float(value), float(arg)
    except (TypeError, ValueError):
        return False
    return {"gt": number > limit, "gte": number >= limit,
            "lt": number < limit, "lte": number <= limit}[op]


def validate(cond, where="condition"):
    """List of problems with a condition (empty list = valid). Used by the snapshot validator."""
    if cond is None:
        return []
    if not isinstance(cond, dict) or not cond:
        return [f"{where}: must be a non-empty object"]
    for key in ("all", "any"):
        if key in cond:
            items = cond[key]
            if not isinstance(items, list) or not items:
                return [f"{where}.{key}: must be a non-empty list"]
            return [e for i, c in enumerate(items) for e in validate(c, f"{where}.{key}[{i}]")]
    if "not" in cond:
        return validate(cond["not"], f"{where}.not")
    if "has_tag" in cond or "event_since_enrollment" in cond:
        return []
    if "field" in cond:
        errors = []
        if not any(op in cond for op in OPS):
            errors.append(f"{where}: a field condition needs one of {', '.join(OPS)}")
        extra = set(cond) - set(OPS) - {"field"}
        if extra:
            errors.append(f"{where}: unknown keys {sorted(extra)}")
        return errors
    return [f"{where}: unknown condition {sorted(cond)}"]
