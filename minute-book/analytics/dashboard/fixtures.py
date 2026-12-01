"""Synthetic demo fixtures: invented numbers that show the layout. NONE of this is OpenTin's data.

Every value is tagged provenance=synthetic, source=fixture, and the payload carries a
notice the UI shows on every page. Brands and products are deliberately generic
("Brand A", "Demo product 1") so a screenshot can't be mistaken for real results.

The numbers are internally consistent (channels add up to sessions, the funnel ends
at the order count, daily revenue adds up to net sales) so the demo also exercises
the contract's rules. Seeded, so every run gives the same numbers.
"""
import random
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

from . import config
from .contract import DashboardPayload, FUNNEL_KEYS, FUNNEL_LABELS
from .overview import OVERVIEW

SEED = 20260930
DAYS = 28
NOTICE = ("Synthetic demo data. Every number on this view is invented to show the layout. "
          "None of it is OpenTin's.")

CHANNELS = [  # channel, share of sessions, engagement rate, users per session, conversion weight
    ("Organic Search", 0.34, 0.68, 0.86, 1.2),
    ("Direct", 0.24, 0.61, 0.82, 1.3),
    ("Paid Social", 0.15, 0.44, 0.93, 0.6),
    ("Email", 0.10, 0.74, 0.71, 2.1),
    ("Referral", 0.08, 0.63, 0.88, 0.9),
    ("Organic Social", 0.06, 0.52, 0.91, 0.5),
    ("Unassigned", 0.03, 0.35, 0.95, 0.2),
]
REGIONS = [("Alberta", 0.41), ("British Columbia", 0.18), ("Ontario", 0.17), ("Saskatchewan", 0.08),
           ("Quebec", 0.06), ("Manitoba", 0.05), ("Nova Scotia", 0.02), ("Other", 0.03)]
DEVICES = [("Mobile", 0.68), ("Desktop", 0.29), ("Tablet", 0.03)]
BRANDS = [("Brand A", 44), ("Brand B", 31), ("Brand C", 22), ("Brand D", 12), ("Brand E", 7), ("Brand F", 4)]
FLOWS = [  # name, kind, sent, open rate, click rate, orders
    ("Welcome series", "flow", 610, 0.58, 0.11, 14),
    ("Abandoned cart", "flow", 240, 0.49, 0.14, 11),
    ("Post-purchase thank-you", "flow", 180, 0.62, 0.06, 3),
    ("Win-back (60 days)", "flow", 150, 0.31, 0.04, 2),
    ("Campaign: September restock", "campaign", 1180, 0.38, 0.03, 6),
]


def _split(total: int, weights: list[float], rng: random.Random) -> list[int]:
    """Split an integer total across weights (with a little noise) so the parts add up exactly."""
    raw = [w * rng.uniform(0.92, 1.08) for w in weights]
    scale = total / sum(raw)
    parts = [int(r * scale) for r in raw]
    order = sorted(range(len(raw)), key=lambda i: raw[i] * scale - parts[i], reverse=True)
    for i in order[: total - sum(parts)]:
        parts[i] += 1
    return parts


