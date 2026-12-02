"""Flask front end, bound to 127.0.0.1. Reporting pages are GET-only and read-only.

The Email workspace (workspace.py) adds POST routes for drafts, test sends and gated real sends;
every POST needs this session's CSRF token and a same-origin request. Every page load rebuilds the
payload (live Google and Resend data are cached 10 minutes); ?range=7|28|90 picks the window.
There is no synthetic mode in the app: the fixtures exist only for the tests.
"""
import os
import secrets

from flask import Flask, abort, current_app, g, has_request_context, jsonify, redirect, render_template, request, session, url_for

import json
from datetime import datetime
from zoneinfo import ZoneInfo

from . import chat_log, charts, email_store, insights, views
from .contract import Available, DashboardPayload, iter_metrics, resolve
from .formatting import fmt_day, fmt_value
from .glossary import BY_PATH, GLOSSARY, SECTION_TITLES, section_of
from .icons import icon
from .real import build_real_payload

PAGES = [  # reporting pages: slug, title, nav group, icon
    ("overview", "Overview", None, "home"),
    ("performance", "Performance", None, "trend"),
    ("traffic", "Traffic", "Website", "users"),
    ("seo", "Search", "Website", "search"),
    ("funnel", "Funnel", "Website", "funnel"),
    ("geography", "Geography", "Website", "map"),
    ("revenue", "Revenue", "Store", "dollar"),
    ("orders", "Orders", "Store", "bag"),
    ("customers", "Customers", "Store", "user"),
    ("products", "Products", "Store", "box"),
    ("retention", "Results", "Email", "results"),
    ("sources", "Connections", "Workspace", "plug"),
    ("glossary", "Glossary", "Workspace", "book"),
]
PAGE_TITLES = {slug: title for slug, title, _, _ in PAGES}
PAGE_GROUP = {slug: group for slug, _, group, _ in PAGES}
RANGES = (7, 28, 90)
NUMERIC_HEADS = {"Users", "Sessions", "Engaged sessions", "Engagement rate", "Clicks", "Impressions", "CTR",
                 "Position", "Units", "Net sales", "Value", "Share", "Sent", "Click rate", "Orders", "Revenue"}

SOURCE_NAMES = {
    "ga4": "GA4", "search_console": "Search Console", "woocommerce": "WooCommerce", "email": "Resend",
    "catalogue": "Product export", "page_snapshot": "Page snapshot", "sitemap": "Sitemap capture",
    "change_log": "Change log", "fixture": "Test fixture",
}
PROVENANCE_NAMES = {"observed": "Observed", "manual": "Hand-recorded", "synthetic": "Synthetic"}
LOCAL_HOSTS = {"127.0.0.1", "localhost"}
SECTION_OF_PAGE = {"traffic": "traffic", "seo": "seo", "funnel": "funnel", "geography": "geography",
                   "revenue": "revenue", "orders": "orders", "customers": "customers", "products": "products",
                   "retention": "retention"}


def presenting() -> bool:
    """The presenting view (only live data on screen) is on unless the viewer switched to the setup view."""
    return request.cookies.get("opentin_analytics_view" if current_app.config.get('OPENTIN_OS') else "view", "present") != "setup"


def page_has_data(slug: str, payload) -> bool:
    section = SECTION_OF_PAGE.get(slug)
    if section is None:
        return True
    return any(isinstance(m, Available) for path, m in iter_metrics(payload) if path.split(".")[0] == section)


def load(days: int = 28) -> DashboardPayload:
    """The real payload, built once per request (the nav and the page share it)."""
    if not has_request_context():
        return build_real_payload(days)
    cache = g.setdefault("payloads", {})
    if days not in cache:
        cache[days] = build_real_payload(days)
    return cache[days]


