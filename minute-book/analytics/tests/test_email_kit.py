"""The email kit: UTM tagging, the fixed footer, escaping, compliance rules (bad AND clean), JSON, products, starters."""
import html
import json
import re

import pytest

from dashboard import config
from dashboard.email_kit import (SENDER, UNSUBSCRIBE_TOKEN, STARTERS, Block, EmailDraft, ProductCard, SenderSettings,
                                 can_send, check, draft_from_dict, draft_to_dict, find_products, load_products,
                                 load_sender, render_html, render_text, restock, tag_url)
from dashboard.email_kit import products as products_mod
from dashboard.email_kit import settings as settings_mod
from dashboard.email_kit.builder import ADDRESS_MARKER, PREVIEW_UNSUBSCRIBE

HAS_CATALOGUE = config.CATALOGUE_DIR.exists() and any(config.CATALOGUE_DIR.glob("wc-product-export-*.csv"))
needs_catalogue = pytest.mark.skipif(not HAS_CATALOGUE, reason="opentin-seo catalogue export not on this machine")

WITH_ADDRESS = SenderSettings(mailing_address="100 Example Street NW, Edmonton, AB T5J 0A1")
CARD = ProductCard(id="501", name="Test <Mint> & Co 10mg", brand="77", strength="Strong",
                   url="https://opentin.ca/product/test-mint-10mg/", image_url="https://opentin.ca/img/t.png",
                   price="$19.99", in_stock=True)
GONE = ProductCard(id="502", name="Sold Out 5mg", brand="Killa", strength="Normal",
                   url="https://opentin.ca/product/sold-out-5mg/", image_url=None, price=None, in_stock=False)


@pytest.fixture(autouse=True)
def no_sender_file(tmp_path, monkeypatch):
    """Tests use the default sender, whatever data/workspace/sender.json says on this machine."""
    monkeypatch.setattr(settings_mod, "SENDER_FILE", tmp_path / "absent-sender.json")


def clean_draft(**changes) -> EmailDraft:
    fields = dict(id="d1", name="Spring Picks", subject="New flavours at OpenTin",
                  preheader="A few pouches worth a look.",
                  blocks=[Block("heading", {"text": "New this week"}),
                          Block("text", {"text": "Some **new flavours** just landed.\n\nTake a look."}),
                          Block("products", {"ids": ["501"], "columns": 2}),
                          Block("button", {"label": "Shop now", "url": "https://opentin.ca/shop-2/"}),
                          Block("image", {"url": "https://opentin.ca/img/banner.png", "alt": "Tins on a table"}),
                          Block("offer", {"code": "HELLO", "headline": "Your code", "detail": "One per order."})])
    fields.update(changes)
    return EmailDraft(**fields)


def codes(issues):
    return {i.code for i in issues}


def hrefs(page: str) -> list[str]:
    return [html.unescape(h) for h in re.findall(r'href="([^"]*)"', page)]


# ---- UTM tagging ------------------------------------------------------------------

def test_tag_url_adds_the_three_utm_parameters():
    assert (tag_url("https://opentin.ca/shop-2/", "Spring Sale")
            == "https://opentin.ca/shop-2/?utm_source=resend&utm_medium=email&utm_campaign=spring-sale")
    assert tag_url("https://www.opentin.ca", "x") == "https://www.opentin.ca/?utm_source=resend&utm_medium=email&utm_campaign=x"


def test_tag_url_keeps_existing_params_and_fragment():
    out = tag_url("https://opentin.ca/shop-2/?orderby=price&filter=a%20b#top", "spring")
    assert out.startswith("https://opentin.ca/shop-2/?orderby=price&filter=a%20b&utm_source=resend")
    assert out.endswith("utm_campaign=spring#top")


def test_tag_url_never_double_tags_or_overwrites():
    once = tag_url("https://opentin.ca/cart/", "spring")
    assert tag_url(once, "spring") == once
    assert tag_url(once, "other") == once
    kept = tag_url("https://opentin.ca/?utm_campaign=launch", "spring")
    assert kept.count("utm_campaign") == 1 and "utm_campaign=launch" in kept and "utm_source=resend" in kept


@pytest.mark.parametrize("url", ["https://example.com/?a=1", "https://notopentin.ca/", "https://opentin.ca.evil.com/x",
                                 "mailto:support@opentin.ca", UNSUBSCRIBE_TOKEN, "", "/shop-2/"])
def test_tag_url_leaves_other_addresses_alone(url):
    assert tag_url(url, "spring") == url


