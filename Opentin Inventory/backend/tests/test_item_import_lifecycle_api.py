"""Durable stored-import identity and immutable inputs, through real API/services."""
from contextlib import contextmanager
import csv
from datetime import timedelta
from io import StringIO
from uuid import uuid4

from fastapi.testclient import TestClient
import httpx
import pytest
from sqlalchemy import create_engine, event, func, select
from sqlalchemy.orm import Session, sessionmaker

from app.core.config import Settings, get_settings
from app.db.session import get_db
from app.main import create_app
from app.models import Base
from app.models.imports import ImportError, ImportJob, ImportPreview, ImportPreviewRow, ItemImportChange
from app.models.inventory import InventoryAuditEvent, InventoryItem, StockMovement
from app.models.stock_mutations import StockMutationRequest
from app.models.woocommerce import WooCommerceSyncRun
from app.services import item_import_workflow as workflow
from app.services.item_enrichment import ENRICHMENT_COLUMNS
from app.services.items import CANONICAL_ITEM_COLUMNS
from tests.test_item_import_ownership_api import Harness, BASE, PROFILE
from tests.test_os_auth import SECRET


class LifecycleHarness(Harness):
    def request(self, method, path, who=0, **kwargs):
        # Each call has its own client/cookie jar so concurrent requests stay independent.
        with TestClient(self.client.app, raise_server_exceptions=False) as client:
            original = self.client
            from copy import copy
            worker = copy(self); worker.client = client
            return Harness.request(worker, method, path, who=who, **kwargs)

    def preview(self, outcome='add_items', source='SKU,Product name\nLIFE-NEW,Invented\n', who=0):
        response = self.request('POST', BASE + '/previews', who, data={'outcome': outcome}, files={'file': ('invented.csv', source, 'text/csv')})
        assert response.status_code == 201, response.text
        assert response.json()['status'] == 'ready', response.text
        return response.json()['preview_id']

    def commit(self, preview, key='original-intent', who=0):
        return self.request('POST', BASE + f'/previews/{preview}/commit', who, json={'idempotency_key': key})

    def item(self, sku='LIFE-ITEM', **values):
        response = self.request('POST', '/api/items', json={'SKU': sku, 'Description': 'Invented', 'Brand': 'OriginalBrand', **values})
        assert response.status_code == 201, response.text
        return response.json()

    def starting(self, count=1):
        for index in range(count):
            self.item(f'START-{index}')
        response = self.request('POST', '/api/locations', json={'warehouse': 'Invented Warehouse', 'code': 'R1', 'name': 'Invented Rack', 'isActive': True})
        assert response.status_code == 201, response.text
        source = 'SKU,Starting quantity,Warehouse,Inventory location\n' + ''.join(f'START-{index},{12+index},Invented Warehouse,R1\n' for index in range(count))
        return self.preview('starting_inventory', source), source

    def snapshot(self):
        with Session(self.engine) as db:
            return {model.__tablename__: [{attribute.columns[0].name: getattr(row, attribute.key) for attribute in model.__mapper__.column_attrs} for row in db.scalars(select(model).order_by(model.id)).all()]
                    for model in (ImportPreview, ImportPreviewRow, ImportJob, ImportError, InventoryItem, ItemImportChange, InventoryAuditEvent, StockMovement, StockMutationRequest, WooCommerceSyncRun)}


def configure_harness(engine, settings, monkeypatch):
    monkeypatch.setattr('app.main.get_settings', lambda: settings)
    app = create_app()
    factory = sessionmaker(engine, autoflush=False)
    def override_db():
        with factory() as db:
            yield db
    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_settings] = lambda: settings
    client = TestClient(app, raise_server_exceptions=False)
    harness = LifecycleHarness(client, engine, settings, 'os' if settings.opentin_os_mode else ('cookie' if settings.auth_required else 'optional'))
    harness.factory = factory
    # Resolve both real subjects before concurrency, avoiding identity setup races.
    for who in (0, 1):
        assert harness.request('GET', '/api/auth/me', who).status_code == 200
    return harness


