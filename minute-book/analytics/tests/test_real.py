"""Real mode: known values from the OpenTin evidence, and the parsers on known-good and known-bad files."""
import io
import zipfile
from datetime import date

from conftest import needs_evidence

from dashboard import real as real_mod
from dashboard import sources


@needs_evidence
def test_catalogue_matches_the_change_log(real):
    # change_log.csv 2026-09-21: "79 published / 111 drafts"; the catalogue has 190 products.
    p = real.products
    assert (p.products_total.value, p.products_published.value, p.products_draft.value) == (190, 79, 111)
    assert sum(s.value for s in p.products_by_brand.value) == 190


@needs_evidence
def test_snapshot_reader_on_a_known_capture():
    # The 2026-09-26 capture is fixed history: 67 product pages, median 219 words, homepage 13 words.
    snap = sources._snapshot(sources.config.SNAPSHOT_DIR / "live_2026-09-26_AFTER-import.csv")
    assert (snap.product_pages, snap.median_description_words, snap.homepage_words) == (67, 219, 13)


@needs_evidence
def test_real_mode_uses_the_newest_capture(real):
    before, current = sources.read_snapshots()
    s = real.seo
    assert s.description_words_before.value == 31          # handoff: 31 words before the rewrite
    assert s.meta_chars_before.status == "unavailable"      # the reconstructed 'before' has no meta
    assert s.description_words_after.as_of == current.as_of  # never an older capture
    assert s.description_words_after.value == current.median_description_words
    assert s.homepage_crawlable_words.value == current.homepage_words


@needs_evidence
def test_the_filtered_2026_09_19_export_gives_no_totals():
    # That export was filtered to /brand/cuba/: using it as site totals would be wrong.
    old = sources.parse_gsc_export(sources.config.IMPORTS_DIR / "gsc" / "gsc-performance-2026-09-19.zip")
    assert old.narrowing_filters == {"Page": "https://opentin.ca/brand/cuba/"}
    seo = real_mod._seo(old, None, None, None, {}, [])
    for k in ("clicks", "impressions", "ctr"):
        assert seo[k]["status"] == "unavailable" and "filtered" in seo[k]["reason"]


@needs_evidence
def test_real_mode_uses_the_newest_search_console_export(real):
    newest = sources.read_gsc()
    if newest.narrowing_filters:
        assert real.seo.clicks.status == "unavailable"
    else:
        assert real.seo.clicks.as_of == newest.as_of
        assert real.seo.clicks.value == sum(d[1] for d in newest.daily)


def test_nothing_from_the_store_or_email_is_faked(real):
    for m in (real.revenue.net_sales, real.orders.orders, real.customers.customers, real.retention.email_revenue):
        assert m.status == "unavailable"


# ---- Search Console parser --------------------------------------------------------------

def _gsc_zip(tmp_path, chart_rows, filters=(("Search type", "Web"), ("Date", "Last 28 days")), queries=()):
    path = tmp_path / "gsc-performance-2026-09-30.zip"
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("Chart.csv", "Date,Clicks,Impressions,CTR,Position\n" + "".join(f"{r}\n" for r in chart_rows))
        z.writestr("Filters.csv", "Filter,Value\n" + "".join(f"{k},{v}\n" for k, v in filters))
        z.writestr("Queries.csv", "Top queries,Clicks,Impressions,CTR,Position\n" + "".join(f"{q}\n" for q in queries))
    return path


def test_gsc_unfiltered_export(tmp_path):
    path = _gsc_zip(tmp_path, ["2026-09-28,2,100,2%,10", "2026-09-29,0,300,0%,20"],
                    queries=["nicotine pouches alberta,2,50,4%,8.2"])
    seo = real_mod._seo(sources.parse_gsc_export(path), None, None, None, {}, [])
    assert seo["clicks"]["value"] == 2 and seo["impressions"]["value"] == 400
    assert seo["ctr"]["value"] == 0.005
    assert seo["avg_position"]["value"] == 17.5         # (100*10 + 300*20) / 400
    assert seo["top_queries"]["value"][0]["query"] == "nicotine pouches alberta"


def test_gsc_page_filter_is_refused(tmp_path):
    path = _gsc_zip(tmp_path, ["2026-09-28,5,100,5%,3"],
                    filters=(("Search type", "Web"), ("Page", "https://opentin.ca/brand/cuba/")))
    seo = real_mod._seo(sources.parse_gsc_export(path), None, None, None, {}, [])
    assert seo["clicks"]["status"] == "unavailable"