def test_every_opentin_link_in_the_email_is_tagged_and_images_are_not():
    page = render_html(clean_draft(), products=[CARD])
    site_links = [h for h in hrefs(page) if h.startswith(("https://opentin.ca", "http://opentin.ca"))]
    assert len(site_links) >= 5   # wordmark, product name, product View, image link, button
    assert all("utm_source=resend&utm_medium=email&utm_campaign=spring-picks" in h for h in site_links)
    assert 'src="https://opentin.ca/img/banner.png"' in page          # image sources stay untouched
    explicit = render_html(clean_draft(campaign_slug="Oct Promo"), products=[CARD])
    assert "utm_campaign=oct-promo" in explicit and "utm_campaign=spring-picks" not in explicit


# ---- footer, preview, escaping -------------------------------------------------------

@pytest.mark.parametrize("draft", [clean_draft(), clean_draft(blocks=[])])
def test_footer_is_always_in_the_html(draft):
    page = render_html(draft, products=[CARD])
    assert "Nicotine is an addictive" not in page      # removed by Abdullah 2026-10-15
    assert f'href="{UNSUBSCRIBE_TOKEN}"' in page
    assert html.escape(SENDER.legal_name) in page and SENDER.city_line in page
    assert "mailto:support@opentin.ca" in page
    assert ADDRESS_MARKER not in page          # the marker is a preview-only aid


@pytest.mark.parametrize("draft", [clean_draft(), clean_draft(blocks=[])])
def test_footer_is_always_in_the_text(draft):
    text = render_text(draft, products=[CARD])
    assert "legal age" not in text
    assert f"Unsubscribe: {UNSUBSCRIBE_TOKEN}" in text
    assert "support@opentin.ca" in text


def test_preview_swaps_the_token_and_marks_the_missing_address():
    page = render_html(clean_draft(), products=[CARD], preview=True)
    assert UNSUBSCRIBE_TOKEN not in page and f'href="{PREVIEW_UNSUBSCRIBE}"' in page
    assert ADDRESS_MARKER in page
    with_address = render_html(clean_draft(), products=[CARD], sender=WITH_ADDRESS, preview=True)
    assert ADDRESS_MARKER not in with_address and "100 Example Street NW" in with_address


def test_user_text_is_escaped_and_only_bold_is_honoured():
    draft = clean_draft(subject="<script>alert(1)</script>", preheader="<img src=x onerror=alert(1)>",
                        blocks=[Block("text", {"text": "<b>raw</b> and **real bold**"}),
                                Block("heading", {"text": "Tom & <Jerry>"}),
                                Block("products", {"ids": ["501"]}),
                                Block("button", {"label": "Go", "url": "javascript:alert(1)"})])
    page = render_html(draft, products=[CARD])
    assert "<script" not in page and "&lt;script&gt;" in page
    assert "<img src=x" not in page and "&lt;b&gt;raw&lt;/b&gt;" in page
    assert re.search(r"<strong[^>]*>real bold</strong>", page)
    assert "Tom &amp; &lt;Jerry&gt;" in page and "Test &lt;Mint&gt; &amp; Co 10mg" in page
    assert "javascript:" not in page and 'href="#"' in page
    assert "Go:" not in render_text(draft, products=[CARD])   # a broken link isn't printed in the text version


def test_html_is_email_safe():
    page = render_html(clean_draft(), products=[CARD])
    for banned in ("<style", "<script", "<link", "class=", "@import", "fonts.googleapis"):
        assert banned not in page
    assert 'role="presentation"' in page and "max-width:600px" in page
    assert re.search(r'<span style="display:none[^"]*">A few pouches worth a look\.', page)   # hidden preheader
    assert 'bgcolor="#2f43f5"' in page                       # bulletproof button
    assert "border:2px solid #2f43f5" in page and ">HELLO<" in page   # offer box


def test_text_version_reads_well():
    text = render_text(clean_draft(), products=[CARD])
    assert "Shop now: https://opentin.ca/shop-2/?utm_source=resend" in text
    assert "New this week" in text and "**" not in text and "new flavours" in text
    assert "- Test <Mint> & Co 10mg (77, Strong, $19.99)" in text and "Code: HELLO" in text


# ---- compliance -----------------------------------------------------------------

def test_clean_draft_has_no_issues_at_all():
    assert check(clean_draft(), products=[CARD], sender=WITH_ADDRESS, for_real_send=True) == []


def test_subject_rules():
    assert "subject_empty" in codes(check(clean_draft(subject="  "), products=[CARD]))
    too_long = check(clean_draft(subject="x" * 91), products=[CARD])
    assert "subject_too_long" in codes(too_long) and not can_send(too_long)
    long = check(clean_draft(subject="x" * 61), products=[CARD])
    assert "subject_long" in codes(long) and can_send(long)
    assert not codes(check(clean_draft(subject="x" * 60), products=[CARD])) & {"subject_long", "subject_too_long"}


