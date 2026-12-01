"""Build the REAL payload from local evidence. Nothing here is invented.

Every metric is either read from a file (observed), taken from a hand-recorded
observation with its date (manual), or Unavailable with the reason and the unblock.
It re-reads the files on every call, so dropping a new export into data/imports/
and refreshing the page updates the dashboard.
"""
from datetime import date, datetime
from zoneinfo import ZoneInfo

from . import config, live_google, live_resend, live_sales, sources
from .contract import DashboardPayload, FUNNEL_KEYS, FUNNEL_LABELS
from .overview import OVERVIEW

# Why a metric is missing: (summary for a tile, full reason). Facts as of 2026-09-28; see the project card.
GA4_NONE = ("GA4 reporting not connected",
            "Google Analytics reporting is not connected to this workspace, and no approved export is available.")
GA4_UNBLOCK = ("Quick: export GA4 Reports > Acquisition > Traffic acquisition (and Demographics > Region) as CSV "
               "into data/imports/ga4/. Live: a service account with Viewer access (an owner’s approval).")
STORE_NONE = ("Sales reporting not connected",
              "No verified sales reporting feed is connected to Analytics. This does not mean the store has no sales. "
              "Use Minute Book for recorded financial transactions.")
STORE_UNBLOCK = "Save approved WooCommerce credentials in Minute Book Settings and enable read-only Analytics reporting. Reporting does not enable payments or stock writes."
EMAIL_NONE = ("Resend reporting not connected",
              "No verified email reporting source is connected to this workspace. Existing provider activity is not counted until reporting is configured.")
EMAIL_UNBLOCK = ("OpenTin owner: create the Resend account and a key. Store administrator: add Resend's DNS records for opentin.ca "
                 "at SiteGround. OpenTin owner: OK the first real send and the consent wording.")
EVENTS_UNBLOCK = ("Connect the GA4 Data API (event counts can't come from the channel CSV). "
                  "Service account with Viewer access, an owner’s approval.")
VIEW_ITEM = ("GA4 not connected yet",
             "Product pages send the view_item event (verified 2026-09-28 through the GTM4WP container), "
             "but GA4 isn't connected to the dashboard, so the count can't be read here.")
UNVERIFIED = ("Event not verified yet",
              "The GTM container has a tag for this event, but nobody has confirmed it fires (that needs a cart "
              "action on the live store), and GA4 isn't connected to the dashboard.")
UNVERIFIED_UNBLOCK = ("Confirm the event in GA4 DebugView (a test cart on the live store needs an owner’s approval), "
                      "then connect the GA4 Data API.")
GATE = ("Age gate not tracked",
        "There's no age-gate event in GA4 (none seen in the 2026-09-28 tag check), so nobody can see how many "
        "visitors pass the gate or leave at it.")
GATE_UNBLOCK = "Store administrator: add age_gate_shown / age_gate_passed events."
GSC_UNBLOCK = ("Export Search Console > Performance > Search results (last 28 days, no page or query filter) "
               "into data/imports/gsc/. Live: Search Console API through a service account.")


def na(source: str, why: tuple[str, str], unblock: str | None = None) -> dict:
    summary, reason = why
    return {"status": "unavailable", "source": source, "summary": summary, "reason": reason, "unblock": unblock}


def ok(value, source: str, as_of: date, provenance: str = "observed", period=None, note=None,
       previous=None, previous_period=None) -> dict:
    return {"status": "available", "value": value, "source": source, "provenance": provenance,
            "as_of": as_of, "period": period, "note": note,
            "previous": previous if previous_period else None, "previous_period": previous_period if previous is not None else None}


def _span(window) -> dict | None:
    return {"start": window[0], "end": window[1]} if window else None


