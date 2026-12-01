"""Readers for the real data sources. Read-only: they open local files and never touch the live site.

Each reader returns plain Python values, or None when its file isn't there. Turning
"None" into an Unavailable metric with a reason is real.py's job.
"""
import csv
import io
import re
import statistics
import zipfile
from dataclasses import dataclass, field
from datetime import date, datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from . import config

DATE_IN_NAME = re.compile(r"(\d{4}-\d{2}-\d{2})")


def _date_from_name(path: Path) -> date | None:
    m = DATE_IN_NAME.search(path.name)
    return date.fromisoformat(m.group(1)) if m else None


def _latest_dated(paths: list[Path]) -> Path | None:
    dated = [(d, p) for p in paths if (d := _date_from_name(p))]
    return max(dated)[1] if dated else None


def file_date(path: Path) -> date:
    """A file's modified date on the Mountain Time calendar (this PC's clock is set to Eastern)."""
    return datetime.fromtimestamp(path.stat().st_mtime, ZoneInfo(config.TIMEZONE)).date()


def _read_csv(path: Path) -> list[dict]:
    with path.open(encoding="utf-8-sig", newline="") as f:
        return list(csv.DictReader(f))


# ---- WooCommerce product export ---------------------------------------------------

@dataclass
class Catalogue:
    as_of: date
    file: str
    total: int
    published: int
    draft: int
    in_stock: int
    by_brand: list[tuple[str, int]]


def read_catalogue(folder: Path = config.CATALOGUE_DIR) -> Catalogue | None:
    path = _latest_dated(list(folder.glob("wc-product-export-*.csv"))) if folder.exists() else None
    if path is None:
        return None
    rows = _read_csv(path)
    brands: dict[str, int] = {}
    for r in rows:
        brand = r.get("Brands", "").strip() or "(no brand)"
        brands[brand] = brands.get(brand, 0) + 1
    return Catalogue(
        as_of=_date_from_name(path), file=path.name, total=len(rows),
        published=sum(r["Published"].strip() == "1" for r in rows),
        draft=sum(r["Published"].strip() == "-1" for r in rows),
        in_stock=sum(r["In stock?"].strip() == "1" for r in rows),
        by_brand=sorted(brands.items(), key=lambda kv: (-kv[1], kv[0])),
    )


# ---- snapshot_live.py captures --------------------------------------------------

@dataclass
class Snapshot:
    as_of: date
    file: str
    reconstructed: bool
    pages: int
    product_pages: int
    median_description_words: float | None
    median_meta_chars: float | None
    schema_have: int
    homepage_words: int | None


def _snapshot(path: Path) -> Snapshot:
    rows = _read_csv(path)
    products = [r for r in rows if "/product/" in r["url"]]

    def median(key):
        values = [float(r[key]) for r in products if r.get(key, "").strip()]
        return statistics.median(values) if values else None

    home = [r for r in rows if r["url"].rstrip("/") == "https://opentin.ca"]
    return Snapshot(
        as_of=_date_from_name(path), file=path.name, reconstructed="reconstructed" in path.name.lower(),
        pages=len(rows), product_pages=len(products),
        median_description_words=median("description_words"), median_meta_chars=median("meta_chars"),
        schema_have=sum(r.get("has_product_schema") == "True" for r in products),
        homepage_words=int(home[0]["page_words"]) if home and home[0]["page_words"].strip() else None,
    )


def read_snapshots(folder: Path = config.SNAPSHOT_DIR) -> tuple[Snapshot | None, Snapshot | None]:
    """(before, current): the BEFORE baseline and the newest capture."""
    if not folder.exists():
        return None, None
    files = list(folder.glob("live_*.csv"))
    before = _latest_dated([p for p in files if "BEFORE" in p.name.upper()])
    current = _latest_dated([p for p in files if "BEFORE" not in p.name.upper()])
    return (_snapshot(before) if before else None), (_snapshot(current) if current else None)


# ---- sitemap capture ----------------------------------------------------------

def read_sitemap(path: Path = config.SITEMAP_CSV) -> tuple[int, date] | None:
    if not path.exists():
        return None
    urls = {r["url"].strip() for r in _read_csv(path) if r.get("url", "").strip()}
    return len(urls), file_date(path)


# ---- Search Console performance export -------------------------------------------

@dataclass
class GscExport:
    as_of: date
    file: str
    filters: dict[str, str]
    daily: list[tuple[date, int, int, float]]   # day, clicks, impressions, position
    queries: list[tuple[str, int, int, float]]
    totals: tuple[int, int, float, float] | None = None   # Google's own clicks, impressions, CTR, position (API only)
    period: tuple[date, date] | None = None               # the requested window (API only)
    previous_totals: tuple[int, int, float, float] | None = None   # same, for the comparison window
    previous_window: tuple[date, date] | None = None

    @property
    def narrowing_filters(self) -> dict[str, str]:
        """Filters that make the export cover less than the whole site."""
        return {k: v for k, v in self.filters.items() if k not in ("Search type", "Date")}


def _num(text: str) -> float:
    return float(text.replace(",", "").replace("%", "").strip() or 0)


def parse_gsc_export(path: Path) -> GscExport:
    """Read a Search Console 'Export > Download CSV' zip (Chart.csv, Queries.csv, Filters.csv...)."""
    with zipfile.ZipFile(path) as z:
        def table(name):
            if name not in z.namelist():
                return []
            return list(csv.DictReader(io.TextIOWrapper(z.open(name), encoding="utf-8-sig")))
        filters = {r["Filter"]: r["Value"] for r in table("Filters.csv")}
        daily = [(date.fromisoformat(r["Date"]), int(_num(r["Clicks"])), int(_num(r["Impressions"])), _num(r["Position"]))
                 for r in table("Chart.csv")]
        queries = [(r["Top queries"], int(_num(r["Clicks"])), int(_num(r["Impressions"])), _num(r["Position"]))
                   for r in table("Queries.csv")]
    as_of = _date_from_name(path) or file_date(path)
    return GscExport(as_of=as_of, file=path.name, filters=filters, daily=daily, queries=queries)