def test_empty_email_is_blocked():
    issues = check(clean_draft(blocks=[]), products=[CARD])
    assert "no_blocks" in codes(issues) and not can_send(issues)


@pytest.mark.parametrize("url,code", [("", "button_url_missing"), ("opentin dot ca", "button_url_invalid"),
                                      ("javascript:alert(1)", "button_url_invalid"), ("https://", "button_url_invalid")])
def test_bad_button_links_are_blocked(url, code):
    issues = check(clean_draft(blocks=[Block("button", {"label": "Go", "url": url})]), products=[CARD])
    assert code in codes(issues) and not can_send(issues)
    assert "Block 1 (button)" in next(i.message for i in issues if i.code == code)


@pytest.mark.parametrize("url", ["https://opentin.ca/cart/", "mailto:support@opentin.ca"])
def test_good_button_links_pass(url):
    assert not codes(check(clean_draft(blocks=[Block("button", {"label": "Go", "url": url})]))) & {
        "button_url_missing", "button_url_invalid"}


def test_unknown_product_ids_are_blocked_and_known_ones_pass():
    bad = check(clean_draft(blocks=[Block("products", {"ids": ["501", "999999"]})]), products=[CARD])
    assert "products_unknown" in codes(bad) and not can_send(bad)
    assert "999999" in next(i.message for i in bad if i.code == "products_unknown")
    good = check(clean_draft(blocks=[Block("products", {"ids": ["501"]})]), products=[CARD])
    assert "products_unknown" not in codes(good)
    gone = check(clean_draft(blocks=[Block("products", {"ids": ["502"]})]), products=[CARD, GONE])
    assert "product_out_of_stock" in codes(gone) and can_send(gone)


def test_real_send_needs_a_postal_address():
    real = check(clean_draft(), products=[CARD], for_real_send=True)
    issue = next(i for i in real if i.code == "mailing_address_missing")
    assert issue.level == "block" and "CASL requires a postal address in every commercial email" in issue.message
    assert not can_send(real)
    draft_mode = check(clean_draft(), products=[CARD])
    assert next(i for i in draft_mode if i.code == "mailing_address_missing").level == "warn" and can_send(draft_mode)
    assert can_send(check(clean_draft(), products=[CARD], sender=WITH_ADDRESS, for_real_send=True))


def test_warnings_fire_and_do_not_block():
    draft = clean_draft(preheader="", blocks=[
        Block("text", {"text": "a" * 1201}),
        *[Block("button", {"label": f"B{n}", "url": "https://opentin.ca/"}) for n in range(4)],
        Block("image", {"url": "https://opentin.ca/img/x.png", "alt": ""})])
    issues = check(draft, sender=WITH_ADDRESS)
    assert {"preheader_missing", "text_too_long", "too_many_buttons", "image_alt_missing"} <= codes(issues)
    assert all(i.level == "warn" for i in issues) and can_send(issues)
    fine = clean_draft(blocks=[Block("text", {"text": "a" * 1200}),
                               *[Block("button", {"label": "B", "url": "https://opentin.ca/"}) for _ in range(3)]])
    assert not codes(check(fine, sender=WITH_ADDRESS)) & {"text_too_long", "too_many_buttons"}


def test_wording_is_not_checked_any_more():
    # Abdullah removed the claims / youth-appeal checker on 2026-10-15; only structure, links, products and CASL remain.
    draft = clean_draft(subject="Safe, tobacco-free pouches", blocks=[Block("text", {"text": "Students love these."})])
    assert check(draft, products=[CARD], sender=WITH_ADDRESS, for_real_send=True) == []


def test_blocking_issues_come_first():
    issues = check(clean_draft(subject="", preheader="", blocks=[Block("button", {"label": "", "url": ""})]))
    levels = [i.level for i in issues]
    assert "warn" in levels and "block" in levels
    assert levels == sorted(levels, key=lambda lv: lv != "block")


# ---- JSON ------------------------------------------------------------------------

def test_json_round_trip():
    draft = clean_draft(campaign_slug="spring")
    data = json.loads(json.dumps(draft_to_dict(draft)))
    assert draft_from_dict(data) == draft
    data["blocks"][0]["data"]["text"] = "changed"
    assert draft.blocks[0].data["text"] == "New this week"   # the dict is a copy, not a view


def test_json_rejects_unknown_kinds_and_missing_ids():
    with pytest.raises(ValueError):
        draft_from_dict({"id": "x", "blocks": [{"kind": "video", "data": {}}]})
    with pytest.raises(ValueError):
        draft_from_dict({"name": "no id"})


# ---- settings ----------------------------------------------------------------------