@pytest.fixture
def lifecycle(tmp_path, monkeypatch):
    engine = create_engine(f'sqlite:///{tmp_path / "lifecycle.sqlite"}', connect_args={'check_same_thread': False, 'timeout': 10})
    @event.listens_for(engine, 'connect')
    def foreign_keys(connection, _):
        connection.execute('PRAGMA foreign_keys=ON')
    Base.metadata.create_all(engine)
    settings = Settings(_env_file=None, app_env='test', auth_required=False, opentin_os_mode=True, opentin_os_internal_secret=SECRET)
    harness = configure_harness(engine, settings, monkeypatch)
    try:
        yield harness
    finally:
        harness.client.close(); engine.dispose()


def assert_original(harness, preview, first, source=None):
    assert first.status_code == 200, first.text
    result = first.json()
    retry = harness.commit(preview, 'different-retry-key')
    assert retry.status_code == 200 and retry.json() == result, retry.text
    state = harness.snapshot()
    jobs = [j for j in state['import_jobs'] if j['preview_id'] == preview]
    assert len(jobs) == 1 and jobs[0]['id'] == result['import_job_id']
    saved = next(p for p in state['import_previews'] if p['id'] == preview)
    assert saved['result_json'] == jobs[0]['result_json'] == result
    assert saved['import_job_id'] == jobs[0]['id']
    receipt = harness.request('GET', f"/api/import-jobs/{jobs[0]['id']}/source-file")
    assert receipt.status_code == 200 and receipt.content == saved['source_file_text'].encode()
    if source is not None:
        assert receipt.content == source.encode()
    return state


def test_distinct_previews_cannot_reuse_global_job_key(lifecycle):
    first = lifecycle.preview()
    second = lifecycle.preview(source='SKU,Product name\nLIFE-SECOND,Second\n')
    result = lifecycle.commit(first, 'globally-unique-intent')
    assert result.status_code == 200, result.text
    collision = lifecycle.commit(second, 'globally-unique-intent')
    assert collision.status_code == 409, collision.text
    assert collision.json()['detail']['code'] == 'idempotency_key_conflict'
    state = assert_original(lifecycle, first, result)
    assert len(state['import_jobs']) == len(state['inventory_items']) == 1
    assert next(p for p in state['import_previews'] if p['id'] == second)['import_job_id'] is None


@pytest.mark.parametrize('operation', ['mapping', 'correction', 'exclusion', 'revalidate', 'cancel'])
def test_terminal_preview_input_and_result_are_frozen(lifecycle, operation):
    preview = lifecycle.preview(); result = lifecycle.commit(preview)
    before = lifecycle.snapshot()
    response = mutate(lifecycle, preview, operation)
    assert response.status_code == 409, response.text
    assert lifecycle.snapshot() == before
    assert_original(lifecycle, preview, result)


def mutate(harness, preview, operation, who=0):
    prefix = BASE + f'/previews/{preview}'
    if operation in {'mapping', 'correction'}:
        detail = harness.request('GET', prefix, who)
        if detail.status_code != 200:
            return detail
        if operation == 'mapping':
            mapping = detail.json()['mapping']
            mapping[next(source for source, destination in mapping.items() if destination != 'sku')] = None
            return harness.request('PATCH', prefix + '/mapping', who, json={'mapping': mapping})
        values = {'starting_quantity': 99} if detail.json()['outcome'] == 'starting_inventory' else {'product_name': 'Changed'}
        return harness.request('PATCH', prefix + '/rows/2', who, json={'values': values})
    if operation == 'exclusion':
        return harness.request('PATCH', prefix + '/rows/2', who, json={'excluded': True})
    return harness.request('POST', prefix + '/' + operation, who)


