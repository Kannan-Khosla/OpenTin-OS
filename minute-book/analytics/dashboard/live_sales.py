"""Read validated aggregates from Books; WooCommerce keys and order rows never enter Analytics."""
import json
import os
from datetime import datetime, timezone
from typing import Literal
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from pydantic import BaseModel, ConfigDict, Field

from . import live_google
from .contract import Metric, Orders, Customers, Period, ProductRow, Revenue, Slice, Available


class SalesSnapshot(BaseModel):
    model_config=ConfigDict(extra='forbid',frozen=True)
    status: Literal['available']
    asOf: datetime
    timezone: Literal['America/Edmonton']
    rangeDays: Literal[7,28,90]
    window: Period
    compareWindow: Period
    revenue: Revenue
    orders: Orders
    customers: Customers
    topProducts: Metric[list[ProductRow]]
    ordersByProvince: Metric[list[Slice]]
    detail: str=Field(min_length=12,max_length=1500)


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self,*args,**kwargs): return None


_open=build_opener(ProxyHandler({}),_NoRedirect()).open
_failure='Sales reporting is unavailable. Enable approved read-only reporting and check the saved store credentials and source data, then retry.'


def fetch_sales(days: int=28) -> tuple[SalesSnapshot|None,str|None]:
    target=os.environ.get('OPENTIN_ANALYTICS_SALES_URL','')
    key=os.environ.get('OPENTIN_ANALYTICS_SALES_KEY','')
    if not target or not key:return None,None
    try:
        url=urlsplit(target)
        if (days not in (7,28,90) or url.scheme!='http' or url.hostname!='127.0.0.1'
            or not url.port or url.username or url.password or url.query or url.fragment
            or url.path!='/internal/analytics-sales' or len(key)!=64 or any(c not in '0123456789abcdef' for c in key)):
            raise ValueError('Invalid private reporting connection')
        request=Request(target+f'?range={days}',headers={'Authorization':'Bearer '+key,'Accept':'application/json'})
        with _open(request,timeout=35) as response:
            if response.status!=200 or response.headers.get('Content-Type','').split(';')[0]!='application/json':
                raise ValueError('Invalid report response')
            data=response.read(512*1024+1)
        if len(data)>512*1024:raise ValueError('Report too large')
        report=SalesSnapshot.model_validate(json.loads(data))
        start,end=live_google.window(days)
        before_start,before_end=live_google.previous_window(start,end)
        if (report.rangeDays!=days or (report.window.start,report.window.end)!=(start,end)
            or (report.compareWindow.start,report.compareWindow.end)!=(before_start,before_end)
            or report.asOf.tzinfo is None or not -60<=(datetime.now(timezone.utc)-report.asOf).total_seconds()<=660):
            raise ValueError('Report period or refresh time does not match')
        metrics=[*report.revenue,*report.orders,*report.customers,('topProducts',report.topProducts),('ordersByProvince',report.ordersByProvince)]
        for name,metric in metrics:
            expected='ga4' if name=='revenue_by_channel' else 'woocommerce'
            if metric.source!=expected or isinstance(metric,Available) and (metric.provenance!='observed'
                or metric.period!=report.window or metric.previous_period not in (None,report.compareWindow)):
                raise ValueError('Invalid metric provenance')
        return report,None
    except (OSError,ValueError,TypeError):
        return None,_failure
