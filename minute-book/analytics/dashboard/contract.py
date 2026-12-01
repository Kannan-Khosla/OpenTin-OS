"""OpenTin Analytics Dashboard: the one typed aggregate-data contract.

Every number the dashboard can show is a Metric, and a Metric is exactly one of:

  Available    a value, which source it came from, how it was obtained
               (observed / manual / synthetic) and the date it was measured.
  Unavailable  no value, a reason, and what would unblock it.

There is no third state, so a missing number can never render as 0.

Aggregates only: no customer names, emails, addresses or order-level rows ever
enter this contract.

The payload-level validator adds two guarantees:
  * mode "real" can never contain a synthetic value;
  * mode "demo" contains nothing but synthetic values, and must carry a notice.
"""
from datetime import date, datetime
from enum import StrEnum
from typing import Annotated, Generic, Iterator, Literal, TypeVar

from pydantic import BaseModel, ConfigDict, Field, model_validator

CONTRACT_VERSION = "1.1.0"


class _Frozen(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class Provenance(StrEnum):
    OBSERVED = "observed"    # read by code from a real export, file or API
    MANUAL = "manual"        # read by a person from a source's UI and recorded with a date
    SYNTHETIC = "synthetic"  # invented demo fixture, never OpenTin's real figures


class SourceId(StrEnum):
    GA4 = "ga4"
    SEARCH_CONSOLE = "search_console"
    WOOCOMMERCE = "woocommerce"          # orders, revenue, customers (store API)
    EMAIL = "email"                      # email service provider
    CATALOGUE = "catalogue"              # WooCommerce product export CSV
    PAGE_SNAPSHOT = "page_snapshot"      # snapshot_live.py captures of live pages
    SITEMAP = "sitemap"                  # fetch_sitemap.py capture
    CHANGE_LOG = "change_log"            # the project's change log and records
    FIXTURE = "fixture"                  # synthetic demo data


class Period(_Frozen):
    start: date
    end: date

    @model_validator(mode="after")
    def _ordered(self):
        if self.start > self.end:
            raise ValueError("period start is after its end")
        return self


T = TypeVar("T")


class Available(_Frozen, Generic[T]):
    status: Literal["available"] = "available"
    value: T
    source: SourceId
    provenance: Provenance
    as_of: date
    period: Period | None = None   # None = a point-in-time value
    note: str | None = None
    previous: T | None = None                 # the same metric for the comparison period, when known
    previous_period: Period | None = None

    @model_validator(mode="after")
    def _synthetic_only_from_fixtures(self):
        if (self.provenance is Provenance.SYNTHETIC) != (self.source is SourceId.FIXTURE):
            raise ValueError("synthetic values must come from the fixture source, and only they may")
        if (self.previous is None) != (self.previous_period is None):
            raise ValueError("a previous value needs its period, and a previous period needs its value")
        return self


class Unavailable(_Frozen):
    status: Literal["unavailable"] = "unavailable"
    source: SourceId
    summary: str = Field(min_length=3, max_length=40)   # why, in a few words (tile-sized)
    reason: str = Field(min_length=12)                   # why, in full
    unblock: str | None = None                           # what would make it available, and who


type Metric[T] = Annotated[Available[T] | Unavailable, Field(discriminator="status")]

Count = Annotated[int, Field(ge=0)]
Ratio = Annotated[float, Field(ge=0, le=1)]
CAD = Annotated[float, Field(ge=0)]
Position = Annotated[float, Field(ge=1)]
NonNegative = Annotated[float, Field(ge=0)]


# ---- row types used inside list-valued metrics -------------------------------

class Point(_Frozen):
    day: date
    value: NonNegative


class Slice(_Frozen):
    label: str
    value: NonNegative


class Coverage(_Frozen):
    have: Count
    total: Count

    @model_validator(mode="after")
    def _within(self):
        if self.have > self.total:
            raise ValueError("coverage 'have' exceeds 'total'")
        return self


class ChannelRow(_Frozen):
    channel: str
    sessions: Count
    users: Count | None = None             # None = this column wasn't in the source export (never 0)
    engaged_sessions: Count | None = None  # same rule

    @model_validator(mode="after")
    def _engaged_within_sessions(self):
        if self.engaged_sessions is not None and self.engaged_sessions > self.sessions:
            raise ValueError(f"{self.channel}: engaged sessions exceed sessions")
        return self


class QueryRow(_Frozen):
    query: str
    clicks: Count
    impressions: Count
    position: Position

    @model_validator(mode="after")
    def _clicks_within_impressions(self):
        if self.clicks > self.impressions:
            raise ValueError(f"{self.query!r}: clicks exceed impressions")
        return self


class ProductRow(_Frozen):
    name: str
    brand: str
    units: Count
    revenue: CAD


class EmailFlowRow(_Frozen):
    name: str
    kind: Literal["flow", "campaign"]
    sent: Count
    opens: Count
    clicks: Count
    orders: Count
    revenue: CAD

    @model_validator(mode="after")
    def _funnel_order(self):
        if not (self.clicks <= self.opens <= self.sent):
            raise ValueError(f"{self.name}: expected clicks <= opens <= sent")
        return self


class Milestone(_Frozen):
    on: date
    title: str
    detail: str
    source: SourceId
    provenance: Provenance


# ---- sections -----------------------------------------------------------------

class Traffic(_Frozen):
    users: Metric[Count]
    sessions: Metric[Count]
    engagement_rate: Metric[Ratio]
    sessions_by_channel: Metric[list[ChannelRow]]
    sessions_trend: Metric[list[Point]]
    sessions_by_device: Metric[list[Slice]]


class Seo(_Frozen):
    clicks: Metric[Count]
    impressions: Metric[Count]
    ctr: Metric[Ratio]
    avg_position: Metric[Position]
    top_queries: Metric[list[QueryRow]]
    indexed_pages: Metric[Count]
    discovered_not_indexed: Metric[Count]
    sitemap_urls: Metric[Count]
    homepage_crawlable_words: Metric[Count]
    description_words_before: Metric[NonNegative]
    description_words_after: Metric[NonNegative]
    meta_chars_before: Metric[NonNegative]
    meta_chars_after: Metric[NonNegative]
    product_schema_coverage: Metric[Coverage]
    milestones: list[Milestone]


FUNNEL_KEYS = ("sessions", "age_gate_passed", "product_view", "add_to_cart", "begin_checkout", "purchase")
FUNNEL_LABELS = ("Sessions", "Passed age gate", "Viewed a product", "Added to cart", "Started checkout", "Purchased")


class FunnelStep(_Frozen):
    key: str
    label: str
    count: Metric[Count]


class Funnel(_Frozen):
    steps: list[FunnelStep]

    @model_validator(mode="after")
    def _shape(self):
        keys = tuple(s.key for s in self.steps)
        if keys != FUNNEL_KEYS:
            raise ValueError(f"funnel steps must be {FUNNEL_KEYS}, got {keys}")
        last = None
        for step in self.steps:
            if step.count.status == "available":
                if last is not None and step.count.value > last:
                    raise ValueError(f"funnel step {step.key} is larger than an earlier step")
                last = step.count.value
        return self


class Revenue(_Frozen):
    gross_sales: Metric[CAD]
    refunds: Metric[CAD]
    net_sales: Metric[CAD]
    average_order_value: Metric[CAD]
    revenue_trend: Metric[list[Point]]
    revenue_by_channel: Metric[list[Slice]]


class Orders(_Frozen):
    orders: Metric[Count]
    items_per_order: Metric[NonNegative]
    orders_trend: Metric[list[Point]]


class Customers(_Frozen):
    customers: Metric[Count]
    new_customers: Metric[Count]
    returning_customers: Metric[Count]
    repeat_purchase_rate: Metric[Ratio]


class Products(_Frozen):
    products_total: Metric[Count]
    products_published: Metric[Count]
    products_draft: Metric[Count]
    products_in_stock: Metric[Count]
    products_by_brand: Metric[list[Slice]]
    top_products: Metric[list[ProductRow]]


class Retention(_Frozen):
    subscribers: Metric[Count]
    emails_sent: Metric[Count]
    emails_delivered: Metric[Count]
    emails_clicked: Metric[Count]
    emails_bounced: Metric[Count]
    emails_complained: Metric[Count]
    emails_unsubscribed: Metric[Count]
    email_flows: Metric[list[EmailFlowRow]]
    email_revenue: Metric[CAD]
    email_revenue_share: Metric[Ratio]


class Geography(_Frozen):
    sessions_by_region: Metric[list[Slice]]
    orders_by_province: Metric[list[Slice]]


class SourceStatus(_Frozen):
    id: SourceId
    name: str
    state: Literal["connected", "manual_import", "not_connected"]
    last_refreshed: date | None
    feeds: list[str]
    detail: str = Field(min_length=12)
    unblock: str | None = None
    owner: str | None = None

    @model_validator(mode="after")
    def _refresh_date(self):
        if self.state != "not_connected" and self.last_refreshed is None:
            raise ValueError(f"{self.name}: a connected or imported source needs its last refresh date")
        return self


class SourceHealth(_Frozen):
    sources: list[SourceStatus]


class OverviewTile(_Frozen):
    label: str
    metric: str  # dotted path to a metric elsewhere in the payload, e.g. "traffic.sessions"


class Overview(_Frozen):
    """A view over the other sections. It holds paths, never numbers of its own, so it can't drift."""
    tiles: list[OverviewTile]
    trend: str


class Meta(_Frozen):
    contract_version: Literal["1.1.0"] = CONTRACT_VERSION
    client: str
    site: str
    mode: Literal["real", "demo"]
    generated_at: datetime
    timezone: str
    currency: Literal["CAD"] = "CAD"
    notice: str | None = None
    range_days: Literal[7, 28, 90] = 28     # the reporting window the viewer picked
    window: Period | None = None            # that window, ending yesterday
    compare_window: Period | None = None    # the same length just before it


SECTIONS = ("traffic", "seo", "funnel", "revenue", "orders", "customers", "products", "retention", "geography")


class DashboardPayload(_Frozen):
    meta: Meta
    overview: Overview
    traffic: Traffic
    seo: Seo
    funnel: Funnel
    revenue: Revenue
    orders: Orders
    customers: Customers
    products: Products
    retention: Retention
    geography: Geography
    source_health: SourceHealth

    @model_validator(mode="after")
    def _mode_rules(self):
        demo = self.meta.mode == "demo"
        if demo and not self.meta.notice:
            raise ValueError("demo payloads must carry a notice saying the data is synthetic")
        for path, metric in iter_metrics(self):
            synthetic = metric.source is SourceId.FIXTURE
            if demo and not synthetic:
                raise ValueError(f"{path}: demo mode may only contain synthetic fixture data")
            if not demo and synthetic:
                raise ValueError(f"{path}: real mode must never contain synthetic data")
        for m in self.seo.milestones:
            if demo != (m.provenance is Provenance.SYNTHETIC):
                raise ValueError(f"milestone {m.title!r}: provenance doesn't match the payload mode")
        for ref in [t.metric for t in self.overview.tiles] + [self.overview.trend]:
            try:
                resolve(self, ref)
            except KeyError:
                raise ValueError(f"overview points at {ref!r}, which isn't a metric") from None
        return self


def iter_metrics(payload: DashboardPayload) -> Iterator[tuple[str, Available | Unavailable]]:
    """Yield (dotted path, metric) for every metric in the payload."""
    for section in SECTIONS:
        model = getattr(payload, section)
        if section == "funnel":
            for step in model.steps:
                yield f"funnel.steps.{step.key}", step.count
            continue
        for name in type(model).model_fields:
            value = getattr(model, name)
            if isinstance(value, (Available, Unavailable)):
                yield f"{section}.{name}", value


def resolve(payload: DashboardPayload, path: str) -> Available | Unavailable:
    for p, metric in iter_metrics(payload):
        if p == path:
            return metric
    raise KeyError(f"no metric at {path!r}")