def read_gsc(folder: Path = config.IMPORTS_DIR / "gsc") -> GscExport | None:
    path = _latest_dated(list(folder.glob("*.zip"))) if folder.exists() else None
    return parse_gsc_export(path) if path else None


# ---- GA4 report CSV exports -------------------------------------------------------

@dataclass
class Ga4Export:
    files: list[str] = field(default_factory=list)
    start: date | None = None
    end: date | None = None
    channels: list[dict] = field(default_factory=list)
    regions: list[tuple[str, int]] = field(default_factory=list)
    devices: list[tuple[str, int]] = field(default_factory=list)
    daily: list[tuple[date, int]] = field(default_factory=list)
    total_users: int | None = None
    has_users_column: bool = False
    source: str = "csv"                       # "csv" (file import) or "api" (live GA4 Data API)
    events: dict[str, int] | None = None      # sessions with each funnel event (API only)
    events_error: str | None = None
    previous: dict[str, int] | None = None    # users / sessions / engaged in the comparison window (API only)
    previous_window: tuple[date, date] | None = None


def _col(header: list[str], *names: str) -> int | None:
    lowered = [h.strip().lower() for h in header]
    for n in names:
        if n in lowered:
            return lowered.index(n)
    return None


def parse_ga4_csv(text: str, into: Ga4Export) -> None:
    """Parse one GA4 'Share this report > Download file > CSV' export.

    GA4 writes '#' comment lines (with Start date / End date) and one or more tables
    separated by blank lines. Recognised tables: channel group, Region, Device category,
    Date. Anything else is ignored. Built from GA4's documented export layout; check the
    result against the GA4 screen the first time a real export goes in.
    """
    blocks, current = [], []
    for line in text.splitlines():
        if line.startswith("#"):
            m = re.match(r"#\s*(Start|End) date:\s*(\d{8})", line)
            if m:
                d = datetime.strptime(m.group(2), "%Y%m%d").date()
                if m.group(1) == "Start":
                    into.start = d
                else:
                    into.end = d
            continue
        if not line.strip():
            if current:
                blocks.append(current)
                current = []
            continue
        current.append(line)
    if current:
        blocks.append(current)

    for block in blocks:
        rows = list(csv.reader(block))
        header, body = rows[0], [r for r in rows[1:] if r and r[0].strip()]
        first = header[0].strip().lower()
        sessions = _col(header, "sessions")
        users = _col(header, "total users", "users", "active users")
        engaged = _col(header, "engaged sessions")
        totals = [r for r in body if r[0].strip().lower() in ("total", "grand total", "totals")]
        body = [r for r in body if r not in totals]
        if "channel group" in first and sessions is not None:
            for r in body:
                into.channels.append({  # a column the export doesn't have stays None, never 0
                    "channel": r[0].strip(),
                    "users": int(_num(r[users])) if users is not None else None,
                    "sessions": int(_num(r[sessions])),
                    "engaged_sessions": int(_num(r[engaged])) if engaged is not None else None,
                })
            into.has_users_column = users is not None
            if totals and users is not None:
                into.total_users = int(_num(totals[0][users]))
        elif first == "region" and sessions is not None:
            into.regions += [(r[0].strip(), int(_num(r[sessions]))) for r in body]
        elif first == "device category" and sessions is not None:
            into.devices += [(r[0].strip().capitalize(), int(_num(r[sessions]))) for r in body]
        elif first == "date" and sessions is not None:
            into.daily += [(datetime.strptime(r[0].strip(), "%Y%m%d").date(), int(_num(r[sessions]))) for r in body]


def read_ga4(folder: Path = config.IMPORTS_DIR / "ga4") -> Ga4Export | None:
    """Read every GA4 CSV in the folder. For each table kind the newest file wins, so an old
    export left next to a new one is ignored rather than double-counted."""
    files = sorted(folder.glob("*.csv"), key=lambda p: p.stat().st_mtime) if folder.exists() else []
    if not files:
        return None
    merged, source_of = Ga4Export(), {}
    for p in files:  # oldest first; later files replace earlier ones table by table
        one = Ga4Export()
        parse_ga4_csv(p.read_text(encoding="utf-8-sig"), one)
        for kind in ("channels", "regions", "devices", "daily"):
            if getattr(one, kind):
                setattr(merged, kind, getattr(one, kind))
                source_of[kind] = p.name
                if kind == "channels":
                    merged.total_users, merged.start, merged.end = one.total_users, one.start, one.end
                    merged.has_users_column = one.has_users_column
        if merged.start is None:
            merged.start, merged.end = one.start, one.end
    merged.files = [p.name for p in files if p.name in source_of.values()]
    return merged


# ---- hand-recorded observations and milestones -----------------------------------------

def read_observations(path: Path = config.MANUAL_DIR / "observations.csv") -> dict[str, dict]:
    return {r["metric"]: r for r in _read_csv(path)} if path.exists() else {}


def read_milestones(path: Path = config.MANUAL_DIR / "milestones.csv") -> list[dict]:
    return _read_csv(path) if path.exists() else []


def today() -> date:
    """Today's date in Mountain Time (this PC's clock is set to Eastern)."""
    return datetime.now(ZoneInfo(config.TIMEZONE)).date()
