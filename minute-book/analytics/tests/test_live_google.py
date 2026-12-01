"""The live Google mapping, tested with fake API responses (no network, no key)."""
from datetime import date

import pytest

from dashboard import live_google
from dashboard import real as real_mod
from dashboard.contract import Funnel, SourceStatus, Traffic
from dashboard.contract import FUNNEL_KEYS, FUNNEL_LABELS

START, END = date(2026, 9, 16), date(2026, 10, 13)


def test_hosted_google_credentials_stay_in_memory_and_use_read_only_scopes(monkeypatch,tmp_path):
    from google.oauth2 import service_account
    monkeypatch.setattr(live_google.config,'LIVE_GOOGLE',True)
    monkeypatch.setattr(live_google.config,'GOOGLE_KEY_FILE',tmp_path/'not-created.json')
    monkeypatch.setattr(live_google.config,'GOOGLE_CREDENTIALS_JSON','{"type":"service_account","private_key":"invented-private-key"}',raising=False)
    seen=[]
    monkeypatch.setattr(service_account.Credentials,'from_service_account_info',lambda info,scopes:seen.append((info,scopes)) or 'local-credential-object')
    assert live_google.key_ready()
    assert live_google._credentials([live_google.GA4_SCOPE])=='local-credential-object'
    assert seen[0][0]['private_key']=='invented-private-key' and seen[0][1]==[live_google.GA4_SCOPE]
    assert not (tmp_path/'not-created.json').exists()
    with pytest.raises(ValueError):live_google._credentials(['https://www.googleapis.com/auth/cloud-platform'])


def test_integrated_google_errors_do_not_expose_provider_credentials(monkeypatch):
    monkeypatch.setattr(live_google.config,'INTEGRATED',True,raising=False)
    assert 'invented-private-key' not in live_google._short(RuntimeError('invented-private-key'))


def fake_ga4(events=None, fail_events=False):
    events = {"view_item": 12, "add_to_cart": 3, "begin_checkout": 1} if events is None else events

    def run(dimensions, metrics, in_list=None, limit=100):
        match dimensions:
            case ["sessionDefaultChannelGroup"]:
                return [(["Direct"], [30, 40, 25]), (["Organic Search"], [8, 9, 4])]
            case []:
                return [([], [36])]
            case ["date"]:
                return [(["20260916"], [5]), (["20261013"], [7])]   # every other day had no sessions
            case ["deviceCategory"]:
                return [(["mobile"], [30]), (["desktop"], [19])]
            case ["region"]:
                return [(["Alberta"], [35]), (["(not set)"], [4]), (["Ontario"], [10])]
            case ["eventName"]:
                if fail_events:
                    raise RuntimeError("incompatible dimensions")
                return [([e], [n]) for e, n in events.items()]
        raise AssertionError(dimensions)
    return run


def test_ga4_mapping():
    export = live_google.build_ga4(fake_ga4(), START, END)
    assert export.source == "api" and export.total_users == 36
    assert sum(c["sessions"] for c in export.channels) == 49
    assert len(export.daily) == 28 and export.daily[0] == (START, 5) and export.daily[1] == (date(2026, 9, 17), 0)
    assert [r for r, _ in export.regions] == ["Alberta", "Ontario"]
    assert export.events == {"view_item": 12, "add_to_cart": 3, "begin_checkout": 1, "purchase": 0}
    traffic, regions = real_mod._traffic(export)
    Traffic.model_validate(traffic)
    assert traffic["users"]["value"] == 36 and traffic["sessions"]["value"] == 49
    assert traffic["engagement_rate"]["value"] == round(29 / 49, 4)
    assert "Live from the GA4 Data API" in traffic["sessions"]["note"]
    assert regions["status"] == "available"


def _funnel(export):
    traffic, _ = real_mod._traffic(export)
    store = real_mod.na("woocommerce", real_mod.STORE_NONE, real_mod.STORE_UNBLOCK)
    counts = real_mod._funnel_counts(export, traffic, store)
    return Funnel.model_validate({"steps": [{"key": k, "label": l, "count": c}
                                            for k, l, c in zip(FUNNEL_KEYS, FUNNEL_LABELS, counts)]})


