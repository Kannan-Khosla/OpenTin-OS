"""Turns list-valued metrics into a chart plus its table twin (the same numbers, readable without hovering)."""
from markupsafe import Markup

from . import charts
from .formatting import fmt_value
from .insights import email_rate


def _count(v):
    return fmt_value(v, "count")


def _cad(v):
    return fmt_value(v, "cad")


def _pct(num, den):
    return fmt_value(num / den, "ratio") if den else "n/a"


def funnel_chart(payload, present: bool = False) -> Markup:
    steps = [(s.label, s.count) for s in payload.funnel.steps if not present or s.count.status == "available"]
    return charts.funnel(steps, _count)


def chart(path: str, m, marks=None) -> Markup:
    v = m.value
    match path:
        case "traffic.sessions_by_channel":
            return charts.hbar([(r.channel, r.sessions) for r in v], _count, "sessions")
        case "traffic.sessions_trend":
            return charts.columns([(pt.day, pt.value) for pt in v], _count, "Sessions", marks)
        case "traffic.sessions_by_device" | "geography.sessions_by_region":
            return charts.hbar([(s.label, s.value) for s in v], _count, "sessions")
        case "geography.orders_by_province":
            return charts.hbar([(s.label, s.value) for s in v], _count, "orders")
        case "products.products_by_brand":
            return charts.hbar([(s.label, s.value) for s in v], _count, "products")
        case "revenue.revenue_trend":
            return charts.line([(pt.day, pt.value) for pt in v], _cad, "Net sales")
        case "orders.orders_trend":
            return charts.columns([(pt.day, pt.value) for pt in v], _count, "Orders")
        case "revenue.revenue_by_channel":
            return charts.hbar(sorted([(s.label, s.value) for s in v], key=lambda r: -r[1]), _cad)
        case "retention.email_flows":
            return charts.hbar(sorted([(f.name, f.revenue) for f in v], key=lambda r: -r[1]), _cad, "revenue")
        case "products.top_products":
            return charts.hbar([(p.name, p.revenue) for p in v], _cad, "net sales")
        case _:
            return Markup("")


def table(path: str, m) -> tuple[list[str], list[list[str]]]:
    v = m.value
    match path:
        case "traffic.sessions_by_channel":
            def maybe(x):
                return "not in export" if x is None else _count(x)
            return (["Channel", "Users", "Sessions", "Engaged sessions", "Engagement rate"],
                    [[r.channel, maybe(r.users), _count(r.sessions), maybe(r.engaged_sessions),
                      "not in export" if r.engaged_sessions is None else _pct(r.engaged_sessions, r.sessions)]
                     for r in v])
        case "traffic.sessions_trend" | "orders.orders_trend":
            return ["Day", "Value"], [[pt.day.isoformat(), _count(pt.value)] for pt in v]
        case "revenue.revenue_trend":
            return ["Day", "Net sales"], [[pt.day.isoformat(), _cad(pt.value)] for pt in v]
        case "revenue.revenue_by_channel":
            return ["Channel", "Net sales"], [[s.label, _cad(s.value)] for s in v]
        case "seo.top_queries":
            return (["Query", "Clicks", "Impressions", "CTR", "Position"],
                    [[q.query, _count(q.clicks), _count(q.impressions), _pct(q.clicks, q.impressions),
                      f"{q.position:.1f}"] for q in v])
        case "products.top_products":
            return (["Product", "Brand", "Units", "Net sales"],
                    [[p.name, p.brand, _count(p.units), _cad(p.revenue)] for p in v])
        case "retention.email_flows":
            # No open rate: mail apps pre-open emails, so opens mislead. Click rate needs 50+ sends.
            return (["Email", "Type", "Sent", "Click rate", "Orders", "Revenue"],
                    [[f.name, f.kind, _count(f.sent), email_rate(f.clicks, f.sent),
                      _count(f.orders), _cad(f.revenue)] for f in v])
        case _:
            total = sum(s.value for s in v) or 1
            return ["Name", "Value", "Share"], [[s.label, _count(s.value), _pct(s.value, total)] for s in v]
