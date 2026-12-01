"""The private sales boundary and rendered reporting, using invented aggregates only."""
import json
from datetime import date, datetime, timezone

import pytest

from dashboard import config, insights, live_google, live_sales, real
from dashboard.app import create_app
from dashboard.contract import DashboardPayload


def snapshot(days=7):
    start,end=live_google.window(days)
    before_start,before_end=live_google.previous_window(start,end)
    period={'start':str(start),'end':str(end)}
    previous={'start':str(before_start),'end':str(before_end)}
    def metric(value, prior=None, source='woocommerce'):
        return dict(status='available',value=value,source=source,provenance='observed',as_of=str(date.today()),
                    period=period,**({'previous':prior,'previous_period':previous} if prior is not None else {}))
    gap=dict(status='unavailable',source='ga4',summary='Attribution not connected',reason='A verified GA4 purchase-revenue feed is required.')
    return dict(status='available',asOf=datetime.now(timezone.utc).isoformat(),timezone=config.TIMEZONE,rangeDays=days,
        window=period,compareWindow=previous,
        revenue=dict(gross_sales=metric(40.2,20.1),refunds=metric(10.05,0),net_sales=metric(30.15,20.1),
            average_order_value=metric(15.08,20.1),revenue_trend=metric([{'day':str(end),'value':30.15}]),revenue_by_channel=gap),
        orders=dict(orders=metric(2,1),items_per_order=metric(2,2),orders_trend=metric([{'day':str(end),'value':2}])),
        customers=dict(customers=metric(2,1),new_customers=metric(1,1),returning_customers=metric(1,0),repeat_purchase_rate=metric(.5,0)),
        topProducts=metric([dict(name='Synthetic product',brand='Not recorded',units=3,revenue=30.15)]),
        ordersByProvince=metric([dict(label='CA-AB',value=2)]),detail='Read-only WooCommerce sales reporting, including counter orders once.')


class Reply:
    status=200
    headers={'Content-Type':'application/json'}
    def __init__(self, data): self.data=json.dumps(data).encode()
    def read(self, limit): return self.data[:limit]
    def __enter__(self): return self
    def __exit__(self,*args): pass


@pytest.fixture
def sales_connection(monkeypatch):
    monkeypatch.setenv('OPENTIN_ANALYTICS_SALES_URL','http://127.0.0.1:4385/internal/analytics-sales')
    monkeypatch.setenv('OPENTIN_ANALYTICS_SALES_KEY','b'*64)


def test_no_connection_never_calls_the_network(monkeypatch):
    monkeypatch.delenv('OPENTIN_ANALYTICS_SALES_URL',raising=False)
    monkeypatch.setattr(live_sales,'_open',lambda *a,**k:pytest.fail('must stay offline'))
    assert live_sales.fetch_sales(7)==(None,None)


def test_private_get_validates_aggregate_contract_and_sends_no_user_cookie(sales_connection,monkeypatch):
    seen=[]
    def request(req,**kwargs):
        seen.append(req)
        return Reply(snapshot())
    monkeypatch.setattr(live_sales,'_open',request)
    result,error=live_sales.fetch_sales(7)
    assert error is None and result.orders.orders.value==2
    req=seen[0]
    assert req.full_url=='http://127.0.0.1:4385/internal/analytics-sales?range=7'
    assert req.get_method()=='GET' and req.data is None
    assert req.get_header('Authorization')=='Bearer '+'b'*64
    assert req.get_header('Cookie') is None


@pytest.mark.parametrize('url',['https://opentin.ca/internal/analytics-sales','http://localhost:4385/internal/analytics-sales',
    'http://127.0.0.1:4385/anything','http://secret@127.0.0.1:4385/internal/analytics-sales',
    'http://127.0.0.1:4385/internal/analytics-sales?range=7'])
def test_refuses_noncanonical_service_destinations(url,sales_connection,monkeypatch):
    monkeypatch.setenv('OPENTIN_ANALYTICS_SALES_URL',url)
    monkeypatch.setattr(live_sales,'_open',lambda *a,**k:pytest.fail('unsafe destination'))
    result,error=live_sales.fetch_sales(7)
    assert result is None and error


@pytest.mark.parametrize('bad',['pii','wrong_source','window','range','invalid_money'])
def test_bad_reports_become_unavailable_instead_of_rendering_partial_data(bad,sales_connection,monkeypatch):
    data=snapshot()
    if bad=='pii':data['customer_emails']=['private@example.invalid']
    if bad=='wrong_source':data['revenue']['net_sales']['source']='fixture'
    if bad=='window':data['window']['start']='2000-01-01'
    if bad=='range':data['rangeDays']=90
    if bad=='invalid_money':data['revenue']['net_sales']['value']=-1
    monkeypatch.setattr(live_sales,'_open',lambda *a,**k:Reply(data))
    result,error=live_sales.fetch_sales(7)
    assert result is None and error
    assert 'private@' not in error


def test_failure_never_reflects_the_key_or_remote_error(sales_connection,monkeypatch):
    def fail(*a,**k):raise OSError('b'*64+' private provider payload')
    monkeypatch.setattr(live_sales,'_open',fail)
    result,error=live_sales.fetch_sales(7)
    assert result is None and 'private provider' not in error and 'b'*64 not in error


@pytest.mark.parametrize('days',[7,28,90])
def test_report_reaches_sales_pages_and_keeps_order_counts_out_of_the_session_funnel(days,monkeypatch):
    report=live_sales.SalesSnapshot.model_validate(snapshot(days))
    monkeypatch.setattr(live_sales,'fetch_sales',lambda requested:(report,None) if requested==days else (None,None))
    payload=real.build_real_payload(days)
    DashboardPayload.model_validate(payload.model_dump())
    assert payload.revenue.net_sales.value==30.15
    assert payload.orders.orders.value==2
    assert payload.products.top_products.value[0].units==3
    assert payload.geography.orders_by_province.value[0].label=='CA-AB'
    assert payload.funnel.steps[-1].count.status=='unavailable'
    status=next(s for s in payload.source_health.sources if s.id=='woocommerce')
    assert status.state=='connected' and status.last_refreshed
    client=create_app().test_client()
    for slug in ['','revenue','orders','customers','products','geography','performance','sources']:
        response=client.get('/'+slug+f'?range={days}')
        assert response.status_code==200
        assert b'Synthetic product' in response.data if slug=='products' else True
    assert b'/revenue' in client.get('/'+f'?range={days}').data
    overview=client.get('/'+f'?range={days}').data
    assert b'id="revenue.net_sales"' in overview and b'$30.15' in overview
    assert b'id="orders.orders"' in overview
    assert '2 paid orders' in insights.page_summary('overview',payload,True)
    assert 'paid' in insights.page_summary('products',payload,True).lower()


def test_connection_failure_keeps_sales_unavailable_and_explains_the_problem(monkeypatch):
    monkeypatch.setattr(live_sales,'fetch_sales',lambda days:(None,'Sales reporting is unavailable. Check the saved connection and retry.'))
    payload=real.build_real_payload(7)
    assert payload.revenue.net_sales.status=='unavailable'
    status=next(s for s in payload.source_health.sources if s.id=='woocommerce')
    assert status.state=='not_connected' and 'retry' in status.detail
