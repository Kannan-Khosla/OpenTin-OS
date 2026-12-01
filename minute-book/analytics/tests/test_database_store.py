from concurrent.futures import ThreadPoolExecutor
import importlib
import importlib.util
import json
import os

import pytest


def store_class():
    assert importlib.util.find_spec('dashboard.database_store'), 'Integrated Analytics needs durable SQL storage.'
    return importlib.import_module('dashboard.database_store').DatabaseStore


def test_drafts_settings_and_redacted_audit_survive_restart_and_delete(tmp_path,monkeypatch):
    from dashboard import email_store
    from dashboard.email_kit import settings
    Store=store_class();url='sqlite:///'+str(tmp_path/'analytics.sqlite')
    backend=Store(url);backend.initialize()
    monkeypatch.setattr(email_store,'backend',backend,raising=False)
    saved=email_store.save('templates',{'name':'Invented design','blocks':[]})
    email_store.log('design.created',design=saved['id'],recipient='invented@example.invalid',note='To invented@example.invalid')
    settings.save_sender({'mailing_address':'Invented local address'})
    assert not (tmp_path/'workspace').exists()
    backend.close();backend=Store(url);backend.initialize();monkeypatch.setattr(email_store,'backend',backend)
    assert email_store.get('templates',saved['id'])==saved
    changed=email_store.save('templates',{**saved,'name':'Revised design'})
    assert changed['created_at']==saved['created_at'] and changed['updated_at']>=saved['updated_at']
    assert settings.load_sender().mailing_address=='Invented local address'
    log=email_store.read_log();assert log[0]['event']=='design.created'
    assert 'invented@example.invalid' not in json.dumps(log)
    assert email_store.delete('templates',saved['id']) is True
    assert email_store.delete('templates',saved['id']) is False
    assert email_store.list_items('templates')==[]
    for invalid in ['../other','bad/id','',42]:
        with pytest.raises(ValueError):email_store.get('templates',invalid)
    with pytest.raises(ValueError):email_store.save('settings',{'name':'cannot cross kind'})
    backend.close()


def test_independent_draft_and_audit_writers_preserve_all_records(tmp_path,monkeypatch):
    from dashboard import email_store
    Store=store_class();backend=Store('sqlite:///'+str(tmp_path/'concurrent.sqlite'));backend.initialize()
    monkeypatch.setattr(email_store,'backend',backend,raising=False)
    def write(i):
        saved=email_store.save('campaigns',{'name':f'Invented draft {i}'})
        email_store.log('campaign.created',campaign=saved['id']);return saved['id']
    with ThreadPoolExecutor(4) as pool:ids=list(pool.map(write,range(12)))
    assert len(set(ids))==12 and len(email_store.list_items('campaigns'))==12 and len(email_store.read_log())==12
    backend.close()


def test_hosted_analytics_requires_postgres_with_verified_tls(monkeypatch):
    module=importlib.import_module('dashboard.database_store');original=module.create_engine;seen={}
    def capture(url,**options):
        seen.update(options.get('connect_args',{}));return original(url,**options)
    monkeypatch.setenv('DYNO','web.1');monkeypatch.setenv('OPENTIN_ANALYTICS_DATABASE_CA_FILE','/invented/system-ca.pem')
    monkeypatch.setattr(module,'create_engine',capture)
    store=module.DatabaseStore('postgresql://invented@127.0.0.1/never_connect')
    assert seen=={'sslmode':'verify-full','sslrootcert':'/invented/system-ca.pem'}
    store.close()
    with pytest.raises(ValueError):module.DatabaseStore('sqlite:///:memory:')