def build_real_payload(days: int = config.LIVE_WINDOW_DAYS) -> DashboardPayload:
    now = datetime.now(ZoneInfo(config.TIMEZONE)).replace(microsecond=0, tzinfo=None)
    catalogue = sources.read_catalogue()
    before, current = sources.read_snapshots()
    sitemap = sources.read_sitemap()
    gsc_live, gsc_error = live_google.fetch_gsc(days)
    ga4_live, ga4_error = live_google.fetch_ga4(days)
    resend, resend_error = live_resend.fetch_resend(days)
    sales, sales_error = live_sales.fetch_sales(days)
    window = live_google.window(days)
    gsc = gsc_live or sources.read_gsc()      # live API first; the newest file export if that's unavailable
    ga4 = ga4_live or sources.read_ga4()
    observations = sources.read_observations()
    milestones = sources.read_milestones()

    traffic, geo_sessions = _traffic(ga4)
    store = na("woocommerce", (STORE_NONE[0],sales_error or STORE_NONE[1]), STORE_UNBLOCK)
    purchase = na('ga4',('Purchase sessions not connected','Sales orders and counter purchases are not website sessions. A verified GA4 purchase-session report is required for this funnel step.'),EVENTS_UNBLOCK) if sales else store

    data = {
        "meta": {"client": "OpenTin", "site": "opentin.ca", "mode": "real", "generated_at": now,
                 "timezone": config.TIMEZONE, "notice": None, "range_days": days,
                 "window": _span(window), "compare_window": _span(live_google.previous_window(*window))},
        "overview": OVERVIEW,
        "traffic": traffic,
        "seo": _seo(gsc, before, current, sitemap, observations, milestones),
        "funnel": {"steps": [
            {"key": k, "label": label, "count": count}
            for k, label, count in zip(FUNNEL_KEYS, FUNNEL_LABELS, _funnel_counts(ga4, traffic, purchase))
        ]},
        "revenue": sales.revenue.model_dump() if sales else {k: store for k in ("gross_sales", "refunds", "net_sales", "average_order_value", "revenue_trend")}
                   | {"revenue_by_channel": na("ga4", ("Needs orders and GA4 events",
                                                       "A verified GA4 purchase-revenue report is required for sales attribution by traffic channel."),
                                               STORE_UNBLOCK)},
        "orders": sales.orders.model_dump() if sales else {k: store for k in ("orders", "items_per_order", "orders_trend")},
        "customers": sales.customers.model_dump() if sales else {k: store for k in ("customers", "new_customers", "returning_customers", "repeat_purchase_rate")},
        "products": _products(catalogue, store) | ({"top_products": sales.topProducts.model_dump()} if sales else {}),
        "retention": _retention(resend, resend_error),
        "geography": {"sessions_by_region": geo_sessions, "orders_by_province": sales.ordersByProvince.model_dump() if sales else store},
        "source_health": {"sources": _source_health(catalogue, current, sitemap, gsc, ga4, milestones,
                                                    ga4_error, gsc_error, resend, resend_error,sales,sales_error)},
    }
    return DashboardPayload.model_validate(data)


def _funnel_counts(ga4, traffic, store):
    """Sessions -> age gate -> product view -> add to cart -> checkout -> purchase.

    Live GA4 event counts fill the middle steps. A step that's bigger than the step before it
    (e.g. add-to-cart straight from the shop list) can't be drawn as a funnel, so it's shown as
    unavailable with the real number in the reason instead of being bent to fit."""
    gate = na("ga4", GATE, GATE_UNBLOCK)
    if ga4 is None or ga4.source != "api" or ga4.events is None:
        why = VIEW_ITEM
        if ga4 is not None and ga4.source == "api" and ga4.events_error:
            why = ("Event counts failed", f"GA4 is connected but the event report failed: {ga4.events_error}")
        return [traffic["sessions"], gate, na("ga4", why, EVENTS_UNBLOCK),
                na("ga4", UNVERIFIED, UNVERIFIED_UNBLOCK), na("ga4", UNVERIFIED, UNVERIFIED_UNBLOCK), store]

    period = {"start": ga4.start, "end": ga4.end}
    unconfirmed = " The tag hasn't been confirmed to fire yet, so a low number may be tracking, not behaviour."
    steps = [
        ("view_item", "Sessions with a view_item event (GA4 Data API)."),
        ("add_to_cart", "Sessions with an add_to_cart event (GA4 Data API)." + unconfirmed),
        ("begin_checkout", "Sessions with a begin_checkout event (GA4 Data API)." + unconfirmed),
    ]
    counts = [traffic["sessions"], gate]
    previous = traffic["sessions"]["value"] if traffic["sessions"]["status"] == "available" else None
    for event, note in steps:
        value = ga4.events.get(event, 0)
        if previous is not None and value > previous:
            counts.append(na("ga4", ("Doesn't fit the funnel order",
                                     f"GA4 counted {value} sessions with {event}, more than the {previous} at the step "
                                     "before (for example, adding to cart straight from the shop list), so it can't "
                                     "be drawn as the next funnel step."), None))
            continue
        counts.append(ok(value, "ga4", ga4.end, period=period, note=note))
        previous = value
    counts.append(store)
    return counts


