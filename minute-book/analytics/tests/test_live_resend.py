"""The Resend mapping, tested with fake API data (no network, no key)."""
from datetime import date

from dashboard import live_resend
from dashboard import real as real_mod
from dashboard.contract import Retention, SourceStatus

START, END = date(2026, 9, 18), date(2026, 10, 15)
DOMAIN = {"name": "updates.opentin.ca", "status": "verified", "click_tracking": True}


def email(day, event):
    return {"id": f"{day}-{event}", "created_at": f"{day} 18:00:00.000000+00", "last_event": event}


EMAILS = [
    email("2026-10-10", "delivered"), email("2026-10-10", "clicked"), email("2026-10-11", "opened"),
    email("2026-10-12", "bounced"), email("2026-10-12", "complained"), email("2026-10-13", "scheduled"),
    email("2026-09-01", "delivered"), email("2026-09-02", "bounced"),   # previous window
    email("2026-06-01", "delivered"),                                   # older than both windows
]
CONTACTS = [{"unsubscribed": False}, {"unsubscribed": False}, {"unsubscribed": True}]


def test_counts_by_latest_event_in_each_window():
    s = live_resend.build_stats([DOMAIN], EMAILS, CONTACTS, START, END)
    assert s.now == {"sent": 5, "delivered": 4, "clicked": 1, "bounced": 1, "complained": 1}   # scheduled not counted
    assert s.before == {"sent": 2, "delivered": 1, "clicked": 0, "bounced": 1, "complained": 0}
    assert (s.subscribed, s.unsubscribed) == (2, 1)


def test_retention_metrics_validate_and_compare():
    s = live_resend.build_stats([DOMAIN], EMAILS, CONTACTS, START, END)
    ret = real_mod._retention(s, None)
    Retention.model_validate(ret)
    assert ret["emails_sent"]["value"] == 5 and ret["emails_sent"]["previous"] == 2
    assert ret["emails_clicked"]["value"] == 1
    assert ret["subscribers"]["value"] == 2
    assert ret["emails_unsubscribed"]["status"] == "unavailable"   # Resend doesn't say when


def test_clicks_are_not_a_fake_zero_when_tracking_is_off():
    s = live_resend.build_stats([DOMAIN | {"click_tracking": False}], EMAILS, CONTACTS, START, END)
    ret = real_mod._retention(s, None)
    assert ret["emails_clicked"]["status"] == "unavailable" and "tracking is off" in ret["emails_clicked"]["summary"]


def test_unverified_domain_is_connected_with_a_step_left():
    s = live_resend.build_stats([DOMAIN | {"status": "not_started"}], [], [], START, END)
    row = real_mod._resend_row(s, None)
    SourceStatus.model_validate(row)
    assert row["state"] == "connected" and row["unblock"] and "SiteGround" in row["unblock"]
    ret = real_mod._retention(s, None)
    assert ret["emails_sent"]["value"] == 0 and "isn't verified" in ret["emails_sent"]["note"]


def test_failure_and_no_key_are_reasons_not_crashes():
    failed = real_mod._retention(None, "Resend refused the key (401/403)")
    assert all(m["status"] == "unavailable" for m in failed.values())
    assert real_mod._resend_row(None, "boom")["state"] == "not_connected"
    assert live_resend.fetch_resend() == (None, None)   # tests run with OPENTIN_LIVE_RESEND=0


def test_resend_timestamps_become_mountain_dates():
    # 03:00 UTC on Oct 11 is still Oct 10 in Edmonton.
    assert live_resend._local_day("2026-10-11 03:00:00.000000+00") == date(2026, 10, 10)


def test_test_sends_are_never_counted():
    emails = [{"id": "1", "created_at": "2026-10-10 15:00:00.0+00", "last_event": "delivered", "test": True},
              {"id": "2", "created_at": "2026-10-10 15:00:00.0+00", "last_event": "delivered", "test": False}]
    counts = live_resend.count_emails(emails, date(2026, 10, 1), date(2026, 10, 14))
    assert counts["sent"] == 1 and counts["delivered"] == 1
