"""Things worked out from the payload for the pages: period-over-period change, next actions,
setup progress and the per-source comparison tables. Pure functions, no I/O, so they're easy to test.

Rules (borrowed from good practice, see docs/reference/pongo-suite-patterns.md):
- a change is only shown when both periods have a value; a zero or missing baseline is "Not comparable";
- direction matters: for search position, refunds, bounces and the like, down is good;
- next actions and setup progress are computed from the data's own reasons, never ticked by hand.
"""
from dataclasses import dataclass

from .contract import Available, DashboardPayload, iter_metrics, resolve
from .formatting import fmt_value
from .glossary import BY_PATH, DOWN_IS_BETTER, EMAIL_RATE_MIN_DELIVERED


@dataclass(frozen=True)
class Change:
    text: str     # e.g. "+12.4%" or "-3.1 pts"
    tone: str     # good | bad | flat | none
    detail: str   # e.g. "vs 1,204 in the previous 28 days"
    up: bool = False   # the raw direction, for the arrow; tone says whether that's good


def change(path: str, m, range_days: int) -> Change | None:
    """Period-over-period change for an available scalar metric, or None if there's no comparison."""
    if not isinstance(m, Available) or m.previous is None or isinstance(m.value, (list, dict)):
        return None
    unit = BY_PATH[path].unit if path in BY_PATH else "count"
    now, before = float(m.value), float(m.previous)
    detail = f"vs {fmt_value(m.previous, unit)} in the previous {range_days} days"
    if unit in ("ratio", "position"):
        diff = now - before
        text = f"{diff * 100:+.1f} pts" if unit == "ratio" else f"{diff:+.1f}"
    elif before == 0:
        return Change("Not comparable", "none", f"no data the {range_days} days before")
    else:
        diff = (now - before) / before
        text = f"{diff:+.1%}"
    if abs(now - before) < 1e-9:
        return Change("No change", "flat", detail)
    up_is_good = path not in DOWN_IS_BETTER
    better = (now > before) == up_is_good
    return Change(text, "good" if better else "bad", detail, now > before)


def email_rate(clicked, delivered) -> str:
    """A rate only when there are enough deliveries to mean something."""
    if delivered < EMAIL_RATE_MIN_DELIVERED:
        return f"held back (under {EMAIL_RATE_MIN_DELIVERED} delivered)"
    return fmt_value(clicked / delivered, "ratio")


# ---- next actions and setup progress ----------------------------------------------------

@dataclass(frozen=True)
class Action:
    title: str
    detail: str
    owner: str | None
    unlocks: int           # how many metrics this would make available
    source_id: str


def next_actions(p: DashboardPayload) -> list[Action]:
    """One action per source that isn't live yet, ordered by how many metrics it would unlock."""
    waiting: dict[str, int] = {}
    for _, m in iter_metrics(p):
        if m.status == "unavailable":
            waiting[m.source.value] = waiting.get(m.source.value, 0) + 1
    actions = []
    for s in p.source_health.sources:
        if not s.unblock:
            continue
        # File-based sources (page checks, sitemap, product export) are meant to be files; only the
        # ones that can go live, or aren't connected at all, are actions.
        if s.state == "manual_import" and s.id.value not in ("ga4", "search_console"):
            continue
        verb = {"not_connected": "Connect", "manual_import": "Go live with", "connected": "Finish setting up"}[s.state]
        actions.append(Action(f"{verb} {s.name}", s.unblock, s.owner, waiting.get(s.id.value, 0), s.id.value))
    return sorted(actions, key=lambda a: (-a.unlocks, a.title))


@dataclass(frozen=True)
class Step:
    title: str
    detail: str
    state: str     # done | partial | todo


SETUP = [  # source id, title, what done means
    ("catalogue", "Product catalogue", "Products, brands and stock flags from the WooCommerce export."),
    ("page_snapshot", "Live page checks", "What Google sees on each page: words, meta, schema."),
    ("search_console", "Google Search Console", "Clicks, impressions, position and top searches."),
    ("ga4", "Google Analytics 4", "Visitors, channels, devices, regions and the shop funnel."),
    ("email", "Resend email", "Sends, deliveries, clicks, bounces and unsubscribes."),
    ("woocommerce", "Store orders", "Sales, orders and customers from a verified reporting source."),
]


