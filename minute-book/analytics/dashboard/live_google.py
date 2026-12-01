"""Live, read-only Google data: the GA4 Data API and the Search Console API.

Signs in as a read-only service account (key file path in config.GOOGLE_KEY_FILE). Results are
kept in memory for 10 minutes so pages stay fast and well inside Google's free quotas. Nothing
here raises: every fetch returns (result, None) or (None, "short reason"), and real.py falls back
to the CSV imports with that reason shown on Source health.

The Google calls sit behind small "runner" functions so the mapping can be tested without Google.
"""
import time
import json
from datetime import date, timedelta

from . import config, sources

CACHE_SECONDS = 600
ERROR_RETRY_SECONDS = 120
GA4_SCOPE = "https://www.googleapis.com/auth/analytics.readonly"
GSC_SCOPE = "https://www.googleapis.com/auth/webmasters.readonly"
FUNNEL_EVENTS = ("view_item", "add_to_cart", "begin_checkout", "purchase")

_cache: dict[str, tuple[float, object, str | None]] = {}


def window(days: int = config.LIVE_WINDOW_DAYS) -> tuple[date, date]:
    """The last `days` full days, ending yesterday (Mountain Time)."""
    end = sources.today() - timedelta(days=1)
    return end - timedelta(days=days - 1), end


def previous_window(start: date, end: date) -> tuple[date, date]:
    """The window of the same length just before (start, end)."""
    length = (end - start).days + 1
    prev_end = start - timedelta(days=1)
    return prev_end - timedelta(days=length - 1), prev_end


def key_ready() -> bool:
    return config.LIVE_GOOGLE and bool(config.GOOGLE_CREDENTIALS_JSON or config.GOOGLE_KEY_FILE.is_file())


def _credentials(scopes):
    from google.oauth2 import service_account
    if not scopes or not set(scopes)<={GA4_SCOPE,GSC_SCOPE}:raise ValueError('Only read-only reporting scopes are allowed.')
    if config.GOOGLE_CREDENTIALS_JSON:
        info=json.loads(config.GOOGLE_CREDENTIALS_JSON)
        if not isinstance(info,dict):raise ValueError('Configure service-account credentials.')
        return service_account.Credentials.from_service_account_info(info,scopes=scopes)
    return service_account.Credentials.from_service_account_file(str(config.GOOGLE_KEY_FILE),scopes=scopes)


def _cached(name: str, fetch):
    now = time.monotonic()
    hit = _cache.get(name)
    if hit:
        stamp, value, error = hit
        if now - stamp < (ERROR_RETRY_SECONDS if error else CACHE_SECONDS):
            return value, error
    try:
        value, error = fetch(), None
    except Exception as exc:  # any Google/network/auth problem becomes a shown reason, never a crash
        value, error = None, _short(exc)
    _cache[name] = (now, value, error)
    return value, error


def _short(exc: Exception) -> str:
    text = " ".join(str(exc).split())
    # Check "API off" first: Google reports it as a 403 too.
    if "API has not been used" in text or "is disabled" in text or "SERVICE_DISABLED" in text:
        return "The API isn't enabled in the Google Cloud project yet (APIs & Services > Library > Enable)."
    if "PERMISSION_DENIED" in text or "403" in text:
        return "Google refused access (403): add the service account to the property with read access."
    if config.INTEGRATED:
        return 'Google reporting needs attention. Check the service credentials and property access.'
    return f"{type(exc).__name__}: {text[:160]}"


# ---- GA4 ------------------------------------------------------------------------------

def _ga4_runner(start: date, end: date):
    from google.analytics.data_v1beta import BetaAnalyticsDataClient
    from google.analytics.data_v1beta.types import (DateRange, Dimension, Filter, FilterExpression, Metric,
                                                    RunReportRequest)
    creds = _credentials([GA4_SCOPE])
    client = BetaAnalyticsDataClient(credentials=creds)

    def run(dimensions: list[str], metrics: list[str], in_list: tuple[str, ...] | None = None, limit: int = 100):
        request = RunReportRequest(
            property=f"properties/{config.GA4_PROPERTY_ID}",
            dimensions=[Dimension(name=d) for d in dimensions],
            metrics=[Metric(name=m) for m in metrics],
            date_ranges=[DateRange(start_date=start.isoformat(), end_date=end.isoformat())],
            limit=limit,
        )
        if in_list:
            request.dimension_filter = FilterExpression(
                filter=Filter(field_name=dimensions[0], in_list_filter=Filter.InListFilter(values=list(in_list))))
        response = client.run_report(request)
        return [([v.value for v in row.dimension_values], [float(v.value) for v in row.metric_values])
                for row in response.rows]

    return run