def build_demo_payload(end: date | None = None, days: int = DAYS) -> DashboardPayload:
    """Synthetic payload for a `days`-long window ending `end` (default: yesterday, Mountain Time).

    Headline numbers also get a previous-period value, so the demo shows period-over-period change."""
    rng = random.Random(SEED * 100 + days)
    now = datetime.now(ZoneInfo(config.TIMEZONE)).replace(microsecond=0, tzinfo=None)  # PC clock is Eastern
    end = end or (now.date() - timedelta(days=1))
    start = end - timedelta(days=days - 1)
    prev_end = start - timedelta(days=1)
    prev_start = prev_end - timedelta(days=days - 1)
    day_list = [start + timedelta(days=i) for i in range(days)]
    period = {"start": start, "end": end}
    prev_period = {"start": prev_start, "end": prev_end}
    scale = days / DAYS

    def ok(value, point_in_time=False, prev=None):
        return {"status": "available", "value": value, "source": "fixture", "provenance": "synthetic",
                "as_of": end, "period": None if point_in_time else period,
                "previous": prev, "previous_period": None if prev is None else prev_period}

    def was(value, low=0.78, high=1.04):
        """The demo's previous-period value: mostly a little lower (a store that's growing)."""
        if isinstance(value, int):
            return max(0, round(value * rng.uniform(low, high)))
        return round(value * rng.uniform(low, high), 4)

    def series(values):
        return [{"day": d, "value": v} for d, v in zip(day_list, values)]

    # Traffic ---------------------------------------------------------------
    sessions = round(3148 * scale)
    weekday_weight = [1.0, 1.02, 1.05, 1.08, 1.22, 1.3, 0.94]  # Mon..Sun
    growth = [1 + 0.012 * i * DAYS / days for i in range(days)]
    daily_sessions = _split(sessions, [weekday_weight[d.weekday()] * g for d, g in zip(day_list, growth)], rng)
    channel_sessions = _split(sessions, [c[1] for c in CHANNELS], rng)
    channel_rows = []
    for (name, _, eng, ups, _), s in zip(CHANNELS, channel_sessions):
        channel_rows.append({"channel": name, "users": round(s * ups), "sessions": s,
                             "engaged_sessions": round(s * eng)})
    engaged = sum(r["engaged_sessions"] for r in channel_rows)
    users = round(sum(r["users"] for r in channel_rows) * 0.93)
    device_sessions = _split(sessions, [w for _, w in DEVICES], rng)
    region_sessions = _split(sessions, [w for _, w in REGIONS], rng)
    engagement = round(engaged / sessions, 4)

    # Funnel, orders, revenue -----------------------------------------------
    age_gate = round(sessions * 0.78)
    product_view = round(age_gate * 0.58)
    add_to_cart = round(product_view * 0.21)
    begin_checkout = round(add_to_cart * 0.55)
    orders = round(begin_checkout * 0.62)
    funnel_counts = dict(zip(FUNNEL_KEYS, [sessions, age_gate, product_view, add_to_cart, begin_checkout, orders]))

    daily_orders = _split(orders, daily_sessions, rng)
    daily_gross = [round(n * rng.uniform(49, 67), 2) for n in daily_orders]
    gross = round(sum(daily_gross), 2)
    refunds = round(gross * 0.021, 2)
    net = round(gross - refunds, 2)
    daily_net = [round(g * net / gross, 2) for g in daily_gross]
    daily_net[-1] = round(net - sum(daily_net[:-1]), 2)
    conv_weights = [s * c[4] for s, c in zip(channel_sessions, CHANNELS)]
    channel_revenue_cents = _split(round(net * 100), conv_weights, rng)
    province_orders = _split(orders, [w for _, w in REGIONS], rng)

    customers = round(orders * 0.91)
    new_customers = round(customers * 0.79)

    # Search -----------------------------------------------------------------
    clicks = round(412 * scale)
    impressions = round(18_940 * scale)
    queries = []
    for q, c, i, pos in [("nicotine pouches", 96, 5210, 21.4), ("nicotine pouches canada", 71, 2980, 14.2),
                         ("nicotine pouches alberta", 58, 1120, 6.3), ("buy nicotine pouches online", 44, 2460, 18.9),
                         ("nicotine pouches edmonton", 39, 640, 4.1), ("strong nicotine pouches", 22, 1730, 26.5)]:
        queries.append({"query": q, "clicks": round(c * scale), "impressions": max(round(i * scale), round(c * scale)),
                        "position": pos})

    # Products and email ----------------------------------------------------
    products_total = sum(n for _, n in BRANDS)
    products_published = 72
    top = []
    unit_pool = _split(round(orders * 2.4 * 0.55), [9, 7, 6, 5, 4, 3, 3, 2], rng)
    for i, units in enumerate(unit_pool, start=1):
        top.append({"name": f"Demo product {i}", "brand": BRANDS[(i - 1) % 4][0], "units": units,
                    "revenue": round(units * rng.uniform(21, 26), 2)})
    flows = []
    for name, kind, sent, open_rate, click_rate, flow_orders in FLOWS:
        sent = round(sent * scale)
        flows.append({"name": name, "kind": kind, "sent": sent, "opens": round(sent * open_rate),
                      "clicks": round(sent * click_rate), "orders": round(flow_orders * scale),
                      "revenue": round(round(flow_orders * scale) * rng.uniform(52, 64), 2)})
    email_revenue = round(sum(f["revenue"] for f in flows), 2)
    emails_sent = sum(f["sent"] for f in flows)
    emails_delivered = round(emails_sent * 0.985)
    emails_clicked = sum(f["clicks"] for f in flows)

    data = {
        "meta": {"client": "OpenTin", "site": "opentin.ca", "mode": "demo", "generated_at": now,
                 "timezone": "America/Edmonton", "notice": NOTICE, "range_days": days,
                 "window": period, "compare_window": prev_period},
        "overview": OVERVIEW,
        "traffic": {
            "users": ok(users, prev=was(users)),
            "sessions": ok(sessions, prev=was(sessions)),
            "engagement_rate": ok(engagement, prev=min(1.0, was(engagement, 0.95, 1.03))),
            "sessions_by_channel": ok(channel_rows),
            "sessions_trend": ok(series(daily_sessions)),
            "sessions_by_device": ok([{"label": n, "value": v} for (n, _), v in zip(DEVICES, device_sessions)]),
        },
        "seo": {
            "clicks": ok(clicks, prev=was(clicks, 0.6, 0.95)),
            "impressions": ok(impressions, prev=was(impressions, 0.6, 0.95)),
            "ctr": ok(round(clicks / impressions, 4), prev=was(round(clicks / impressions, 4), 0.9, 1.1)),
            "avg_position": ok(17.8, prev=24.6),
            "top_queries": ok(queries),
            "indexed_pages": ok(61, point_in_time=True),
            "discovered_not_indexed": ok(22, point_in_time=True),
            "sitemap_urls": ok(90, point_in_time=True),
            "homepage_crawlable_words": ok(436, point_in_time=True),
            "description_words_before": ok(35, point_in_time=True),
            "description_words_after": ok(240, point_in_time=True),
            "meta_chars_before": ok(70, point_in_time=True),
            "meta_chars_after": ok(155, point_in_time=True),
            "product_schema_coverage": ok({"have": 66, "total": 72}, point_in_time=True),
            "milestones": [
                {"on": start + timedelta(days=days // 9), "title": "Demo: product copy rewritten",
                 "detail": "Example milestone to show how shipped work appears on the timeline.",
                 "source": "fixture", "provenance": "synthetic"},
                {"on": start + timedelta(days=days // 2), "title": "Demo: homepage server-rendered",
                 "detail": "Example milestone.", "source": "fixture", "provenance": "synthetic"},
                {"on": start + timedelta(days=(days * 2) // 3), "title": "Demo: regional landing pages live",
                 "detail": "Example milestone.", "source": "fixture", "provenance": "synthetic"},
            ],
        },
        "funnel": {"steps": [
            {"key": k, "label": label, "count": ok(funnel_counts[k])}
            for k, label in zip(FUNNEL_KEYS, FUNNEL_LABELS)
        ]},
        "revenue": {
            "gross_sales": ok(gross, prev=round(gross * rng.uniform(0.8, 0.97), 2)),
            "refunds": ok(refunds, prev=round(refunds * rng.uniform(0.9, 1.3), 2)),
            "net_sales": ok(net, prev=round(net * rng.uniform(0.8, 0.97), 2)),
            "average_order_value": ok(round(net / orders, 2), prev=round(net / orders * rng.uniform(0.95, 1.02), 2)),
            "revenue_trend": ok(series(daily_net)),
            "revenue_by_channel": ok([{"label": c[0], "value": cents / 100}
                                      for c, cents in zip(CHANNELS, channel_revenue_cents)]),
        },
        "orders": {
            "orders": ok(orders, prev=was(orders)),
            "items_per_order": ok(2.4, prev=2.3),
            "orders_trend": ok(series(daily_orders)),
        },
        "customers": {
            "customers": ok(customers, prev=was(customers)),
            "new_customers": ok(new_customers, prev=was(new_customers)),
            "returning_customers": ok(customers - new_customers, prev=was(customers - new_customers)),
            "repeat_purchase_rate": {
                "status": "unavailable", "source": "fixture", "summary": "Needs 60+ days of orders",
                "reason": "Demo of the unavailable state: a repeat rate needs at least 60 days of order history.",
                "unblock": "Appears on its own once the store has 60+ days of paid orders.",
            },
        },
        "products": {
            "products_total": ok(products_total, point_in_time=True),
            "products_published": ok(products_published, point_in_time=True),
            "products_draft": ok(products_total - products_published, point_in_time=True),
            "products_in_stock": ok(111, point_in_time=True),
            "products_by_brand": ok([{"label": b, "value": n} for b, n in BRANDS], point_in_time=True),
            "top_products": ok(top),
        },
        "retention": {
            "subscribers": ok(1240, point_in_time=True),
            "emails_sent": ok(emails_sent, prev=was(emails_sent)),
            "emails_delivered": ok(emails_delivered, prev=was(emails_delivered)),
            "emails_clicked": ok(emails_clicked, prev=was(emails_clicked)),
            "emails_bounced": ok(emails_sent - emails_delivered, prev=was(emails_sent - emails_delivered, 0.9, 1.4)),
            "emails_complained": ok(max(0, round(emails_delivered * 0.0006))),
            "emails_unsubscribed": ok(round(emails_delivered * 0.004), prev=was(round(emails_delivered * 0.004), 0.8, 1.3)),
            "email_flows": ok(flows),
            "email_revenue": ok(email_revenue, prev=round(email_revenue * rng.uniform(0.7, 0.95), 2)),
            "email_revenue_share": ok(round(email_revenue / net, 4)),
        },
        "geography": {
            "sessions_by_region": ok([{"label": n, "value": v} for (n, _), v in zip(REGIONS, region_sessions)]),
            "orders_by_province": ok([{"label": n, "value": v} for (n, _), v in zip(REGIONS, province_orders)]),
        },
        "source_health": {"sources": [
            {"id": sid, "name": name, "state": "connected", "last_refreshed": end, "feeds": feeds,
             "detail": "Synthetic demo: a fixture stands in for this source.", "owner": None, "unblock": None}
            for sid, name, feeds in DEMO_SOURCES
        ]},
    }
    return DashboardPayload.model_validate(data)


DEMO_SOURCES = [
    ("ga4", "Google Analytics 4", ["traffic", "funnel", "geography"]),
    ("search_console", "Google Search Console", ["seo"]),
    ("woocommerce", "WooCommerce orders", ["revenue", "orders", "customers", "geography"]),
    ("email", "Email platform", ["retention"]),
    ("catalogue", "WooCommerce product export", ["products"]),
    ("page_snapshot", "Live page snapshots", ["seo"]),
]