def test_unstarted_cancel_remains_legal_and_private(lifecycle):
    preview = lifecycle.preview()
    before = lifecycle.snapshot()
    assert mutate(lifecycle, preview, 'cancel', who=1).status_code == 403
    assert lifecycle.snapshot() == before
    assert mutate(lifecycle, preview, 'cancel').status_code == 200
    assert lifecycle.commit(preview).status_code == 409
    assert lifecycle.snapshot()['import_jobs'] == []


def test_genuine_metadata_constraint_failure_rolls_back_and_replays_original_job(lifecycle, monkeypatch):
    preview = lifecycle.preview(source='SKU,Product name\nFIRST,First\nSECOND,Second\n')
    original = workflow.audit_metadata_item
    def invalid_audit(item, job, preview, row, db, **kwargs):
        original(item, job, preview, row, db, **kwargs)
        if row.row_number == 3:
            db.add(ItemImportChange(import_job_id=job.id, preview_id=preview.id, item_id=99999999, sku='invalid-fixture', field_name='brand', previous_value=None, new_value='fixture', source_filename='invented.csv', outcome='add_items', created_by='fixture'))
    monkeypatch.setattr(workflow, 'audit_metadata_item', invalid_audit)
    failed = lifecycle.commit(preview, 'failure-original')
    assert failed.status_code == 500 and failed.json()['detail']['code'] == 'import_transaction_failed', failed.text
    state = lifecycle.snapshot()
    assert state['inventory_items'] == state['item_import_changes'] == state['inventory_audit_events'] == []
    assert len(state['import_jobs']) == 1
    job = state['import_jobs'][0]
    assert job['status'] == 'failed' and job['failed_rows'] == 2
    assert state['import_previews'][0]['import_job_id'] == job['id']
    retry = lifecycle.commit(preview, 'failure-original')
    assert retry.status_code == 200 and retry.json() == job['result_json'], retry.text
    assert retry.json()['import_job_id'] == failed.json()['detail']['import_job_id']
    assert lifecycle.snapshot() == state


def csv_text(columns, rows):
    stream = StringIO(); writer = csv.DictWriter(stream, fieldnames=columns)
    writer.writeheader(); writer.writerows(rows)
    return stream.getvalue()


def prepare_writer(harness, kind):
    field = 'Category' if kind == 'woo' else 'Brand'
    if kind not in {'manual_create', 'canonical_csv'}:
        extra = {'wooProductId': 781234, 'wooProductType': 'simple', 'wooSyncStatus': 'synced'} if kind in {'enrichment', 'woo'} else {}
        item = harness.item(**{field: 'OriginalBrand', **extra})
    else:
        item = None
    outcome = 'add_items' if item is None else 'update_items'
    source = 'SKU,Product name\nLIFE-ITEM,Imported\n' if item is None else f'SKU,{field}\nLIFE-ITEM,ImportedBrand\n'
    if kind == 'rollback':
        previous = harness.preview('update_items', 'SKU,Brand\nLIFE-ITEM,PreviousBrand\n')
        previous_job = harness.commit(previous, 'previous-job').json()['import_job_id']
    preview = harness.preview(outcome, source)
    def writer():
        if kind == 'manual_create':
            return harness.request('POST', '/api/items', who=1, json={'SKU': 'LIFE-ITEM', 'Description': 'Manual duplicate'})
        if kind == 'manual_patch':
            return harness.request('PATCH', f"/api/items/{item['id']}", who=1, json={'Brand': 'AdjacentBrand'})
        if kind == 'rollback':
            return harness.request('POST', f'/api/import-jobs/{previous_job}/rollback', who=1)
        if kind == 'bulk':
            return harness.request('POST', '/api/items/bulk/commit', who=1, json={'item_ids': [item['id']], 'updates': {'brand': 'AdjacentBrand'}})
        if kind == 'canonical_csv':
            row = dict.fromkeys(CANONICAL_ITEM_COLUMNS, ''); row.update({'SKU': 'LIFE-ITEM', 'Description': 'Canonical item', 'Brand': 'AdjacentBrand', 'Unit of Measurement': 'Each', 'Warehouse': 'Synthetic Warehouse', 'Inventory Location': 'R1', 'Default Location': 'R1'})
            return harness.request('POST', '/api/items/import/commit', who=1, files={'file': ('canonical.csv', csv_text(CANONICAL_ITEM_COLUMNS, [row]), 'text/csv')})
        if kind == 'enrichment':
            exported = harness.request('GET', '/api/items/enrichment/export', who=1)
            assert exported.status_code == 200, exported.text
            rows = list(csv.DictReader(StringIO(exported.text))); rows[0]['Brand'] = 'AdjacentBrand'
            return harness.request('POST', '/api/items/enrichment/commit', who=1, data={'import_opening_stock': 'false'}, files={'file': ('enrichment.csv', csv_text(ENRICHMENT_COLUMNS, rows), 'text/csv')})
        return harness.request('POST', '/api/integrations/woocommerce/products/commit', who=1, json={'page': 1, 'per_page': 100})
    return preview, writer, source