def build_ga4(run, start: date, end: date, run_previous=None) -> sources.Ga4Export:
    """Map GA4 report rows onto the same Ga4Export the CSV importer produces.

    run_previous (optional) reads the comparison window for the headline totals."""
    export = sources.Ga4Export(files=["GA4 Data API"], start=start, end=end, source="api")
    export.channels = [{"channel": dims[0], "users": int(m[0]), "sessions": int(m[1]), "engaged_sessions": int(m[2])}
                       for dims, m in run(["sessionDefaultChannelGroup"], ["activeUsers", "sessions", "engagedSessions"])]
    export.has_users_column = True
    totals = run([], ["activeUsers"])
    export.total_users = int(totals[0][1][0]) if totals else 0  # GA4 returns no row when nobody visited
    daily = {date(int(d[0][:4]), int(d[0][4:6]), int(d[0][6:])): int(m[0]) for d, m in run(["date"], ["sessions"])}
    days = (end - start).days + 1
    export.daily = [(start + timedelta(i), daily.get(start + timedelta(i), 0)) for i in range(days)]  # no row = 0 sessions that day
    export.devices = [(d[0].capitalize(), int(m[0])) for d, m in run(["deviceCategory"], ["sessions"])]
    export.regions = [(d[0], int(m[0])) for d, m in run(["region"], ["sessions"]) if d[0] != "(not set)"]
    try:
        found = {d[0]: int(m[0]) for d, m in run(["eventName"], ["sessions"], in_list=FUNNEL_EVENTS)}
        export.events = {e: found.get(e, 0) for e in FUNNEL_EVENTS}
    except Exception as exc:
        export.events = None
        export.events_error = _short(exc)
    if run_previous is not None:
        prev_rows = run_previous(["sessionDefaultChannelGroup"], ["sessions", "engagedSessions"])
        prev_users = run_previous([], ["activeUsers"])
        export.previous = {"users": int(prev_users[0][1][0]) if prev_users else 0,
                           "sessions": sum(int(m[0]) for _, m in prev_rows),
                           "engaged": sum(int(m[1]) for _, m in prev_rows)}
        export.previous_window = previous_window(start, end)
    return export


def fetch_ga4(days: int = config.LIVE_WINDOW_DAYS) -> tuple[sources.Ga4Export | None, str | None]:
    if not key_ready():
        return None, None
    start, end = window(days)
    prev_start, prev_end = previous_window(start, end)
    return _cached(f"ga4:{start}:{end}", lambda: build_ga4(
        _ga4_runner(start, end), start, end, run_previous=_ga4_runner(prev_start, prev_end)))


# ---- Search Console ----------------------------------------------------------------------

def _gsc_runner(start: date, end: date):
    from googleapiclient.discovery import build

    creds = _credentials([GSC_SCOPE])
    service = build("searchconsole", "v1", credentials=creds, cache_discovery=False)

    def run(dimensions: list[str], limit: int):
        body = {"startDate": start.isoformat(), "endDate": end.isoformat(), "dimensions": dimensions,
                "type": "web", "rowLimit": limit}
        return service.searchanalytics().query(siteUrl=config.GSC_SITE_URL, body=body).execute().get("rows", [])

    return run


def _totals(rows) -> tuple[int, int, float, float]:
    t = rows[0] if rows else {"clicks": 0, "impressions": 0, "ctr": 0.0, "position": 0.0}
    return int(t["clicks"]), int(t["impressions"]), float(t["ctr"]), float(t["position"])


def build_gsc(run, start: date, end: date, run_previous=None) -> sources.GscExport:
    daily = [(date.fromisoformat(r["keys"][0]), int(r["clicks"]), int(r["impressions"]), float(r["position"]))
             for r in run(["date"], 100)]
    queries = sorted(((r["keys"][0], int(r["clicks"]), int(r["impressions"]), float(r["position"]))
                      for r in run(["query"], 25)), key=lambda q: (-q[1], -q[2]))[:10]
    export = sources.GscExport(
        as_of=end, file="Search Console API", filters={"Search type": "Web", "Date": f"{start} to {end}"},
        daily=sorted(daily), queries=queries, totals=_totals(run([], 1)), period=(start, end))
    if run_previous is not None:
        export.previous_totals = _totals(run_previous([], 1))
        export.previous_window = previous_window(start, end)
    return export


def fetch_gsc(days: int = config.LIVE_WINDOW_DAYS) -> tuple[sources.GscExport | None, str | None]:
    if not key_ready():
        return None, None
    start, end = window(days)
    prev_start, prev_end = previous_window(start, end)
    return _cached(f"gsc:{start}:{end}", lambda: build_gsc(
        _gsc_runner(start, end), start, end, run_previous=_gsc_runner(prev_start, prev_end)))


# ---- visits from email (UTM-tagged links) -------------------------------------------------

def build_email_visits(run) -> list[dict]:
    """GA4 sessions that arrived through an email link (utm_medium=email), by utm_campaign."""
    rows = run(["sessionMedium", "sessionCampaignName"], ["sessions", "engagedSessions", "keyEvents"], in_list=("email",))
    out = [{"campaign": d[1], "sessions": int(m[0]), "engaged": int(m[1]), "key_events": int(m[2])} for d, m in rows]
    return sorted(out, key=lambda r: -r["sessions"])


def fetch_email_visits(days: int = config.LIVE_WINDOW_DAYS) -> tuple[list[dict] | None, str | None]:
    """(rows, None), (None, reason), or (None, None) when the Google key isn't set up."""
    if not key_ready():
        return None, None
    start, end = window(days)
    return _cached(f"ga4-email:{start}:{end}", lambda: build_email_visits(_ga4_runner(start, end)))