def test_gsc_no_impressions_is_not_a_zero_ctr(tmp_path):
    path = _gsc_zip(tmp_path, ["2026-09-28,0,0,0%,0"])
    seo = real_mod._seo(sources.parse_gsc_export(path), None, None, None, {}, [])
    assert seo["ctr"]["status"] == "unavailable" and seo["avg_position"]["status"] == "unavailable"


# ---- GA4 CSV parser (sample built from GA4's documented export layout) ----------------------

GA4_SAMPLE = """# ----------------------------------------
# Traffic acquisition: Session primary channel group (Default channel group)
# ----------------------------------------
#
# Start date: 20260901
# End date: 20260928
Session primary channel group (Default channel group),Users,Sessions,Engaged sessions,Engagement rate
Organic Search,"1,020","1,200",800,0.6667
Direct,400,450,210,0.4667
Total,"1,350","1,650","1,010",0.6121

Date,Sessions
20260901,40
20260902,55
"""


def test_ga4_channel_export(tmp_path):
    folder = tmp_path / "ga4"
    folder.mkdir()
    (folder / "traffic-acquisition.csv").write_text(GA4_SAMPLE, encoding="utf-8")
    export = sources.read_ga4(folder)
    assert (export.start, export.end) == (date(2026, 9, 1), date(2026, 9, 28))
    assert [c["channel"] for c in export.channels] == ["Organic Search", "Direct"]  # totals row excluded
    assert export.total_users == 1350
    traffic, regions = real_mod._traffic(export)
    assert traffic["sessions"]["value"] == 1650
    assert traffic["engagement_rate"]["value"] == round(1010 / 1650, 4)
    assert traffic["users"]["value"] == 1350
    assert len(traffic["sessions_trend"]["value"]) == 2
    assert traffic["sessions_by_device"]["status"] == "unavailable"   # not in this export
    assert regions["status"] == "unavailable"


# Same layout as a real 2026-10 GA4 Traffic acquisition export (made-up numbers): no Users column.
GA4_NO_USERS = """# ----------------------------------------
# Traffic acquisition: Session primary channel group (Default Channel Group)
# Account: Example
# Property: \tExample
# ----------------------------------------
# \n# All Users
# Start date: 20260914
# End date: 20261011
Session primary channel group (Default Channel Group),Sessions,Engaged sessions,Engagement rate,Average engagement time per session,Events per session,Event count,Key events,Session key event rate,Total revenue
Direct,30,20,0.6666,100.5,10.1,303,0,0,0
Organic Search,5,2,0.4,5.5,6.5,13,0,0,0
"""


def test_ga4_export_without_a_users_column_never_shows_zero_users(tmp_path):
    folder = tmp_path / "ga4"
    folder.mkdir()
    (folder / "traffic.csv").write_text(GA4_NO_USERS, encoding="utf-8")
    export = sources.read_ga4(folder)
    assert [c["users"] for c in export.channels] == [None, None]
    traffic, _ = real_mod._traffic(export)
    assert traffic["sessions"]["value"] == 35
    assert traffic["engagement_rate"]["value"] == round(22 / 35, 4)
    assert traffic["users"]["status"] == "unavailable" and "no Users column" in traffic["users"]["reason"]
    from dashboard.contract import Traffic
    Traffic.model_validate(traffic)  # rows with users=None pass the contract


def test_two_exports_of_the_same_report_are_not_double_counted(tmp_path):
    import os
    folder = tmp_path / "ga4"
    folder.mkdir()
    old, new = folder / "old.csv", folder / "new.csv"
    old.write_text(GA4_SAMPLE, encoding="utf-8")
    new.write_text(GA4_SAMPLE.replace('"1,200"', '"1,300"'), encoding="utf-8")
    os.utime(old, (1_000_000_000, 1_000_000_000))  # make 'old' clearly older
    export = sources.read_ga4(folder)
    assert sum(c["sessions"] for c in export.channels) == 1300 + 450
    assert export.files == ["new.csv"]


def test_no_ga4_export_means_unavailable_not_zero():
    traffic, regions = real_mod._traffic(None)
    assert all(m["status"] == "unavailable" for m in traffic.values())
    assert regions["status"] == "unavailable"