def assert_writer(response, kind):
    assert response.status_code == (201 if kind == 'manual_create' else 200), response.text
    if kind in {'canonical_csv', 'enrichment'}:
        assert response.json()['failed_count'] == 0
        assert response.json()['created_count'] + response.json()['updated_count'] == 1
    if kind == 'woo':
        assert response.json()['error_count'] == response.json()['conflict_count'] == 0
        assert response.json()['updated_count'] == 1


@contextmanager
def woo_transport(harness, monkeypatch, *, os_disabled=False):
    from app.api.routes import woocommerce
    harness.settings.woocommerce_base_url = 'http://127.0.0.1:9'
    harness.settings.woocommerce_consumer_key = 'invented-key'
    harness.settings.woocommerce_consumer_secret = 'invented-secret'
    harness.settings.woocommerce_read_enabled = True
    harness.settings.woocommerce_allowed_host = '127.0.0.1'
    harness.settings.woocommerce_read_only = True
    harness.settings.opentin_os_mode = os_disabled
    harness.settings.auth_required = os_disabled
    monkeypatch.setattr(woocommerce, 'SessionLocal', harness.factory)
    monkeypatch.setattr(woocommerce, 'get_settings', lambda: harness.settings)
    calls = []
    def response(method, url, **kwargs):
        assert method == 'GET' and url.startswith('http://127.0.0.1:9/wp-json/wc/v3/products')
        product = {'id': 781234, 'type': 'simple', 'name': 'Invented Woo product', 'sku': 'LIFE-ITEM', 'status': 'publish', 'description': 'Invented', 'regular_price': '3.00', 'price': '3.00', 'sale_price': '', 'categories': [{'id': 1, 'name': 'AdjacentBrand'}], 'manage_stock': False, 'stock_quantity': 0, 'stock_status': 'instock', 'images': [], 'meta_data': [], 'attributes': []}
        calls.append(url)
        return httpx.Response(200, json=[product], headers={'X-WP-TotalPages': '1', 'X-WP-Total': '1'}, request=httpx.Request(method, url))
    monkeypatch.setattr('app.services.woocommerce_client.httpx.request', response)
    original_client = harness.client
    optional_app = create_app()
    optional_app.dependency_overrides.update(original_client.app.dependency_overrides)
    harness.client = TestClient(optional_app, raise_server_exceptions=False)
    try:
        yield calls
    finally:
        harness.client.close(); harness.client = original_client


@pytest.mark.parametrize('kind', ['manual_create', 'manual_patch', 'canonical_csv', 'enrichment', 'rollback', 'bulk'])
def test_adjacent_writer_first_is_real_stale_conflict(lifecycle, kind):
    preview, writer, _ = prepare_writer(lifecycle, kind)
    assert_writer(writer(), kind)
    before = lifecycle.snapshot()
    response = lifecycle.commit(preview)
    assert response.status_code == 409 and response.json()['detail']['code'] == 'stale_preview', response.text
    assert response.json()['detail']['row_numbers'] == [2]
    assert lifecycle.snapshot() == before
    assert before['stock_movements'] == before['stock_mutation_requests'] == []