def _traffic(ga4):
    if ga4 is None:
        missing = na("ga4", GA4_NONE, GA4_UNBLOCK)
        return {k: missing for k in ("users", "sessions", "engagement_rate", "sessions_by_channel",
                                     "sessions_trend", "sessions_by_device")}, missing

    as_of = ga4.end or sources.today()
    period = {"start": ga4.start, "end": ga4.end} if ga4.start and ga4.end else None
    note = ("Live from the GA4 Data API (read-only), refreshed every 10 minutes." if ga4.source == "api"
            else "Imported from a GA4 CSV export: " + ", ".join(ga4.files))

    prev = ga4.previous or {}
    prev_period = _span(ga4.previous_window)

    def got(value, previous=None):
        return ok(value, "ga4", as_of, period=period, note=note, previous=previous, previous_period=prev_period)

    def missing(what):
        return na("ga4", ("Not in the GA4 export", f"The imported GA4 export has no {what} table."),
                  f"Export the GA4 report that has {what} as CSV into data/imports/ga4/.")

    sessions = sum(c["sessions"] for c in ga4.channels)
    has_engaged = bool(ga4.channels) and all(c["engaged_sessions"] is not None for c in ga4.channels)
    engaged = sum(c["engaged_sessions"] for c in ga4.channels) if has_engaged else None
    if ga4.total_users is not None:
        users = got(ga4.total_users, prev.get("users"))
    elif ga4.channels and not ga4.has_users_column:
        users = na("ga4", ("Not in the GA4 export",
                           "The Traffic acquisition export has no Users column, so visitors can't be counted from it."),
                   "Connect the GA4 Data API (docs/CONNECTING-DATA.md, level 2); it reports users directly.")
    else:
        users = na("ga4", ("GA4 export has no total row",
                           "The GA4 export has no total row, and channel users overlap, so they can't be added up."),
                   "Export the channel report with its totals row, or connect the GA4 Data API.")
    traffic = {
        "sessions": got(sessions, prev.get("sessions")) if ga4.channels else missing("channel"),
        "engagement_rate": (got(round(engaged / sessions, 4),
                                round(prev["engaged"] / prev["sessions"], 4) if prev.get("sessions") else None)
                            if sessions and engaged is not None else missing("engaged sessions")),
        "sessions_by_channel": got(sorted(ga4.channels, key=lambda c: -c["sessions"])) if ga4.channels else missing("channel"),
        "users": users,
        "sessions_trend": got([{"day": d, "value": v} for d, v in sorted(ga4.daily)]) if ga4.daily else missing("date"),
        "sessions_by_device": got([{"label": d, "value": v} for d, v in ga4.devices]) if ga4.devices else missing("device category"),
    }
    regions = (got([{"label": r, "value": v} for r, v in sorted(ga4.regions, key=lambda x: -x[1])])
               if ga4.regions else missing("region"))
    return traffic, regions