def setup_steps(p: DashboardPayload,*,integrated=False) -> list[Step]:
    """Worked out from Source health each time; nothing here is ticked by hand."""
    rows = {s.id.value: s for s in p.source_health.sources}
    steps = []
    for sid, title, detail in SETUP:
        s = rows.get(sid)
        if s is None or s.state == "not_connected":
            state = "todo"
        elif s.state == "connected":
            state = "pending" if s.unblock else "done"   # connected, but a step is still open (e.g. DNS)
        else:
            state = "partial"
        steps.append(Step(title, detail, state))
    steps.append(Step('OpenTin OS access','Use the shared OpenTin OS staff account.','done') if integrated else
        Step("Hosting and sign-in", "A private web address with a login, so it updates without this laptop.","todo"))
    return steps


def sources_reporting(p: DashboardPayload) -> tuple[int, int]:
    rows = p.source_health.sources
    return sum(s.state != "not_connected" for s in rows), len(rows)


# ---- highlights: plain-English findings worked out from the data -----------------------

HEADLINE_PATHS = ["traffic.users", "traffic.sessions", "seo.clicks", "seo.impressions", "orders.orders",
                  "revenue.net_sales", "retention.emails_clicked"]


def highlights(p: DashboardPayload, limit: int = 4) -> list[str]:
    """Short sentences, each traceable to one metric. Nothing is said about data that isn't there."""
    out = []
    movers = []
    for path in HEADLINE_PATHS:
        m = resolve(p, path)
        c = change(path, m, p.meta.range_days)
        if c and c.tone in ("good", "bad") and m.previous:
            movers.append((abs(float(m.value) - float(m.previous)) / float(m.previous), path, m, c))
    if movers:
        _, path, m, c = max(movers)
        word = "up" if float(m.value) > float(m.previous) else "down"
        out.append(f"Biggest mover: {BY_PATH[path].name.lower()} {word} {c.text.lstrip('+-')} "
                   f"({fmt_value(m.previous, BY_PATH[path].unit)} to {fmt_value(m.value, BY_PATH[path].unit)}).")
    ch = resolve(p, "traffic.sessions_by_channel")
    if ch.status == "available" and ch.value:
        total = sum(r.sessions for r in ch.value) or 1
        top = max(ch.value, key=lambda r: r.sessions)
        out.append(f"{top.channel} brings {top.sessions / total:.0%} of sessions.")
    q = resolve(p, "seo.top_queries")
    if q.status == "available" and q.value:
        best = q.value[0]
        out.append(f"Top search: “{best.query}”, {best.clicks:,} click{'' if best.clicks == 1 else 's'} "
                   f"from {best.impressions:,} impressions at position {best.position:.1f}.")
    steps = [s for s in p.funnel.steps if s.count.status == "available"]
    drops = [(a.count.value - b.count.value, a.label, b.label, b.count.value / a.count.value)
             for a, b in zip(steps, steps[1:]) if a.count.value]
    if drops:
        _, a, b, kept = max(drops)
        out.append(f"Biggest funnel drop: {a.lower()} to {b.lower()}, {kept:.0%} carry on.")
    return out[:limit]


# ---- per-source comparison tables (Performance page) ------------------------------------

PERFORMANCE = [
    ("Google Analytics 4", ["traffic.users", "traffic.sessions", "traffic.engagement_rate"]),
    ("Google Search Console", ["seo.clicks", "seo.impressions", "seo.ctr", "seo.avg_position"]),
    ("Store (WooCommerce)", ["orders.orders", "revenue.net_sales", "revenue.average_order_value", "revenue.refunds"]),
    ("Email (Resend)", ["retention.emails_sent", "retention.emails_delivered", "retention.emails_clicked",
                        "retention.emails_bounced", "retention.emails_unsubscribed"]),
]


@dataclass(frozen=True)
class Row:
    path: str
    name: str
    now: str
    before: str
    change: Change | None
    unavailable: str | None   # the summary, when the metric has no value


def performance_sections(p: DashboardPayload) -> list[tuple[str, list[Row]]]:
    out = []
    for title, paths in PERFORMANCE:
        rows = []
        for path in paths:
            m = resolve(p, path)
            unit = BY_PATH[path].unit
            if m.status != "available":
                rows.append(Row(path, BY_PATH[path].name, "Unavailable", "—", None, m.summary))
                continue
            before = fmt_value(m.previous, unit) if m.previous is not None else "Not reported"
            rows.append(Row(path, BY_PATH[path].name, fmt_value(m.value, unit), before,
                            change(path, m, p.meta.range_days), None))
        out.append((title, rows))
    return out