def test_os_disabled_woo_is_not_configured_without_transport_or_sync_run(lifecycle, monkeypatch):
    with woo_transport(lifecycle, monkeypatch, os_disabled=True) as calls:
        preview, writer, _ = prepare_writer(lifecycle, 'woo')
        response = writer()
        assert response.status_code == 200 and response.json()['status'] == 'not_configured', response.text
        assert response.json()['error_count'] == 1 and calls == []
        assert lifecycle.snapshot()['woocommerce_sync_runs'] == []
        assert lifecycle.commit(preview).status_code == 200


def test_sqlite_writer_and_import_share_real_fresh_read_boundary(lifecycle, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor, TimeoutError
    from threading import Event
    preview, writer, _ = prepare_writer(lifecycle, 'manual_patch')
    reached, release = Event(), Event()
    original = workflow.stale_rows
    def stale(*args):
        result = original(*args)
        if not reached.is_set():
            reached.set(); assert release.wait(10)
        return result
    monkeypatch.setattr(workflow, 'stale_rows', stale)
    with ThreadPoolExecutor(2) as pool:
        imported = pool.submit(lifecycle.commit, preview)
        assert reached.wait(10)
        adjacent = pool.submit(writer)
        try:
            early = adjacent.result(timeout=.3)
        except TimeoutError:
            early = None
        release.set()
        result, written = imported.result(15), adjacent.result(15)
    assert_writer(written, 'manual_patch')
    if early is not None:
        assert result.status_code == 409 and result.json()['detail']['code'] == 'stale_preview', result.text
    else:
        assert result.status_code == 200, result.text
    assert lifecycle.snapshot()['inventory_items'][0]['brand'] == 'AdjacentBrand'


@pytest.mark.parametrize('prefix', ['implicit_read', 'explicit_read', 'existing_write'])
def test_sqlite_global_gate_reserves_writer_after_real_transaction_prefix(lifecycle, prefix):
    from concurrent.futures import ThreadPoolExecutor, TimeoutError
    from app.services.location_inventory import acquire_inventory_serialization_lock
    item = lifecycle.item()
    before = lifecycle.snapshot()
    row_counts = []
    def zero_update_count(_conn, cursor, statement, *_args):
        if statement == 'UPDATE inventory_items SET id = id WHERE false':
            row_counts.append(cursor.rowcount)
    event.listen(lifecycle.engine, 'after_cursor_execute', zero_update_count)
    with Session(lifecycle.engine) as db:
        if prefix == 'explicit_read':
            from sqlalchemy import text
            db.execute(text('BEGIN'))
        saved = db.get(InventoryItem, item['id'])
        if prefix == 'existing_write':
            saved.tags = 'held write'; db.flush()
        acquire_inventory_serialization_lock(db)
        with ThreadPoolExecutor(1) as pool:
            writer = pool.submit(lifecycle.request, 'PATCH', f"/api/items/{item['id']}", 1, json={'Brand': 'AdjacentBrand'})
            try:
                early = writer.result(timeout=.3)
            except TimeoutError:
                early = None
            db.commit()
            result = writer.result(15)
        assert early is None, 'global gate did not reserve the actual SQLite writer boundary'
        assert result.status_code == 200, result.text
    event.remove(lifecycle.engine, 'after_cursor_execute', zero_update_count)
    assert row_counts and set(row_counts) == {0}
    after = lifecycle.snapshot()
    assert after['stock_movements'] == before['stock_movements'] == []
    assert after['stock_mutation_requests'] == before['stock_mutation_requests'] == []
    assert after['inventory_audit_events'] == before['inventory_audit_events'] == []
    assert after['inventory_items'][0]['brand'] == 'AdjacentBrand'
    if prefix == 'existing_write':
        assert after['inventory_items'][0]['tags'] == 'held write'


def test_sqlite_busy_writer_is_deliberate_conflict_with_no_effect(lifecycle):
    def short_wait(connection, _record, _proxy):
        connection.execute('PRAGMA busy_timeout=25')
    event.listen(lifecycle.engine, 'checkout', short_wait)
    try:
        item = lifecycle.item()
        before = lifecycle.snapshot()
        with Session(lifecycle.engine) as held:
            held.get(InventoryItem, item['id']).tags = 'uncommitted-holder'; held.flush()
            response = lifecycle.request('PATCH', f"/api/items/{item['id']}", json={'Brand': 'Blocked'})
            assert response.status_code == 409 and response.json()['detail']['code'] == 'inventory_busy', response.text
            held.rollback()
        assert lifecycle.snapshot() == before
    finally:
        event.remove(lifecycle.engine, 'checkout', short_wait)


@pytest.mark.parametrize('outcome', ['add_items', 'starting_inventory'])
def test_sqlite_busy_after_durable_claim_recovers_same_job(lifecycle, outcome):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event
    preview = lifecycle.starting()[0] if outcome == 'starting_inventory' else lifecycle.preview()
    reached, release = Event(), Event()
    def pause_claim(db):
        if db.get_bind().engine is lifecycle.engine and not reached.is_set() and any(isinstance(obj, ImportJob) and obj.status == 'running' for obj in db.identity_map.values()):
            reached.set(); assert release.wait(10)
    def short_wait(connection, _record, _proxy):
        connection.execute('PRAGMA busy_timeout=25')
    event.listen(Session, 'after_commit', pause_claim)
    event.listen(lifecycle.engine, 'checkout', short_wait)
    try:
        with ThreadPoolExecutor(1) as pool:
            imported = pool.submit(lifecycle.commit, preview)
            assert reached.wait(10)
            with lifecycle.engine.connect() as holder:
                holder.exec_driver_sql('BEGIN IMMEDIATE')
                release.set()
                response = imported.result(15)
                assert response.status_code == 409 and response.json()['detail']['code'] == 'inventory_busy', response.text
                holder.rollback()
        before = lifecycle.snapshot()
        job = next(j for j in before['import_jobs'] if j['preview_id'] == preview)
        assert job['status'] == 'running'
        recovered = lifecycle.commit(preview)
        assert recovered.status_code == 200 and recovered.json()['import_job_id'] == job['id'], recovered.text
        assert_original(lifecycle, preview, recovered)
    finally:
        release.set()
        event.remove(Session, 'after_commit', pause_claim)
        event.remove(lifecycle.engine, 'checkout', short_wait)


def test_sqlite_busy_between_opening_proofs_leaves_recoverable_original_job(lifecycle, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event
    preview, source = lifecycle.starting(2)
    reached, release = Event(), Event()
    original = workflow.set_opening_balance
    def pause(db, *args, **kwargs):
        result = original(db, *args, **kwargs)
        if not reached.is_set():
            reached.set(); assert release.wait(10)
        return result
    monkeypatch.setattr(workflow, 'set_opening_balance', pause)
    def short_wait(connection, _record, _proxy):
        connection.execute('PRAGMA busy_timeout=25')
    event.listen(lifecycle.engine, 'checkout', short_wait)
    try:
        with ThreadPoolExecutor(1) as pool:
            imported = pool.submit(lifecycle.commit, preview)
            assert reached.wait(10)
            with lifecycle.engine.connect() as holder:
                holder.exec_driver_sql('BEGIN IMMEDIATE')
                release.set(); response = imported.result(15)
                assert response.status_code == 409 and response.json()['detail']['code'] == 'inventory_busy', response.text
                holder.rollback()
        before = lifecycle.snapshot()
        assert len(before['stock_mutation_requests']) == 1
        recovered = lifecycle.commit(preview)
        state = assert_original(lifecycle, preview, recovered, source)
        assert recovered.json()['updated_count'] == 2 and recovered.json()['starting_units'] == 25
        assert len(state['stock_mutation_requests']) == len(state['stock_movements']) == 2
    finally:
        release.set(); event.remove(lifecycle.engine, 'checkout', short_wait)


def test_zero_row_sqlite_gate_is_entire_database_neutral(lifecycle):
    from app.services.location_inventory import acquire_inventory_serialization_lock
    lifecycle.item()
    def all_tables():
        with lifecycle.engine.connect() as connection:
            return {table.name: [dict(row) for row in connection.execute(select(table).order_by(*table.primary_key.columns)).mappings()]
                    for table in Base.metadata.sorted_tables}
    before = all_tables()
    counts = []
    def affected(_connection, cursor, statement, *_args):
        if statement == 'UPDATE inventory_items SET id = id WHERE false': counts.append(cursor.rowcount)
    event.listen(lifecycle.engine, 'after_cursor_execute', affected)
    try:
        with Session(lifecycle.engine) as db:
            db.execute(select(InventoryItem)).all()
            acquire_inventory_serialization_lock(db)
            assert not db.dirty and not db.new and not db.deleted
            db.commit()
    finally:
        event.remove(lifecycle.engine, 'after_cursor_execute', affected)
    assert counts == [0] and all_tables() == before


@pytest.mark.parametrize('collision', ['sku', 'barcode'])
def test_normalized_identity_collision_is_conflict_without_unique_policy(lifecycle, collision):
    first = lifecycle.preview(source='SKU,Product name,Barcode\nCase-SKU,First,Case-Barcode\n')
    source = 'SKU,Product name,Barcode\n  case-sku  ,Second,Other-Barcode\n' if collision == 'sku' else 'SKU,Product name,Barcode\nOther-SKU,Second,  case-barcode  \n'
    second = lifecycle.preview(source=source, who=1)
    first_result = lifecycle.commit(first)
    assert first_result.status_code == 200, first_result.text
    before = lifecycle.snapshot()
    stale = lifecycle.commit(second, 'second', who=1)
    assert stale.status_code == 409 and stale.json()['detail']['row_numbers'] == [2], stale.text
    assert lifecycle.snapshot() == before
    manual = lifecycle.item('Case-SKU', Barcode='Case-Barcode')
    assert manual['SKU'] == 'Case-SKU'
    assert len(lifecycle.snapshot()['inventory_items']) == 2


def test_unselected_field_and_unrelated_item_updates_remain_legal(lifecycle):
    item = lifecycle.item()
    other = lifecycle.item('UNRELATED')
    preview = lifecycle.preview('update_items', 'SKU,Brand\nLIFE-ITEM,ImportedBrand\n')
    assert lifecycle.request('PATCH', f"/api/items/{item['id']}", who=1, json={'Tags': 'new tags'}).status_code == 200
    assert lifecycle.request('PATCH', f"/api/items/{other['id']}", who=1, json={'Brand': 'OtherBrand'}).status_code == 200
    state = assert_original(lifecycle, preview, lifecycle.commit(preview))
    assert next(i for i in state['inventory_items'] if i['id'] == other['id'])['brand'] == 'OtherBrand'
    assert state['stock_movements'] == state['stock_mutation_requests'] == []


def _sqlite_crash_worker(url, preview_id, owner_key, sender):
    import os
    import signal
    engine = create_engine(url, connect_args={'check_same_thread': False})
    original = workflow.set_opening_balance
    def after_proof(db, *args, **kwargs):
        result = original(db, *args, **kwargs)
        sender.send({'process': os.getpid(), 'job': kwargs['reference_id']})
        if hasattr(signal, 'pause'):
            signal.pause()
        else:  # Windows: no signal.pause; wait to be killed the same way
            import time
            time.sleep(3600)
        return result
    workflow.set_opening_balance = after_proof
    from app.services.import_ownership import ImportOwner
    try:
        with Session(engine) as db:
            preview = workflow.get_preview(db, preview_id, ImportOwner('user', owner_key))
            workflow.commit_preview(preview, db, actor='owner@example.invalid', idempotency_key='sqlite-crash-original')
    finally:
        engine.dispose(); sender.close()


def test_real_sqlite_process_death_releases_file_exclusion_and_recovers_proofs(lifecycle):
    import multiprocessing
    import os
    import signal
    preview, source = lifecycle.starting(2)
    with Session(lifecycle.engine) as db:
        key = db.get(ImportPreview, preview).owner_key
    context = multiprocessing.get_context('spawn')
    receiver, sender = context.Pipe(duplex=False)
    process = context.Process(target=_sqlite_crash_worker, args=(str(lifecycle.engine.url), preview, key, sender))
    process.start(); sender.close()
    try:
        assert receiver.poll(20), 'SQLite child failed to commit a real opening proof'
        stopped = receiver.recv()
        during = lifecycle.commit(preview, 'sqlite-crash-original')
        assert during.status_code == 409 and during.json()['detail']['code'] == 'preview_in_progress', during.text
        assert len(lifecycle.snapshot()['stock_mutation_requests']) == 1
        if os.name == 'nt':  # Windows: TerminateProcess, reported by multiprocessing as -SIGTERM
            process.kill(); process.join(10)
            assert process.exitcode == -signal.SIGTERM
        else:
            os.kill(process.pid, signal.SIGKILL); process.join(10)
            assert process.exitcode == -signal.SIGKILL
        result = lifecycle.commit(preview, 'sqlite-crash-original')
        state = assert_original(lifecycle, preview, result, source)
        assert result.json()['import_job_id'] == stopped['job']
        assert result.json()['updated_count'] == 2 and result.json()['starting_units'] == 25
        assert len(state['stock_movements']) == len(state['stock_mutation_requests']) == 2
        print('SQLITE_PROCESS_DEATH', stopped, 'exit', process.exitcode, 'after', state)
    finally:
        if process.is_alive(): process.kill(); process.join(10)
        receiver.close()


def test_terminal_retry_with_another_previews_key_returns_own_original_result(lifecycle):
    first = lifecycle.preview()
    second = lifecycle.preview(source='SKU,Product name\nSECOND-INTENT,Second\n')
    original = lifecycle.commit(first, 'first-original')
    other = lifecycle.commit(second, 'second-original')
    assert original.status_code == other.status_code == 200
    before = lifecycle.snapshot()
    replay = lifecycle.commit(first, 'second-original')
    assert replay.status_code == 200 and replay.json() == original.json(), replay.text
    assert replay.json()['import_job_id'] != other.json()['import_job_id']
    assert lifecycle.snapshot() == before


def test_sqlite_real_wal_snapshot_conflict_preserves_callers_pending_work(lifecycle):
    from fastapi import HTTPException
    from sqlalchemy import text
    from app.services.location_inventory import acquire_inventory_serialization_lock
    item = lifecycle.item()
    with lifecycle.engine.connect() as connection:
        assert connection.exec_driver_sql('PRAGMA journal_mode=WAL').scalar() == 'wal'
    with Session(lifecycle.engine) as reader:
        reader.execute(text('BEGIN'))
        saved = reader.get(InventoryItem, item['id'])
        saved.tags = 'caller-pending-tag'
        writer = lifecycle.request('PATCH', f"/api/items/{item['id']}", json={'Brand': 'CommittedWriter'})
        assert writer.status_code == 200, writer.text
        with pytest.raises(HTTPException) as conflict:
            acquire_inventory_serialization_lock(reader)
        assert conflict.value.status_code == 409 and conflict.value.detail['code'] == 'inventory_busy'
        assert reader.in_transaction() and saved in reader.dirty and saved.tags == 'caller-pending-tag'
        reader.rollback()
    state = lifecycle.snapshot()
    assert state['inventory_items'][0]['brand'] == 'CommittedWriter'
    assert state['inventory_items'][0]['tags'] != 'caller-pending-tag'
    assert state['stock_movements'] == state['stock_mutation_requests'] == state['inventory_audit_events'] == []