def create_app(*,os_secret=None,public_origin='',database_store=None,session_key=None) -> Flask:
    app = Flask(__name__)
    app.secret_key = os.environ.get("OPENTIN_SECRET_KEY") or secrets.token_hex(32)   # per run: sessions end on restart
    app.config.update(SESSION_COOKIE_SAMESITE="Strict", SESSION_COOKIE_HTTPONLY=True, MAX_CONTENT_LENGTH=2 * 1024 * 1024)
    if os_secret is not None:
        from .os_identity import install
        install(app,os_secret,public_origin,database_store,session_key)

    @app.after_request
    def _private(resp):
        resp.headers["X-Robots-Tag"] = "noindex, nofollow"
        resp.headers["Cache-Control"] = "no-store"
        resp.headers["X-Frame-Options"] = "SAMEORIGIN"
        resp.headers["Referrer-Policy"] = "same-origin"
        resp.headers["X-Content-Type-Options"] = "nosniff"
        return resp

    def csrf_token() -> str:
        if "csrf" not in session:
            session["csrf"] = secrets.token_urlsafe(32)
        return session["csrf"]

    @app.before_request
    def _guard_writes():
        if request.method != "POST" or request.endpoint == "chat_ingest":
            return
        sent = request.form.get("csrf", "")
        if not sent or not secrets.compare_digest(sent, session.get("csrf", "")):
            abort(400, "This form expired. Reload the page and try again.")
        origin = request.headers.get("Origin") or request.headers.get("Referer") or ""
        if app.config.get('OPENTIN_OS'):
            if origin!=public_origin:abort(403)
        elif origin and not any(origin.startswith(f"{s}://{h}") for s in ("http", "https") for h in LOCAL_HOSTS):
            abort(403)

    def current_range() -> int:
        raw = request.args.get("range", "28")
        if not raw.isdigit() or int(raw) not in RANGES:
            abort(400)
        return int(raw)

    def href(slug: str, anchor: str = "", days: int | None = None) -> str:
        days = days or (current_range() if request else 28)
        kwargs = {"range": days} if days != 28 else {}
        base = url_for("overview", **kwargs) if slug == "overview" else url_for("page", slug=slug, **kwargs)
        return base + (f"#{anchor}" if anchor else "")

    def fmt(path: str, value) -> str:
        return fmt_value(value, BY_PATH[path].unit if path in BY_PATH else "count")

    def provenance(m) -> str:
        if m.status != "available":
            return ""
        return (f"{PROVENANCE_NAMES[m.provenance.value]} · {SOURCE_NAMES[m.source.value]} · "
                f"{m.as_of.strftime('%b')} {m.as_of.day}")

    def coverage(payload) -> tuple[int, int]:
        metrics = list(iter_metrics(payload))
        return sum(isinstance(m, Available) for _, m in metrics), len(metrics)

    def short_span(period) -> str:
        if period is None:
            return ""
        s, e = period.start, period.end
        left = f"{s.strftime('%b')} {s.day}" + ("" if s.year == e.year else f", {s.year}")
        return f"{left} – {e.strftime('%b')} {e.day}, {e.year}"

    def counts() -> dict[str, int]:
        try:
            return {k: len(email_store.list_items(k)) for k in email_store.KINDS}
        except OSError:
            return {k: 0 for k in email_store.KINDS}

    def nav() -> list[tuple[str | None, list[dict]]]:
        c = counts()
        groups: dict[str | None, list[dict]] = {}
        order: list[str | None] = []
        email_items = [
            dict(key="email", title="Email home", icon="mail", href=url_for("email_home")),
            dict(key="campaigns", title="Campaigns", icon="send", href=url_for("campaigns"), count=c["campaigns"]),
            dict(key="automations", title="Automations", icon="flow", href=url_for("automations"), count=c["automations"]),
            dict(key="templates", title="Email designs", icon="template", href=url_for("templates"), count=c["templates"]),
            dict(key="audience", title="Audience", icon="contacts", href=url_for("audience")),
        ]
        hidden = set()
        if presenting():   # store pages with nothing real yet stay out of the menu while presenting
            payload = load(current_range() if request.endpoint in ("overview", "page") else 28)
            hidden = {s for s in ("revenue", "orders", "customers") if not page_has_data(s, payload)}
        for slug, title, group, ico in PAGES:
            if slug in hidden:
                continue
            if group not in groups:
                groups[group] = []
                order.append(group)
                if group == "Email":
                    groups[group].extend(email_items)
            groups[group].append(dict(key=slug, title=title, icon=ico, href=href(slug)))
            if slug == "geography":
                groups[group].append(dict(key="ai_chat", title="AI chat", icon="contacts", href=url_for("ai_chat")))
            if slug == "sources":
                groups[group].append(dict(key="activity", title="Activity", icon="activity", href=url_for("activity")))
        return [(g, groups[g]) for g in order]

    def search_index() -> list[dict]:
        """Pages, email drafts and metric definitions for the Ctrl+K quick search."""
        items = [{"label": title, "kind": "Page", "href": href(slug)} for slug, title, _, _ in PAGES]
        items += [{"label": t, "kind": "Email", "href": url_for(e)} for e, t in (
            ("email_home", "Email home"), ("campaigns", "Campaigns"), ("automations", "Automations"),
            ("templates", "Email designs"), ("audience", "Audience"), ("activity", "Activity"))]
        try:
            for kind, endpoint, label in (("campaigns", "campaign", "Campaign"), ("templates", "template", "Design"),
                                          ("automations", "automation", "Automation")):
                items += [{"label": i.get("name") or i["id"], "kind": label, "href": url_for(endpoint, item_id=i["id"])}
                          for i in email_store.list_items(kind)]
        except (OSError, ValueError):
            pass
        items += [{"label": d.name, "kind": "Metric", "href": href("glossary", anchor=d.path)} for d in GLOSSARY]
        return items

    @app.context_processor
    def helpers():
        return dict(metric=resolve, fmt=fmt, provenance=provenance, coverage=coverage, charts=charts,
                    chart=views.chart, table=views.table, funnel_chart=views.funnel_chart, glossary=BY_PATH,
                    fmt_day=fmt_day, pages=PAGES, source_names=SOURCE_NAMES, href=href, ranges=RANGES,
                    change=insights.change, email_rate=insights.email_rate, short_span=short_span,
                    next_actions=insights.next_actions, setup_steps=lambda payload:insights.setup_steps(payload,integrated=bool(app.config.get('OPENTIN_OS'))),
                    highlights=insights.highlights, numeric_heads=NUMERIC_HEADS,
                    sources_reporting=insights.sources_reporting, performance_sections=insights.performance_sections,
                    search_index=search_index, icon=icon, nav=nav(), csrf_token=csrf_token,
                    present=presenting())

    def render(slug: str):
        days = current_range()
        if request.args.get("mode") not in (None, "real"):
            abort(400)
        payload = load(days)
        group = PAGE_GROUP[slug]
        return render_template(f"{slug}.html", p=payload, days=days, slug=slug, title=PAGE_TITLES[slug],
                               nav_key=slug, crumbs=[(group, None)] if group else [],
                               summary=insights.page_summary(slug, payload, presenting()), has_data=page_has_data(slug, payload),
                               show_range=slug not in ("glossary", "sources"),
                               glossary_list=GLOSSARY, section_titles=SECTION_TITLES, section_of=section_of)

    app.config["RENDER_PAGE"] = render   # the email workspace reuses the shell

    @app.post("/view")
    def switch_view():
        """Presenting (live data only) or Setup (every gap and how to fix it). Remembered for a year."""
        target = request.form.get("next") or "/"
        if not target.startswith("/") or target.startswith("//"):
            target = "/"
        if app.config.get('OPENTIN_OS') and not target.startswith('/analytics/'):
            target='/analytics/'
        resp = redirect(target)
        view = "setup" if request.form.get("view") == "setup" else "present"
        resp.set_cookie("opentin_analytics_view" if app.config.get('OPENTIN_OS') else "view", view,
            max_age=365 * 24 * 3600,samesite="Strict",httponly=True,
            path='/analytics' if app.config.get('OPENTIN_OS') else '/',secure=app.config['SESSION_COOKIE_SECURE'])
        return resp

    @app.get("/")
    def overview():
        return render("overview")

    @app.get("/<slug>")
    def page(slug):
        if slug not in PAGE_TITLES or slug == "overview":
            abort(404)
        return render(slug)

    @app.get("/api/payload.json")
    def payload_json():
        if request.args.get("mode") not in (None, "real"):
            abort(400)
        return jsonify(load(current_range()).model_dump(mode="json"))

    @app.post("/internal/chat-questions")
    def chat_ingest():
        """One chatbot question, forwarded by the OpenTin OS gateway with the private ingest key."""
        key = app.config.get("CHAT_INGEST_KEY") or os.environ.get("OPENTIN_CHAT_INGEST_KEY", "")
        supplied = request.headers.get("Authorization", "")
        if len(key) < 32 or not secrets.compare_digest(supplied.encode(), f"Bearer {key}".encode()):
            abort(404)
        if request.mimetype != "application/json" or (request.content_length or 0) > chat_log.MAX_BODY:
            return jsonify(error="Send one JSON question entry."), 415
        raw = request.get_data(cache=False)
        if len(raw) > chat_log.MAX_BODY:
            return jsonify(error="Too large."), 413
        try:
            entry = chat_log.clean_entry(json.loads(raw))
        except (ValueError, UnicodeDecodeError) as error:
            return jsonify(error=str(error)), 400
        chat_log.record(entry)
        return jsonify(stored=True), 201

    def chat_time(value: str) -> str:
        try:
            moment = datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=ZoneInfo("UTC")).astimezone(ZoneInfo("America/Edmonton"))
        except ValueError:
            return value
        return f"{moment.strftime('%b')} {moment.day}, {moment.strftime('%I:%M %p').lstrip('0')}"

    @app.get("/ai-chat")
    def ai_chat():
        days = current_range()
        rows = chat_log.recent(days)
        return render_template("ai_chat.html", p=load(28), days=28, slug="ai_chat", nav_key="ai_chat", title="AI chat",
                               crumbs=[("Website", None)], show_range=False, heading=None,
                               summary="What shoppers ask the chat assistant on opentin.ca, newest first.",
                               rows=rows, totals=chat_log.summary(rows), chat_days=days,
                               outcome_words=chat_log.OUTCOME_WORDS, chat_time=chat_time)

    from . import workspace
    workspace.register(app, load=load, current_range=current_range)
    return app


if __name__ == "__main__":
    create_app().run(host="127.0.0.1", port=8050, debug=False)