# ---- one plain sentence under each page title -------------------------------------------

def _v(p: DashboardPayload, path: str):
    m = resolve(p, path)
    return m.value if m.status == "available" else None


def _n(value, unit="count") -> str:
    return fmt_value(value, unit)


def page_summary(slug: str, p: DashboardPayload, present: bool = False) -> str:
    """Says what the page shows in words, using only figures that exist. Never mentions a missing number as zero."""
    days = p.meta.range_days
    users, sessions = _v(p, "traffic.users"), _v(p, "traffic.sessions")
    clicks, impressions = _v(p, "seo.clicks"), _v(p, "seo.impressions")
    no_sales = _v(p, "orders.orders") is None
    if slug == "overview":
        parts = []
        if not no_sales:
            sales=_v(p,'revenue.net_sales')
            parts.append(f"{_n(_v(p,'orders.orders'))} paid orders in the last {days} days"
                         + (f", {fmt_value(sales,'cad')} in product net sales." if sales is not None else "."))
        if users is not None and sessions is not None:
            parts.append(f"{_n(users)} people visited opentin.ca in the last {days} days, across {_n(sessions)} sessions.")
        if clicks is not None and impressions is not None:
            parts.append(f"Google search showed the site {_n(impressions)} times and sent {_n(clicks)} clicks.")
        if no_sales and not present:
            parts.append("Sales figures appear after a verified reporting source is connected.")
        return " ".join(parts) or "Live figures appear here as each source connects."
    if slug == "performance":
        return f"Each source side by side: the last {days} days against the {days} days before."
    if slug == "traffic":
        ch = resolve(p, "traffic.sessions_by_channel")
        if ch.status == "available" and ch.value and sessions:
            top = max(ch.value, key=lambda r: r.sessions)
            share = top.sessions / (sum(r.sessions for r in ch.value) or 1)
            return f"{_n(sessions)} sessions in the last {days} days; {top.channel} brings {share:.0%} of them."
        return "Who visits opentin.ca and how they arrive."
    if slug == "seo":
        pos = _v(p, "seo.avg_position")
        if clicks is not None and impressions is not None:
            tail = f" at an average position of {pos:.1f}" if pos is not None else ""
            return f"{_n(clicks)} clicks from {_n(impressions)} Google impressions{tail}, plus the on-page work behind them."
        return "How opentin.ca shows up in Google, and the on-page work behind it."
    if slug == "funnel":
        steps = [s for s in p.funnel.steps if s.count.status == "available"]
        if len(steps) >= 2:
            first, last = steps[0], steps[-1]
            return f"Of {_n(first.count.value)} {first.label.lower()}, {_n(last.count.value)} reached {last.label.lower()}."
        return "From visit to purchase, step by step."
    if slug == "geography":
        return "Where sessions and orders come from, by region."
    if slug in ("revenue", "orders", "customers"):
        return ("Sales reporting is unavailable until a verified reporting source is connected. Each figure below explains what it needs."
                if no_sales else "Sales from the store, read-only.")
    if slug == "products":
        total, live, stock = (_v(p, f"products.{k}") for k in ("products_total", "products_published", "products_in_stock"))
        if total is not None and live is not None:
            return f"{_n(total)} products in the catalogue, {_n(live)} live on the site" + (f", {_n(stock)} in stock." if stock is not None else ".")
        return "Product performance from paid WooCommerce orders, read-only." if _v(p,'products.top_products') is not None else "The catalogue as the store exports it."
    if slug == "retention":
        sent = _v(p, "retention.emails_sent")
        if sent:
            return f"{_n(sent)} emails sent through Resend in the last {days} days."
        return "No emails have gone out yet. Results show here after the first send, counts only."
    if slug == "sources":
        live, total = sources_reporting(p)
        have = sum(isinstance(m, Available) for _, m in iter_metrics(p))
        count = sum(1 for _ in iter_metrics(p))
        return f"{live} of {total} sources reporting; {have} of {count} metrics have a real value, and the rest say why."
    if slug == "glossary":
        return "Every number in the workspace: what it means, how it's worked out and where it comes from."
    return ""
