"""v1.1 logic: period-over-period change, held-back rates, next actions, setup progress, ranges."""
from datetime import date

import pytest

from dashboard import insights
from dashboard.contract import Available, DashboardPayload, iter_metrics
from dashboard.fixtures import build_demo_payload

TODAY = date(2026, 10, 13)
P = {"start": date(2026, 9, 16), "end": TODAY}
PREV = {"start": date(2026, 8, 19), "end": date(2026, 9, 15)}


def metric(value, previous):
    return Available[float](value=value, source="ga4", provenance="observed", as_of=TODAY, period=P,
                            previous=previous, previous_period=PREV if previous is not None else None)


def test_change_up_is_good_by_default():
    c = insights.change("traffic.sessions", metric(120, 100), 28)
    assert (c.text, c.tone) == ("+20.0%", "good")


def test_change_down_is_good_for_position_and_bounces():
    assert insights.change("seo.avg_position", metric(12.0, 20.0), 28).tone == "good"   # moved up the results
    assert insights.change("retention.emails_bounced", metric(9, 3), 28).tone == "bad"


def test_zero_or_missing_baseline_is_not_a_percentage():
    assert insights.change("traffic.sessions", metric(40, 0), 28).text == "Not comparable"
    assert insights.change("traffic.sessions", metric(40, None), 28) is None


def test_ratios_change_in_points():
    assert insights.change("traffic.engagement_rate", metric(0.6, 0.5), 28).text == "+10.0 pts"


def test_previous_needs_its_period():
    with pytest.raises(Exception):
        Available[float](value=1, source="ga4", provenance="observed", as_of=TODAY, previous=2)


def test_email_rates_are_held_back_on_small_sends():
    assert insights.email_rate(1, 5).startswith("held back")
    assert insights.email_rate(10, 200) == "5.0%"


def test_next_actions_come_from_the_data_and_put_the_biggest_unlock_first(real):
    actions = insights.next_actions(real)
    assert actions, "real mode has sources that aren't live yet"
    assert [a.unlocks for a in actions] == sorted((a.unlocks for a in actions), reverse=True)
    waiting = sum(1 for _, m in iter_metrics(real) if m.status == "unavailable" and m.source.value == actions[0].source_id)
    assert actions[0].unlocks == waiting


def test_setup_progress_is_computed_not_ticked(catalogue, demo):
    from dashboard.real import build_real_payload
    real = build_real_payload()
    real_steps = {s.title: s.state for s in insights.setup_steps(real)}
    assert real_steps["Resend email"] == "todo" and real_steps["Product catalogue"] == "partial"
    assert real_steps["Hosting and sign-in"] == "todo"
    demo_steps = {s.title: s.state for s in insights.setup_steps(demo)}
    assert demo_steps["Google Analytics 4"] == "done"


def test_integrated_access_is_ready_without_claiming_live_data_is_connected(demo):
    steps={step.title:step.state for step in insights.setup_steps(demo,integrated=True)}
    assert steps['OpenTin OS access']=='done' and 'Hosting and sign-in' not in steps


@pytest.mark.parametrize('slug', ['revenue', 'orders', 'customers'])
def test_missing_sales_reports_do_not_claim_the_store_takes_no_payments(real, demo, slug):
    summary = insights.page_summary(slug, real)
    assert 'reporting' in summary.lower()
    assert 'unavailable' in summary.lower()
    assert "isn't taking" not in summary
    assert 'no real sales' not in summary
    assert insights.page_summary(slug, demo) == 'Sales from the store, read-only.'


@pytest.mark.parametrize("days", [7, 28, 90])
def test_demo_ranges_stay_consistent(days):
    d = build_demo_payload(days=days)
    assert d.meta.range_days == days
    assert (d.meta.window.end - d.meta.window.start).days + 1 == days
    assert d.meta.compare_window.end < d.meta.window.start
    assert len(d.traffic.sessions_trend.value) == days
    assert sum(r.sessions for r in d.traffic.sessions_by_channel.value) == d.traffic.sessions.value
    assert d.funnel.steps[-1].count.value == d.orders.orders.value
    assert d.retention.emails_clicked.value <= d.retention.emails_delivered.value <= d.retention.emails_sent.value
    assert d.traffic.sessions.previous is not None   # headline numbers carry a comparison


def test_performance_rows_cover_every_listed_metric(real, demo):
    for payload in (real, demo):
        sections = insights.performance_sections(payload)
        assert [t for t, _ in sections][0] == "Google Analytics 4"
        for _, rows in sections:
            for r in rows:
                assert r.unavailable or r.now != "Unavailable"


def test_highlights_only_talk_about_data_that_exists(real, demo):
    demo_notes = insights.highlights(demo)
    assert any(n.startswith("Biggest mover") for n in demo_notes)
    assert any(" brings " in n for n in demo_notes)
    for n in insights.highlights(real):
        assert n and "None" not in n
    if real.traffic.sessions_by_channel.status != "available":
        assert not any(" brings " in n for n in insights.highlights(real))


def test_bad_range_is_refused():
    from dashboard.app import create_app
    client = create_app().test_client()
    assert client.get("/?range=14").status_code == 400
    assert client.get("/performance?range=90").status_code == 200
