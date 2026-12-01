"""The synthetic demo must add up, or it would teach the wrong reading of the real thing."""
from dashboard.contract import Provenance, iter_metrics
from dashboard.fixtures import build_demo_payload


def test_everything_is_labelled_synthetic(demo):
    assert demo.meta.mode == "demo" and "Synthetic" in demo.meta.notice
    for path, m in iter_metrics(demo):
        assert m.source.value == "fixture", path
        if m.status == "available":
            assert m.provenance is Provenance.SYNTHETIC, path


def test_traffic_adds_up(demo):
    t = demo.traffic
    sessions = t.sessions.value
    assert sum(r.sessions for r in t.sessions_by_channel.value) == sessions
    assert sum(p.value for p in t.sessions_trend.value) == sessions
    assert sum(s.value for s in t.sessions_by_device.value) == sessions
    assert sum(s.value for s in demo.geography.sessions_by_region.value) == sessions
    assert t.users.value < sum(r.users for r in t.sessions_by_channel.value)  # channel users overlap


def test_funnel_orders_and_revenue_agree(demo):
    orders = demo.orders.orders.value
    assert demo.funnel.steps[-1].count.value == orders
    assert demo.funnel.steps[0].count.value == demo.traffic.sessions.value
    assert sum(p.value for p in demo.orders.orders_trend.value) == orders
    assert sum(s.value for s in demo.geography.orders_by_province.value) == orders
    r = demo.revenue
    assert abs(r.gross_sales.value - r.refunds.value - r.net_sales.value) < 0.01
    assert abs(sum(p.value for p in r.revenue_trend.value) - r.net_sales.value) < 0.01
    assert abs(sum(s.value for s in r.revenue_by_channel.value) - r.net_sales.value) < 0.01
    assert abs(r.average_order_value.value - r.net_sales.value / orders) < 0.01
    assert 0 < demo.retention.email_revenue_share.value <= 1


def test_demo_shows_the_unavailable_state(demo):
    assert demo.customers.repeat_purchase_rate.status == "unavailable"


def test_seeded(demo):
    again = build_demo_payload(end=demo.traffic.sessions.as_of)
    assert again.model_dump(exclude={"meta"}) == demo.model_dump(exclude={"meta"})