def test_load_sender_overrides_and_ignores_bad_values(tmp_path):
    path = tmp_path / "sender.json"
    path.write_text(json.dumps({"mailing_address": "1 Test Way, Edmonton AB", "quiet_hours": [22, 7],
                                "max_emails_per_7_days": "lots", "unknown": 1}), encoding="utf-8")
    s = load_sender(path)
    assert s.mailing_address == "1 Test Way, Edmonton AB" and s.quiet_hours == (22, 7)
    assert s.max_emails_per_7_days == SENDER.max_emails_per_7_days
    path.write_text("{not json", encoding="utf-8")
    assert load_sender(path) == SENDER
    assert load_sender() == SENDER   # no file -> defaults


# ---- products ----------------------------------------------------------------------

def _fake_export(folder, sitemap):
    folder.mkdir()
    (folder / "wc-product-export-2026-01-01.csv").write_text(
        "ID,Name,Published,In stock?,Regular price,Sale price,Images,Brands,Attribute 1 name,Attribute 1 value(s)\n"
        "1,77 Cola &amp; Vanilla 10.4mg,1,1,19.99,,https://opentin.ca/a.png,77,Strength range,Strong\n"
        "2,77 Cola & Cherry 10.4mg,1,0,19.99,17.50,,77,Strength range,Normal\n"
        "3,Mystery 5mg,1,1,,,,X,,\n"
        "4,Draft Product 5mg,-1,1,9.99,,,X,,\n", encoding="utf-8")
    sitemap.write_text("url\nhttps://opentin.ca/product/77-cola-and-vanilla-10-4mg/\n"
                       "https://opentin.ca/product/77-cola-cherry-10-4mg/\nhttps://opentin.ca/about/\n",
                       encoding="utf-8")


def test_products_match_slugs_decode_names_and_fall_back(tmp_path, monkeypatch):
    folder, sitemap = tmp_path / "catalogue", tmp_path / "sitemap_urls.csv"
    _fake_export(folder, sitemap)
    monkeypatch.setattr(config, "CATALOGUE_DIR", folder)
    monkeypatch.setattr(config, "SITEMAP_CSV", sitemap)
    cards = {p.id: p for p in load_products()}
    assert set(cards) == {"1", "2", "3"}                                   # the draft is left out
    assert cards["1"].name == "77 Cola & Vanilla 10.4mg"                   # decoded once
    assert cards["1"].url == "https://opentin.ca/product/77-cola-and-vanilla-10-4mg/"   # "&" -> "and"
    assert cards["2"].url == "https://opentin.ca/product/77-cola-cherry-10-4mg/"        # "&" dropped
    assert cards["3"].url == products_mod.SHOP_URL                         # no match -> shop, never a guess
    assert (cards["1"].price, cards["2"].price, cards["3"].price) == ("$19.99", "$17.50", None)
    assert (cards["1"].strength, cards["1"].image_url, cards["2"].image_url) == ("Strong", "https://opentin.ca/a.png", None)
    assert not cards["2"].in_stock
    assert len(load_products(published_only=False)) == 4
    assert [p.id for p in find_products(["3", "4", "nope", "1"])] == ["3", "1"]   # order kept; draft + unknown skipped


@needs_catalogue
def test_products_load_from_the_real_export():
    cards = load_products()
    assert cards
    assert all(p.url.startswith("https://opentin.ca/") for p in load_products(published_only=False))
    assert any("/product/" in p.url for p in cards)
    assert not any("&amp;" in p.name for p in cards)
    ids = [p.id for p in cards[:3]]
    assert [p.id for p in find_products(ids)] == ids


# ---- starters ----------------------------------------------------------------------

@pytest.mark.parametrize("name", list(STARTERS))
def test_starters_pass_compliance_and_render(name):
    draft = STARTERS[name]()
    issues = check(draft)
    assert can_send(issues), [i.message for i in issues if i.level == "block"]
    assert codes(issues) <= {"mailing_address_missing", "products_empty"}
    page = render_html(draft)
    assert UNSUBSCRIBE_TOKEN in page
    assert draft_from_dict(draft_to_dict(draft)) == draft


def test_starter_links():
    assert "https://opentin.ca/shop-2/?utm_source=resend" in render_html(STARTERS["welcome"]())
    assert "https://opentin.ca/cart/?utm_source=resend" in render_html(STARTERS["abandoned_cart"]())
    assert "https://opentin.ca/shop-2/?utm_source=resend" in render_html(STARTERS["win_back"]())


def test_restock_picks_published_products():
    ids = next(b for b in restock().blocks if b.kind == "products").data["ids"]
    published = {p.id for p in load_products()}
    assert len(ids) <= 4 and set(ids) <= published
    if HAS_CATALOGUE:
        assert ids