def _seo(gsc, before, current, sitemap, observations, milestones):
    seo = {}
    perf_keys = ("clicks", "impressions", "ctr", "avg_position", "top_queries")
    if gsc is None:
        why = ("No Search Console export", "No Search Console export has been imported.")
        seo |= {k: na("search_console", why, GSC_UNBLOCK) for k in perf_keys}
    elif gsc.narrowing_filters:
        filters = "; ".join(f"{k} = {v}" for k, v in gsc.narrowing_filters.items())
        why = ("Search Console export was filtered",
               f"The only Search Console export on file ({gsc.as_of}) was filtered ({filters}), "
               "so it can't give site-wide totals.")
        seo |= {k: na("search_console", why, GSC_UNBLOCK) for k in perf_keys}
    elif not gsc.daily:
        why = ("No Search Console data yet", f"The Search Console export of {gsc.as_of} has no performance rows yet.")
        seo |= {k: na("search_console", why, GSC_UNBLOCK) for k in perf_keys}
    else:
        live = gsc.totals is not None
        if live:  # the API gives Google's own totals, so they match the Search Console screen exactly
            clicks, impressions, ctr, position = gsc.totals
            period = {"start": gsc.period[0], "end": gsc.period[1]}
        else:
            clicks = sum(d[1] for d in gsc.daily)
            impressions = sum(d[2] for d in gsc.daily)
            ctr = clicks / impressions if impressions else 0.0
            position = sum(d[2] * d[3] for d in gsc.daily) / impressions if impressions else 0.0
            period = {"start": min(d[0] for d in gsc.daily), "end": max(d[0] for d in gsc.daily)}
        source_note = ("Live from the Search Console API (read-only), refreshed every 10 minutes." if live
                       else f"From the file export {gsc.file}.")

        p_clicks, p_impr, p_ctr, p_pos = gsc.previous_totals or (None, None, None, None)
        prev_period = _span(gsc.previous_window)

        def got(value, note=None, previous=None):
            return ok(value, "search_console", gsc.as_of, period=period,
                      note=f"{note} {source_note}" if note else source_note,
                      previous=previous, previous_period=prev_period)
        seo["clicks"] = got(clicks, previous=p_clicks)
        seo["impressions"] = got(impressions, previous=p_impr)
        if impressions:
            had_impressions = bool(p_impr)  # with no impressions before, CTR and position had no value
            seo["ctr"] = got(round(ctr, 4), previous=round(p_ctr, 4) if had_impressions else None)
            seo["avg_position"] = got(round(max(position, 1.0), 1),
                                      None if live else "Impression-weighted across days.",
                                      previous=round(max(p_pos, 1.0), 1) if had_impressions else None)
        else:
            why = ("No impressions yet", "No impressions in the export period, so CTR and position are undefined.")
            seo["ctr"] = na("search_console", why, GSC_UNBLOCK)
            seo["avg_position"] = na("search_console", why, GSC_UNBLOCK)
        seo["top_queries"] = got([{"query": q, "clicks": c, "impressions": i, "position": max(p, 1.0)}
                                  for q, c, i, p in gsc.queries[:10]],
                                 "Google hides rare queries, so these don't add up to the site totals.")

    seo["indexed_pages"] = na("search_console", ("Not recorded yet",
                                                 "The indexed page count hasn't been recorded from Search Console yet."),
                              "Record Indexing > Pages > Indexed in data/manual/observations.csv, or connect the API.")
    obs = observations.get("seo.discovered_not_indexed")
    seo["discovered_not_indexed"] = (
        ok(int(obs["value"]), obs["source"], date.fromisoformat(obs["as_of"]), "manual", note=obs["note"])
        if obs else na("search_console", ("Not recorded yet", "Not recorded from Search Console yet."),
                       "Record Indexing > Pages > 'Discovered - currently not indexed' in data/manual/observations.csv."))

    seo["sitemap_urls"] = (ok(sitemap[0], "sitemap", sitemap[1], note="Unique URLs in the last sitemap capture.")
                           if sitemap else na("sitemap", ("No sitemap capture", "No sitemap capture found."),
                                              "Run fetch_sitemap.py in opentin-seo."))

    snap_missing = na("page_snapshot", ("No page snapshot", "No live-page snapshot found."),
                      "Run snapshot_live.py in opentin-seo.")
    if current:
        cur_note = f"Median across {current.product_pages} live product pages captured by snapshot_live.py."
        seo["homepage_crawlable_words"] = (ok(current.homepage_words, "page_snapshot", current.as_of,
                                              note="Words in the homepage HTML before any JavaScript runs.")
                                           if current.homepage_words is not None else snap_missing)
        seo["description_words_after"] = ok(current.median_description_words, "page_snapshot", current.as_of, note=cur_note)
        seo["meta_chars_after"] = (ok(current.median_meta_chars, "page_snapshot", current.as_of, note=cur_note)
                                   if current.median_meta_chars is not None else snap_missing)
        seo["product_schema_coverage"] = ok({"have": current.schema_have, "total": current.product_pages},
                                            "page_snapshot", current.as_of)
    else:
        for k in ("homepage_crawlable_words", "description_words_after", "meta_chars_after", "product_schema_coverage"):
            seo[k] = snap_missing
    if before:
        b_note = (f"Median across {before.product_pages} product pages"
                  + (", reconstructed from the WooCommerce export (not a live capture)." if before.reconstructed else "."))
        b_source = "catalogue" if before.reconstructed else "page_snapshot"
        seo["description_words_before"] = ok(before.median_description_words, b_source, before.as_of, note=b_note)
        seo["meta_chars_before"] = (ok(before.median_meta_chars, b_source, before.as_of, note=b_note)
                                    if before.median_meta_chars is not None else
                                    na("page_snapshot", ("Not in the before snapshot",
                                                         "The 'before' snapshot was rebuilt from the WooCommerce export, "
                                                         "which doesn't include the live meta descriptions."),
                                       "Nothing to unblock: the old meta can't be re-captured after the import."))
    else:
        seo["description_words_before"] = seo["meta_chars_before"] = snap_missing

    seo["milestones"] = [{"on": date.fromisoformat(m["on"]), "title": m["title"], "detail": m["detail"],
                          "source": "change_log", "provenance": "manual"} for m in milestones]
    return seo


