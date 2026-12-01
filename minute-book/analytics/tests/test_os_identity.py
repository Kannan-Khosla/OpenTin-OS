import base64
import hashlib
import hmac
import json
import re
import time
from uuid import uuid4

import pytest

from dashboard import email_store
from dashboard.app import create_app

SECRET='Invented analytics service secret with 48 bytes 2030'
ORIGIN='https://os.opentin.ca'


def identity(path='/',method='GET',body=b'',**changes):
    now=int(time.time())
    claims={'sub':'a1111111-1111-4111-8111-111111111111','name':'Local owner','aud':'opentin-analytics',
        'iat':now,'exp':now+15,'nonce':str(uuid4()),'analyticsRead':True,'analyticsManage':True,'inventoryRead':True,'accounting':True,
        'method':method,'path':'/analytics'+path,'origin':ORIGIN,'bodySha256':hashlib.sha256(body).hexdigest()}
    claims.update(changes)
    payload=base64.urlsafe_b64encode(json.dumps(claims,separators=(',',':')).encode()).decode().rstrip('=')
    return payload+'.'+hmac.new(SECRET.encode(),payload.encode(),hashlib.sha256).hexdigest()


@pytest.fixture
def integrated(tmp_path,monkeypatch):
    from dashboard.database_store import DatabaseStore
    backend=DatabaseStore('sqlite:///'+str(tmp_path/'analytics.sqlite'));backend.initialize()
    monkeypatch.setattr(email_store,'backend',None)
    app=create_app(os_secret=SECRET,public_origin=ORIGIN,database_store=backend)
    app.testing=True
    yield app.test_client(),backend
    backend.close();email_store.backend=None


def request(client,path='/',method='GET',body=b'',token=None,origin=None):
    headers={'X-OpenTin-Analytics-Identity':token or identity(path,method,body),'Host':'os.opentin.ca'}
    if method=='POST':headers.update({'Content-Type':'application/x-www-form-urlencoded','Origin':origin or ORIGIN})
    return client.open(path,method=method,data=body,headers=headers,environ_overrides={'SCRIPT_NAME':'/analytics','wsgi.url_scheme':'https'})


def test_private_analytics_refuses_missing_or_cross_app_assertions(integrated):
    client,_=integrated
    assert client.get('/').status_code==401
    for changes in [{'aud':'opentin-inventory'},{'path':'/analytics/seo'},{'method':'POST'},
                    {'bodySha256':'0'*64},{'origin':'https://evil.invalid'},{'analyticsRead':False},
                    {'exp':1},{'iat':True},{'analyticsManage':'true'}]:
        assert request(client,token=identity(**changes)).status_code in (401,403)
    good=request(client);assert good.status_code==200
    html=good.get_data(as_text=True)
    assert '/analytics/static/app.css' in html and '/analytics/traffic' in html
    assert 'OpenTin OS' in html and 'Analytics' in html
    assert request(client,'/api/payload.json').json['meta']['mode']=='real'


def test_origin_csrf_subject_and_replay_guards_preserve_drafts(integrated):
    client,backend=integrated
    html=request(client,'/email').get_data(as_text=True)
    csrf=re.search(r'name="csrf" value="([^"]+)"',html).group(1)
    body=f'csrf={csrf}&name=Invented+campaign'.encode();path='/email/campaigns/new'
    assert request(client,path,'POST',body,origin=ORIGIN+'.evil.invalid').status_code==403
    assert request(client,path,'POST',b'name=NoCSRF').status_code==400
    assert request(client,path,'POST',body,token=identity(path,'POST',body,analyticsManage=False)).status_code==403
    token=identity(path,'POST',body)
    saved=request(client,path,'POST',body,token=token)
    assert saved.status_code==302 and saved.headers['Location'].startswith('/analytics/email/campaigns/')
    assert request(client,path,'POST',body,token=token).status_code==409
    assert len(backend.list_items('campaigns'))==1
    assert request(client,path,'POST',body,token=identity(path,'POST',body,sub='b1111111-1111-4111-8111-111111111111')).status_code==400


def test_preferences_are_prefixed_and_external_actions_do_not_mutate_drafts(integrated):
    client,backend=integrated
    html=request(client,'/email').get_data(as_text=True);csrf=re.search(r'name="csrf" value="([^"]+)"',html).group(1)
    body=f'csrf={csrf}&view=setup&next=/api/auth/logout'.encode()
    response=request(client,'/view','POST',body)
    assert response.status_code==302 and response.headers['Location']=='/analytics/'
    assert any('opentin_analytics_view=setup' in cookie and 'Path=/analytics' in cookie for cookie in response.headers.getlist('Set-Cookie'))
    saved=backend.save('campaigns',{'name':'Retain this original','status':'draft'})
    body=f'csrf={csrf}&action=send&name=Must+not+change'.encode()
    response=request(client,'/email/campaigns/'+saved['id'],'POST',body)
    assert response.status_code==423
    assert backend.get('campaigns',saved['id'])==saved


def test_switching_report_view_preserves_the_mounted_sales_page_and_range(integrated):
    from urllib.parse import urlencode
    client,_=integrated
    html=request(client,'/revenue?range=7').get_data(as_text=True)
    target=re.search(r'name="next" value="([^"]+)"',html).group(1)
    assert target=='/analytics/revenue?range=7'
    csrf=re.search(r'name="csrf" value="([^"]+)"',html).group(1)
    body=urlencode({'csrf':csrf,'view':'setup','next':target}).encode()
    response=request(client,'/view','POST',body)
    assert response.status_code==302 and response.headers['Location']==target
