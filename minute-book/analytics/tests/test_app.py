import re

import pytest

from dashboard import email_store, workspace
from dashboard.email_kit import settings as email_settings
from dashboard.app import PAGES, create_app
from dashboard.contract import DashboardPayload


@pytest.fixture()
def tmp_workspace(tmp_path, monkeypatch):
    monkeypatch.setattr(email_store, "WORKSPACE_DIR", tmp_path / "workspace")
    monkeypatch.setattr(workspace, "SENDER_FILE", tmp_path / "workspace" / "sender.json")
    monkeypatch.setattr(email_settings, "SENDER_FILE", tmp_path / "workspace" / "sender.json")
    return tmp_path / "workspace"


@pytest.fixture()
def client(tmp_workspace):
    """The Setup view, where every gap is on screen (the honesty tests need to see them)."""
    app = create_app()
    app.testing = True
    c = app.test_client()
    c.set_cookie("view", "setup")
    return c


@pytest.fixture()
def presenting(tmp_workspace):
    app = create_app()
    app.testing = True
    return app.test_client()     # no cookie: presenting is the default


def _csrf(client, url="/email"):
    html = client.get(url).get_data(as_text=True)
    return re.search(r'name="csrf" value="([^"]+)"', html).group(1)


@pytest.mark.parametrize("slug", [s for s, _, _, _ in PAGES])
def test_every_page_renders_without_synthetic_data(client, slug):
    resp = client.get("/" if slug == "overview" else f"/{slug}")
    assert resp.status_code == 200
    html = resp.get_data(as_text=True)
    assert resp.headers["X-Robots-Tag"].startswith("noindex")
    assert "prov-synthetic" not in html and "Synthetic demo" not in html and "Test fixture" not in html


@pytest.mark.parametrize("days", [7, 28, 90])
def test_ranges_render(client, days):
    assert client.get(f"/?range={days}").status_code == 200


def test_demo_mode_is_gone(client):
    assert client.get("/?mode=demo").status_code == 400
    assert client.get("/api/payload.json?mode=demo").status_code == 400


def test_unavailable_never_renders_a_number(client):
    # A tile shows a value if and only if its metric is available; a missing one shows its reason instead.
    from dashboard.contract import resolve
    from dashboard.real import build_real_payload
    payload = build_real_payload()
    seen_unavailable = 0
    for slug in ("traffic", "seo", "revenue", "orders", "customers", "products", "retention"):
        html = client.get(f"/{slug}").get_data(as_text=True)
        tiles = re.findall(r'<article class="tile[^"]*" id="([^"]+)">(.*?)</article>', html, re.S)
        assert tiles, slug
        for path, body in tiles:
            m = resolve(payload, path)
            assert ('class="tile-value"' in body) == (m.status == "available"), path
            if m.status != "available":
                seen_unavailable += 1
                assert m.summary in body, path
    assert seen_unavailable > 0


def test_real_values_render(client, catalogue):
    html = client.get("/products").get_data(as_text=True)
    assert re.search(r'class="tile-value">3<', html)


def test_reporting_is_read_only(client):
    assert client.post("/").status_code == 400                                   # no token: refused before routing
    assert client.post("/", data={"csrf": _csrf(client)}).status_code == 405   # with one: still no POST route
    assert client.get("/?mode=anything").status_code == 400
    assert client.get("/not-a-page").status_code == 404


def test_json_matches_the_contract(client):
    payload = DashboardPayload.model_validate_json(client.get("/api/payload.json").data)
    assert payload.meta.mode == "real"


EMAIL_PAGES = ["/email", "/email/campaigns", "/email/campaigns/new", "/email/designs", "/email/automations",
               "/email/audience", "/email/activity"]


@pytest.mark.parametrize("url", EMAIL_PAGES)
def test_email_pages_render(client, url):
    assert client.get(url).status_code == 200


def test_posts_need_the_csrf_token(client, tmp_workspace):
    assert client.post("/email/designs/new", data={"starter": "welcome"}).status_code == 400
    assert client.post("/email/designs/new", data={"starter": "welcome", "csrf": "wrong"}).status_code == 400
    assert not (tmp_workspace / "templates").exists() or not list((tmp_workspace / "templates").glob("*.json"))


def test_posts_from_another_site_are_refused(client):
    token = _csrf(client)
    resp = client.post("/email/designs/new", data={"csrf": token}, headers={"Origin": "https://evil.example"})
    assert resp.status_code == 403


def test_design_starter_edit_and_checks(client, tmp_workspace):
    token = _csrf(client)
    resp = client.post("/email/designs/new", data={"csrf": token, "starter": "welcome"})
    assert resp.status_code == 302
    item_id = resp.headers["Location"].rsplit("/", 1)[1]
    page = client.get(f"/email/designs/{item_id}").get_data(as_text=True)
    assert "Checks" in page and 'sandbox srcdoc="' in page
    # a broken button link is caught on save, and the edit is kept
    form = {"csrf": token, "action": "save", "block_count": "2", "name": "Broken", "subject": "Hi", "preheader": "x",
            "b0-kind": "text", "b0-text": "Hello.", "b1-kind": "button", "b1-label": "Shop", "b1-url": ""}
    client.post(f"/email/designs/{item_id}", data=form)
    page = client.get(f"/email/designs/{item_id}").get_data(as_text=True)
    assert "to fix" in page
    saved = email_store.get("templates", item_id)
    assert saved["blocks"][0] == {"kind": "text", "data": {"text": "Hello."}}