def test_live_funnel_uses_event_counts():
    funnel = _funnel(live_google.build_ga4(fake_ga4(), START, END))
    by_key = {s.key: s.count for s in funnel.steps}
    assert by_key["product_view"].value == 12 and by_key["add_to_cart"].value == 3
    assert by_key["age_gate_passed"].status == "unavailable"     # still no age-gate event
    assert by_key["purchase"].status == "unavailable"            # store not live


def test_a_step_bigger_than_the_one_before_is_explained_not_bent():
    export = live_google.build_ga4(fake_ga4(events={"view_item": 4, "add_to_cart": 9, "begin_checkout": 2}), START, END)
    by_key = {s.key: s.count for s in _funnel(export).steps}
    assert by_key["add_to_cart"].status == "unavailable" and "9 sessions" in by_key["add_to_cart"].reason
    assert by_key["begin_checkout"].value == 2   # compared against the last step that could be shown


def test_event_report_failure_is_shown_not_crashed():
    export = live_google.build_ga4(fake_ga4(fail_events=True), START, END)
    assert export.events is None and "incompatible" in export.events_error
    by_key = {s.key: s.count for s in _funnel(export).steps}
    assert by_key["product_view"].summary == "Event counts failed"


def fake_gsc(run_dimensions=None):
    def run(dimensions, limit):
        match dimensions:
            case []:
                return [{"keys": [], "clicks": 6, "impressions": 120, "ctr": 0.05, "position": 21.3}]
            case ["date"]:
                return [{"keys": ["2026-10-02"], "clicks": 2, "impressions": 50, "ctr": 0.04, "position": 25.0},
                        {"keys": ["2026-10-01"], "clicks": 4, "impressions": 70, "ctr": 0.057, "position": 18.0}]
            case ["query"]:
                return [{"keys": ["zyn canada"], "clicks": 0, "impressions": 30, "ctr": 0, "position": 40.0},
                        {"keys": ["opentin"], "clicks": 5, "impressions": 20, "ctr": 0.25, "position": 1.4}]
        raise AssertionError(dimensions)
    return run


def test_gsc_uses_googles_own_totals():
    gsc = live_google.build_gsc(fake_gsc(), START, END)
    seo = real_mod._seo(gsc, None, None, None, {}, [])
    assert (seo["clicks"]["value"], seo["impressions"]["value"]) == (6, 120)
    assert seo["ctr"]["value"] == 0.05 and seo["avg_position"]["value"] == 21.3
    assert seo["clicks"]["period"] == {"start": START, "end": END}
    assert [q["query"] for q in seo["top_queries"]["value"]] == ["opentin", "zyn canada"]
    assert "Live from the Search Console API" in seo["clicks"]["note"]


def test_source_health_marks_live_sources_connected():
    ga4 = live_google.build_ga4(fake_ga4(), START, END)
    gsc = live_google.build_gsc(fake_gsc(), START, END)
    rows = real_mod._source_health(None, None, None, gsc, ga4, [])
    for row in rows[:2]:
        SourceStatus.model_validate(row)
        assert row["state"] == "connected"


def test_errors_become_reasons_and_are_not_retried_every_page_load(monkeypatch):
    calls = []

    def boom():
        calls.append(1)
        raise PermissionError("403 PERMISSION_DENIED: the caller does not have permission")

    live_google._cache.clear()
    value, error = live_google._cached("t", boom)
    again, error_again = live_google._cached("t", boom)
    assert value is None and "403" in error and error_again == error and len(calls) == 1
    live_google._cache.clear()


def test_no_live_calls_when_switched_off_or_no_key():
    assert live_google.fetch_ga4() == (None, None)   # tests run with OPENTIN_LIVE_GOOGLE=0
    assert live_google.fetch_gsc() == (None, None)