def _products(cat, store):
    if cat is None:
        missing = na("catalogue", ("No product export", "No WooCommerce product export found."),
                     "Export Products from WooCommerce into opentin-seo/evidence/catalogue/.")
        return {k: missing for k in ("products_total", "products_published", "products_draft",
                                     "products_in_stock", "products_by_brand")} | {"top_products": store}
    note = f"From {cat.file}."
    return {
        "products_total": ok(cat.total, "catalogue", cat.as_of, note=note),
        "products_published": ok(cat.published, "catalogue", cat.as_of, note=note),
        "products_draft": ok(cat.draft, "catalogue", cat.as_of, note=note),
        "products_in_stock": ok(cat.in_stock, "catalogue", cat.as_of,
                                note=note + " A WooCommerce stock flag, not a physical count."),
        "products_by_brand": ok([{"label": b, "value": n} for b, n in cat.by_brand], "catalogue", cat.as_of, note=note),
        "top_products": store,
    }


def _live_note(error: str | None) -> str:
    if error:
        return f" Live connection failed, so this is the newest file export instead: {error}"
    if not live_google.key_ready():
        return " Live connection not set up yet (no service-account key file; docs/CONNECTING-DATA.md, level 2)."
    return ""


def _source_health(cat, snap, sitemap, gsc, ga4, milestones, ga4_error=None, gsc_error=None,
                   resend=None, resend_error=None,sales=None,sales_error=None):
    live_unblock = (("Fix the live connection: " + (ga4_error or gsc_error)) if (ga4_error or gsc_error) else
                    "Set up the live Google connection (docs/CONNECTING-DATA.md, level 2): about 20 minutes, "
                    "then it refreshes itself. Until then, newer exports dropped into data/imports/ show on refresh.")
    if ga4 and ga4.source == "api":
        ga4_row = {"state": "connected", "last_refreshed": sources.today(),
                   "detail": f"Live through the GA4 Data API (read-only service account): {ga4.start} to {ga4.end}, "
                             "refreshed every 10 minutes.", "unblock": None}
    elif ga4:
        ga4_row = {"state": "manual_import", "last_refreshed": ga4.end or sources.today(),
                   "detail": f"Imported from {', '.join(ga4.files)}." + _live_note(ga4_error), "unblock": live_unblock}
    else:
        ga4_row = {"state": "not_connected", "last_refreshed": None,
                   "detail": "The site tag is live and GTM4WP sends ecommerce events (view_item verified 2026-09-28), "
                             "but the dashboard has no live connection and no export imported." + _live_note(ga4_error),
                   "unblock": GA4_UNBLOCK}

    if gsc and gsc.totals is not None:
        gsc_row = {"state": "connected", "last_refreshed": sources.today(),
                   "detail": f"Live through the Search Console API (read-only service account): "
                             f"{gsc.period[0]} to {gsc.period[1]}, refreshed every 10 minutes.", "unblock": None}
    elif gsc and gsc.narrowing_filters:
        filters = "; ".join(f"{k} = {v}" for k, v in gsc.narrowing_filters.items())
        gsc_row = {"state": "manual_import", "last_refreshed": gsc.as_of,
                   "detail": f"Export {gsc.file} is filtered ({filters}), so it gives no site totals."
                             + _live_note(gsc_error), "unblock": live_unblock}
    elif gsc:
        gsc_row = {"state": "manual_import", "last_refreshed": gsc.as_of,
                   "detail": f"Imported from {gsc.file}." + _live_note(gsc_error), "unblock": live_unblock}
    else:
        gsc_row = {"state": "not_connected", "last_refreshed": None,
                   "detail": "No export imported yet." + _live_note(gsc_error), "unblock": live_unblock}

    return [
        {"id": "ga4", "name": "Google Analytics 4", "feeds": ["traffic", "funnel", "geography"],
         "owner": "OpenTin owner", **ga4_row},
        {"id": "search_console", "name": "Google Search Console", "feeds": ["seo"], "owner": "OpenTin owner", **gsc_row},
        {"id": "woocommerce", "name": "WooCommerce orders", "state": "connected" if sales else "not_connected", "last_refreshed": sales.asOf.date() if sales else None,
         "feeds": ["revenue", "orders", "customers", "products", "geography"],
         "detail": sales.detail if sales else sales_error or STORE_NONE[1], "unblock": None if sales else STORE_UNBLOCK, "owner": "Store administrator"},
        _resend_row(resend, resend_error),
        {"id": "catalogue", "name": "WooCommerce product export",
         "state": "manual_import" if cat else "not_connected", "last_refreshed": cat.as_of if cat else None,
         "feeds": ["products"],
         "detail": f"{cat.total} products from {cat.file}." if cat else "No product export found.",
         "unblock": "Re-export Products (WooCommerce > Products > Export) to refresh.", "owner": "OpenTin owner"},
        {"id": "page_snapshot", "name": "Live page snapshots",
         "state": "manual_import" if snap else "not_connected", "last_refreshed": snap.as_of if snap else None,
         "feeds": ["seo"],
         "detail": f"{snap.pages} live pages captured in {snap.file}." if snap else "No snapshot found.",
         "unblock": "Run snapshot_live.py in opentin-seo to refresh.", "owner": "OpenTin owner"},
        {"id": "sitemap", "name": "Sitemap capture",
         "state": "manual_import" if sitemap else "not_connected", "last_refreshed": sitemap[1] if sitemap else None,
         "feeds": ["seo"],
         "detail": f"{sitemap[0]} unique URLs in the last capture." if sitemap else "No sitemap capture found.",
         "unblock": "Run fetch_sitemap.py in opentin-seo to refresh (snapshot the old file first).", "owner": "OpenTin owner"},
        {"id": "change_log", "name": "Project change log",
         "state": "manual_import" if milestones else "not_connected",
         "last_refreshed": max(date.fromisoformat(m["on"]) for m in milestones) if milestones else None,
         "feeds": ["seo"],
         "detail": f"{len(milestones)} shipped milestones recorded in data/manual/milestones.csv.",
         "unblock": "Add a row to data/manual/milestones.csv when something ships.", "owner": "OpenTin owner"},
    ]


