"""AI chat: chatbot questions forwarded by the OpenTin OS gateway, stored masked, shown on /analytics/ai-chat."""
import json
from datetime import datetime, timedelta, timezone

import pytest

from dashboard import chat_log, email_store
from dashboard.app import create_app

from test_os_identity import ORIGIN, SECRET, identity, request


def stamp(minutes_ago=5):
    return (datetime.now(timezone.utc) - timedelta(minutes=minutes_ago)).strftime("%Y-%m-%dT%H:%M:%SZ")


@pytest.fixture
def integrated(tmp_path, monkeypatch):
    from dashboard.database_store import DatabaseStore
    backend = DatabaseStore("sqlite:///" + str(tmp_path / "analytics.sqlite")); backend.initialize()
    monkeypatch.setattr(email_store, "backend", None)
    monkeypatch.setattr(chat_log, "backend", None)
    app = create_app(os_secret=SECRET, public_origin=ORIGIN, database_store=backend)
    app.testing = True
    yield app.test_client(), backend
    backend.close(); email_store.backend = None; chat_log.backend = None


def ingest(client, body, key=None, content_type="application/json"):
    data = body if isinstance(body, (bytes, str)) else json.dumps(body)
    return client.post("/internal/chat-questions", data=data,
                       headers={"Authorization": "Bearer " + (key or chat_log.ingest_key(SECRET)),
                                "Content-Type": content_type, "Host": "os.opentin.ca"},
                       environ_overrides={"SCRIPT_NAME": "/analytics", "wsgi.url_scheme": "https"})


def test_clean_entry_masks_and_refuses_bad_fields():
    entry = chat_log.clean_entry({"at": stamp(), "question": "email me at a.b@x.com or 403-555-1234, T2P 1J9\x00",
                                  "outcome": "answered", "tools": ["search_products"], "products_shown": [12, 34],
                                  "offered_page": "https://opentin.ca/product/zyn/", "session": "abcd1234efgh",
                                  "handoff": True, "latency_ms": 900, "ip": "1.2.3.4", "reply": "secret"})
    assert entry["question"] == "email me at [email] or [phone], [postal code]"
    assert "ip" not in entry and "reply" not in entry and entry["handoff"] is True
    for bad in [{"question": "hi"}, {"at": stamp(), "question": " "}, {"at": stamp(-60), "question": "hi"},
                {"at": stamp(), "question": "hi", "outcome": "pwned"},
                {"at": stamp(), "question": "hi", "offered_page": "https://evil.example/x"},
                {"at": stamp(), "question": "hi", "products_shown": ["1"]},
                {"at": stamp(), "question": "hi", "session": "<script>"}, ["not", "a", "dict"]]:
        with pytest.raises(ValueError):
            chat_log.clean_entry(bad)
    assert len(chat_log.clean_entry({"at": stamp(), "question": "q" * 900})["question"]) == 300


def test_ingest_needs_the_derived_key_and_stores_masked_entries(integrated):
    client, backend = integrated
    good = {"at": stamp(), "question": "is zyn in stock? call 587 555 0000", "outcome": "answered", "session": "abcd1234efgh"}
    assert ingest(client, good, key="0" * 64).status_code == 404
    assert ingest(client, good, key=SECRET).status_code == 404
    assert ingest(client, "question=hi", content_type="application/x-www-form-urlencoded").status_code == 415
    assert ingest(client, b"{not json").status_code == 400
    assert ingest(client, {"at": stamp(), "question": ""}).status_code == 400
    assert ingest(client, "x" * 9000).status_code in (413, 415)
    assert backend.read_chats("2000-01-01T00:00:00Z") == []
    assert ingest(client, good).status_code == 201
    rows = backend.read_chats("2000-01-01T00:00:00Z")
    assert len(rows) == 1 and rows[0]["question"] == "is zyn in stock? call [phone]"


def test_staff_page_lists_questions_newest_first_with_totals(integrated):
    client, _ = integrated
    ingest(client, {"at": stamp(90), "question": "older <b>question</b>", "outcome": "answered", "session": "aaaa1111bbbb"})
    ingest(client, {"at": stamp(5), "question": "newest question", "outcome": "fallback", "session": "aaaa1111bbbb",
                    "handoff": True, "products_shown": [5]})
    ingest(client, {"at": stamp(60 * 24 * 40), "question": "forty days ago", "outcome": "answered"})
    assert client.get("/ai-chat").status_code == 401           # staff sign-in still required
    page = request(client, "/ai-chat")
    assert page.status_code == 200
    html = page.get_data(as_text=True)
    assert html.index("newest question") < html.index("older &lt;b&gt;question&lt;/b&gt;")
    assert "<b>question</b>" not in html and "forty days ago" not in html
    assert "Safe fallback" in html and "sent to contact page" in html
    assert "/analytics/ai-chat" in html                         # in the menu
    wide = request(client, "/ai-chat?range=90").get_data(as_text=True)
    assert "forty days ago" in wide
    assert request(client, "/ai-chat?range=13").status_code == 400


def test_page_without_questions_explains_what_will_appear(integrated):
    client, _ = integrated
    html = request(client, "/ai-chat").get_data(as_text=True)
    assert "No questions yet" in html


def test_post_through_staff_identity_cannot_reach_ingest_without_key(integrated):
    client, backend = integrated
    body = json.dumps({"at": stamp(), "question": "hi"}).encode()
    response = client.post("/internal/chat-questions", data=body,
                           headers={"X-OpenTin-Analytics-Identity": identity("/internal/chat-questions", "POST", body),
                                    "Content-Type": "application/json", "Origin": ORIGIN, "Host": "os.opentin.ca"},
                           environ_overrides={"SCRIPT_NAME": "/analytics", "wsgi.url_scheme": "https"})
    assert response.status_code == 404
    assert backend.read_chats("2000-01-01T00:00:00Z") == []