def test_test_form_does_not_wipe_blocks(client):
    token = _csrf(client)
    item_id = client.post("/email/designs/new", data={"csrf": token, "starter": "welcome"}).headers["Location"].rsplit("/", 1)[1]
    before = email_store.get("templates", item_id)["blocks"]
    client.post(f"/email/designs/{item_id}", data={"csrf": token, "action": "test", "inbox": "delivered"})
    assert email_store.get("templates", item_id)["blocks"] == before


def test_recipe_creates_flow_and_its_designs(client):
    token = _csrf(client)
    resp = client.post("/email/automations/new", data={"csrf": token, "recipe": "abandoned_cart"})
    assert resp.status_code == 302
    flows = email_store.list_items("automations")
    assert len(flows) == 1 and flows[0]["status"] == "draft"
    designs = email_store.list_items("templates")
    assert len(designs) == 1
    sends = [s for s in flows[0]["steps"] if s["type"] == "send_email"]
    assert sends[0]["config"]["template"]["local"] == designs[0]["id"]
    page = client.get(resp.headers["Location"]).get_data(as_text=True)
    assert "Test a path" in page and "Approve and switch on" in page
    # a dry run with no order walks to the reminder
    trail = client.get(resp.headers["Location"] + "?test=1").get_data(as_text=True)
    assert "Would send" in trail and "nothing is sent" in trail


def test_real_send_is_refused_without_every_check(client, monkeypatch):
    calls = []
    monkeypatch.setattr(workspace.ResendClient, "send_broadcast", lambda *a, **k: calls.append(a) or {})
    token = _csrf(client)
    item_id = client.post("/email/designs/new", data={"csrf": token, "starter": "welcome"}).headers["Location"].rsplit("/", 1)[1]
    resp = client.post("/email/campaigns/new", data={"csrf": token, "name": "October", "template_id": item_id})
    cmp_id = resp.headers["Location"].rsplit("/", 1)[1]
    # Approve ticked and SEND typed, but the domain isn't verified and there's no Resend draft or segment
    client.post(f"/email/campaigns/{cmp_id}", data={"csrf": token, "action": "send", "approve": "yes", "confirm": "SEND"})
    assert calls == []
    assert email_store.get("campaigns", cmp_id).get("status") == "draft"
    assert any(e["event"] == "campaign.send_refused" for e in email_store.read_log())


def test_gate_logic_needs_approve_and_the_exact_word():
    ok = [workspace.GateCheck("a", True, "")]
    assert workspace._approval({"approve": "yes", "confirm": "SEND"}, ok).is_valid()
    assert not workspace._approval({"approve": "yes", "confirm": "send"}, ok).is_valid()
    assert not workspace._approval({"confirm": "SEND"}, ok).is_valid()
    assert not workspace._approval({"approve": "yes", "confirm": "SEND"}, ok + [workspace.GateCheck("b", False, "")]).is_valid()


def test_sender_settings_validate_the_from_domain(client, tmp_workspace):
    token = _csrf(client)
    client.post("/email/sender", data={"csrf": token, "from_email": "hello@gmail.com"})
    assert not (tmp_workspace / "sender.json").exists()
    client.post("/email/sender", data={"csrf": token, "from_email": "hello@updates.opentin.ca",
                                       "mailing_address": "1 Test Way"})
    assert "1 Test Way" in (tmp_workspace / "sender.json").read_text(encoding="utf-8")


@pytest.mark.parametrize("url", ["/", "/traffic", "/seo", "/funnel", "/products", "/retention", "/sources", "/performance",
                                 "/email", "/email/automations", "/email/audience"])
def test_presenting_shows_no_gaps_and_no_fake_numbers(presenting, url):
    html = presenting.get(url).get_data(as_text=True)
    assert "No figure yet" not in html and "Needs setup" not in html and "Next actions" not in html
    assert "Why steps are missing" not in html and "Before the first real send" not in html
    assert "prov-synthetic" not in html                     # hidden is not faked: nothing synthetic appears


def test_presenting_keeps_real_values_and_hides_empty_store_pages(presenting, catalogue):
    html = presenting.get("/products").get_data(as_text=True)
    assert re.search(r'class="tile-value">3<', html)
    assert not re.search(r'class="rail-link[^"]*" href="/revenue"', presenting.get("/").get_data(as_text=True))
    assert "Nothing to show here yet" in presenting.get("/revenue").get_data(as_text=True)


def test_view_switch_sets_a_cookie_and_returns_to_the_page(presenting):
    token = _csrf(presenting, "/")
    resp = presenting.post("/view", data={"csrf": token, "view": "setup", "next": "/seo"})
    assert resp.status_code == 302 and resp.headers["Location"].endswith("/seo")
    assert "view=setup" in resp.headers["Set-Cookie"]
    assert "Next actions" in presenting.get("/").get_data(as_text=True)
    bad = presenting.post("/view", data={"csrf": token, "view": "present", "next": "//evil.example"})
    assert bad.headers["Location"].endswith("/") and "evil" not in bad.headers["Location"]