# ---- Resend (email) ---------------------------------------------------------------------

RESEND_KEYS = ("subscribers", "emails_sent", "emails_delivered", "emails_clicked", "emails_bounced",
               "emails_complained", "emails_unsubscribed", "email_flows", "email_revenue", "email_revenue_share")


def _retention(stats, error):
    if stats is None:
        why = EMAIL_NONE if error is None else ("Resend didn't answer", f"The Resend connection failed: {error}")
        return {k: na("email", why, EMAIL_UNBLOCK) for k in RESEND_KEYS}

    period = {"start": stats.start, "end": stats.end}
    prev_period = {"start": stats.previous_start, "end": stats.previous_end}
    verified = stats.domain_status == "verified"
    note = ("Live from Resend (read-only), refreshed every 10 minutes. Counts emails by their latest event."
            + ("" if verified else f" {stats.domain} isn't verified yet (DNS records pending), so nothing can be sent."))

    def got(key):
        return ok(stats.now[key], "email", stats.end, period=period, note=note,
                  previous=stats.before[key], previous_period=prev_period)

    no_flows = ("No campaigns yet", "Nothing has been sent through Resend yet, so there are no flows or campaigns to list.")
    no_revenue = ("Not attributed yet", "Resend counts emails, not orders. Revenue from email needs real store orders "
                                        "plus link tags (UTM) that GA4 can match to a sale.")
    out = {
        "subscribers": ok(stats.subscribed, "email", stats.end, note="Contacts in Resend who haven't unsubscribed. "
                                                                    "Counts only; no addresses reach the dashboard."),
        "emails_sent": got("sent"),
        "emails_delivered": got("delivered"),
        "emails_bounced": got("bounced"),
        "emails_complained": got("complained"),
        "emails_clicked": got("clicked") if stats.click_tracking else na(
            "email", ("Click tracking is off", f"Click tracking is turned off for {stats.domain} in Resend, so clicks "
                                               "aren't recorded; showing 0 would be wrong."),
            "Turn on click tracking in Resend > Domains > Configuration (an owner’s decision: it rewrites links in emails)."),
        "emails_unsubscribed": na("email", ("Not reported by period", "Resend records that a contact unsubscribed but "
                                            "not when, so unsubscribes per period can't be counted."),
                                  "Count Resend's unsubscribe events (webhooks) once the dashboard is hosted."),
        "email_flows": na("email", no_flows, "Appears with the first campaign or automation."),
        "email_revenue": na("email", no_revenue, STORE_UNBLOCK),
        "email_revenue_share": na("email", no_revenue, STORE_UNBLOCK),
    }
    return out


def _resend_row(stats, error):
    row = {"id": "email", "name": "Resend (email)", "feeds": ["retention"], "owner": "OpenTin owner"}
    if stats is not None:
        dns = ("verified" if stats.domain_status == "verified" else
               f"{stats.domain_status.replace('_', ' ')} (DNS records waiting at SiteGround: docs/resend-dns-records.md)")
        return row | {"state": "connected", "last_refreshed": sources.today(),
                      "detail": f"Live through the Resend API (read-only use): sending domain {stats.domain} is {dns}; "
                                f"click tracking {'on' if stats.click_tracking else 'off'}; refreshed every 10 minutes.",
                      "unblock": None if stats.domain_status == "verified" else
                      "Store administrator: add the 3 DNS records in SiteGround, then Verify in Resend > Domains."}
    detail = EMAIL_NONE[1] if error is None else f"The Resend connection failed: {error}"
    return row | {"state": "not_connected", "last_refreshed": None, "detail": detail, "unblock": EMAIL_UNBLOCK}
