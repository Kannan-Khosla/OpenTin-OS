"""Dedicated disposable PostgreSQL database only; never the client's database."""
import json
import os
from urllib.parse import urlsplit

import pytest
from sqlalchemy import event,text

from dashboard.database_store import DatabaseStore
from dashboard import email_store


@pytest.fixture
def pg_store(monkeypatch):
    value=os.environ.get('OPENTIN_ANALYTICS_TEST_DATABASE_URL')
    if not value:pytest.skip('Explicit owned Analytics PostgreSQL fixture is required.')
    target=urlsplit(value)
    assert target.hostname=='127.0.0.1' and target.path.startswith('/opentin_analytics_local_')
    store=DatabaseStore(value);store.initialize();store.verify()
    monkeypatch.setattr(email_store,'backend',store)
    yield store,value
    store.close()


def test_postgres_drafts_and_redacted_audit_survive_independent_connection(pg_store):
    store,value=pg_store
    saved=email_store.save('templates',{'name':'Invented PostgreSQL design','blocks':[]})
    email_store.log('design.created',design=saved['id'],recipient='invented@example.invalid')
    with store.engine.connect() as connection:
        assert connection.scalar(text("SELECT count(*) FROM information_schema.tables WHERE table_schema='opentin_analytics' AND table_name IN ('documents','audit')"))==2
    other=DatabaseStore(value);other.verify()
    try:
        assert other.get('templates',saved['id'])==saved
        assert 'invented@example.invalid' not in json.dumps(other.read_log())
    finally:other.close()


def test_postgres_failed_save_rolls_back_the_existing_draft(pg_store):
    store,_=pg_store
    saved=email_store.save('campaigns',{'name':'Preserve this invented draft'})
    def fail(connection,cursor,statement,parameters,context,executemany):
        if statement.startswith('UPDATE opentin_analytics.documents'):raise RuntimeError('invented late storage failure')
    event.listen(store.engine,'before_cursor_execute',fail)
    try:
        with pytest.raises(RuntimeError,match='invented late storage failure'):
            email_store.save('campaigns',{**saved,'name':'Must roll back'})
    finally:event.remove(store.engine,'before_cursor_execute',fail)
    assert email_store.get('campaigns',saved['id'])==saved
