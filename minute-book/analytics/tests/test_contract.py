"""The contract's guarantees, each tested against known-bad input so we know the check can fail."""
from datetime import date

import pytest
from pydantic import ValidationError

from dashboard.contract import Available, DashboardPayload, Funnel, Unavailable, iter_metrics

TODAY = date(2026, 9, 28)


def test_unavailable_needs_a_real_reason():
    with pytest.raises(ValidationError):
        Unavailable(source="ga4", summary="GA4 off", reason="nope")
    with pytest.raises(ValidationError):
        Unavailable(source="ga4", reason="GA4 is not connected yet at all.")  # no summary
    Unavailable(source="ga4", summary="GA4 off", reason="GA4 is not connected yet at all.")


def test_available_needs_source_provenance_and_date():
    with pytest.raises(ValidationError):
        Available[int](value=0, source="ga4", provenance="observed")  # no as_of
    with pytest.raises(ValidationError):
        Available[int](value=0, as_of=TODAY, provenance="observed")  # no source


def test_synthetic_only_from_fixtures():
    with pytest.raises(ValidationError):
        Available[int](value=5, source="ga4", provenance="synthetic", as_of=TODAY)
    with pytest.raises(ValidationError):
        Available[int](value=5, source="fixture", provenance="observed", as_of=TODAY)


def _swap(payload, section, field, new):
    data = payload.model_dump()
    data[section][field] = new
    return data


def test_real_mode_rejects_a_synthetic_value(real):
    fake = {"status": "available", "value": 0, "source": "fixture", "provenance": "synthetic", "as_of": TODAY}
    with pytest.raises(ValidationError, match="real mode must never contain synthetic"):
        DashboardPayload.model_validate(_swap(real, "traffic", "sessions", fake))


def test_demo_mode_rejects_a_real_value(demo):
    real_value = {"status": "available", "value": 10, "source": "ga4", "provenance": "observed", "as_of": TODAY}
    with pytest.raises(ValidationError, match="demo mode may only contain synthetic"):
        DashboardPayload.model_validate(_swap(demo, "traffic", "sessions", real_value))


def test_demo_needs_its_notice(demo):
    data = demo.model_dump()
    data["meta"]["notice"] = None
    with pytest.raises(ValidationError, match="notice"):
        DashboardPayload.model_validate(data)


def test_overview_paths_must_resolve(demo):
    data = demo.model_dump()
    data["overview"]["tiles"][0]["metric"] = "traffic.not_a_metric"
    with pytest.raises(ValidationError):
        DashboardPayload.model_validate(data)


def test_funnel_cannot_grow(demo):
    steps = demo.model_dump()["funnel"]["steps"]
    steps[3]["count"]["value"] = steps[0]["count"]["value"] + 1
    with pytest.raises(ValidationError, match="larger than an earlier step"):
        Funnel.model_validate({"steps": steps})


def test_rows_obey_their_own_rules():
    from dashboard.contract import ChannelRow, EmailFlowRow, QueryRow
    with pytest.raises(ValidationError):
        ChannelRow(channel="Direct", users=1, sessions=5, engaged_sessions=6)
    with pytest.raises(ValidationError):
        QueryRow(query="x", clicks=3, impressions=2, position=4.0)
    with pytest.raises(ValidationError):
        EmailFlowRow(name="x", kind="flow", sent=10, opens=11, clicks=1, orders=0, revenue=0)


def test_every_real_metric_is_backed_or_explained(real):
    for path, m in iter_metrics(real):
        if m.status == "available":
            assert m.source.value != "fixture" and m.as_of, path
        else:
            assert len(m.reason) >= 12 and m.summary, path


def test_json_round_trip(demo, real):
    for payload in (demo, real):
        again = DashboardPayload.model_validate_json(payload.model_dump_json())
        assert again == payload
