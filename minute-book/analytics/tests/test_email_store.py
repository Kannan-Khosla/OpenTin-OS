"""Local email workspace: round trips, path safety and an address-free audit log (all in tmp_path)."""
import json
import re
import time
from datetime import datetime, timedelta

import pytest

from dashboard import email_store


@pytest.fixture
def workspace(tmp_path, monkeypatch):
    folder = tmp_path / "workspace"
    monkeypatch.setattr(email_store, "WORKSPACE_DIR", folder)
    return folder


def test_save_get_list_delete_round_trip(workspace):
    first = email_store.save("templates", {"name": "Welcome", "subject": "Hi"})
    assert re.fullmatch(r"tpl_[0-9a-f]{8}", first["id"])
    assert first["created_at"] == first["updated_at"]
    assert (workspace / "templates" / f"{first['id']}.json").exists()
    assert email_store.get("templates", first["id"]) == first

    time.sleep(0.002)
    second = email_store.save("templates", {"name": "Best sellers"})
    assert [t["id"] for t in email_store.list_items("templates")] == [second["id"], first["id"]]

    time.sleep(0.002)
    edited = email_store.save("templates", {**first, "subject": "Hello", "created_at": "ignored"})
    assert edited["created_at"] == first["created_at"]          # created_at survives edits
    assert edited["updated_at"] > first["updated_at"] and edited["subject"] == "Hello"
    assert [t["id"] for t in email_store.list_items("templates")] == [first["id"], second["id"]]

    assert email_store.delete("templates", first["id"]) is True
    assert email_store.get("templates", first["id"]) is None
    assert email_store.delete("templates", first["id"]) is False
    assert [t["id"] for t in email_store.list_items("templates")] == [second["id"]]


def test_each_kind_has_its_own_folder_and_prefix(workspace):
    assert email_store.save("campaigns", {"name": "October"})["id"].startswith("cmp_")
    assert email_store.save("automations", {"name": "Welcome"})["id"].startswith("auto_")
    assert email_store.list_items("templates") == []
    assert {p.name for p in workspace.iterdir()} == {"templates", "campaigns", "automations"}


def test_new_ids_are_unique_and_shaped():
    ids = {email_store.new_id("tpl") for _ in range(200)}
    assert len(ids) == 200 and all(re.fullmatch(r"tpl_[0-9a-f]{8}", i) for i in ids)
    with pytest.raises(ValueError):
        email_store.new_id("../x")


@pytest.mark.parametrize("bad", ["../secrets", "..\\secrets", "a/b", "a\\b", "C:evil", "..", "x.json", "", " ", None,
                                 "a" * 65])
def test_ids_that_could_escape_the_folder_are_rejected(workspace, bad):
    with pytest.raises(ValueError):
        email_store.get("templates", bad)
    with pytest.raises(ValueError):
        email_store.delete("templates", bad)
    if bad:
        with pytest.raises(ValueError):
            email_store.save("templates", {"id": bad, "name": "x"})
    assert not any(p.is_file() for p in workspace.parent.rglob("*") if p.parent == workspace.parent)


@pytest.mark.parametrize("kind", ["contacts", "../templates", "templates/..", "", None])
def test_unknown_kinds_are_rejected(workspace, kind):
    with pytest.raises(ValueError):
        email_store.list_items(kind)
    with pytest.raises(ValueError):
        email_store.save(kind, {"name": "x"})


def test_writes_are_atomic(workspace):
    saved = email_store.save("templates", {"name": "Welcome"})
    with pytest.raises(TypeError):
        email_store.save("templates", {**saved, "bad": object()})       # can't be written as JSON
    assert email_store.get("templates", saved["id"]) == saved           # the old copy is untouched
    assert list((workspace / "templates").glob("*.tmp")) == []


def test_audit_log_drops_address_fields_and_masks_addresses(workspace):
    entry = email_store.log("test_sent", email="someone@example.com", to=["delivered@resend.dev"],
                            reply_to="hi@updates.opentin.ca", recipients=["a@b.com"], template_id="tpl_1",
                            note="went to someone@example.com", recipient_count=3,
                            details={"cc": "x@y.com", "ok": True})
    for name in ("email", "to", "reply_to", "recipients"):
        assert name not in entry
    assert entry["redacted"] == ["email", "recipients", "reply_to", "to"]
    assert entry["template_id"] == "tpl_1" and entry["recipient_count"] == 3
    assert entry["note"] == "went to [address removed]" and entry["details"] == {"ok": True}
    raw = (workspace / email_store.AUDIT_FILE).read_text(encoding="utf-8")
    assert "@" not in raw
    assert email_store.read_log()[0] == entry


def test_audit_log_uses_mountain_time_and_reads_newest_first(workspace):
    for n in range(5):
        email_store.log("draft_saved", n=n)
    entries = email_store.read_log(limit=3)
    assert [e["n"] for e in entries] == [4, 3, 2]
    offset = datetime.fromisoformat(entries[0]["at"]).utcoffset()
    assert offset in (timedelta(hours=-6), timedelta(hours=-7))      # America/Edmonton, MDT or MST
    assert all(json.dumps(e) for e in entries)
    with pytest.raises(ValueError):
        email_store.log("  ")


def test_read_log_is_empty_before_anything_happens(workspace):
    assert email_store.read_log() == []
