"""Independent PostgreSQL transactions/processes in explicitly owned namespaces only."""
from concurrent.futures import ThreadPoolExecutor, TimeoutError
from contextlib import nullcontext
import multiprocessing
import os
import re
import signal
from threading import Event
from time import monotonic
from uuid import uuid4

import pytest
from sqlalchemy import create_engine, event, select, text
from sqlalchemy.engine import make_url
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.db.session import make_engine
from app.models import Base
from app.models.imports import ImportJob, ImportPreview, ItemImportChange
from app.models.inventory import InventoryItem
from app.services import item_import_workflow as workflow
from app.services.import_ownership import ImportOwner
from tests.test_item_import_lifecycle_api import (
    configure_harness, assert_original, mutate, prepare_writer, assert_writer, woo_transport,
    test_distinct_previews_cannot_reuse_global_job_key,
    test_genuine_metadata_constraint_failure_rolls_back_and_replays_original_job,
    test_adjacent_writer_first_is_real_stale_conflict,
    test_terminal_preview_input_and_result_are_frozen,
    test_unstarted_cancel_remains_legal_and_private,
    test_os_disabled_woo_is_not_configured_without_transport_or_sync_run,
    test_normalized_identity_collision_is_conflict_without_unique_policy,
    test_unselected_field_and_unrelated_item_updates_remain_legal,
    test_terminal_retry_with_another_previews_key_returns_own_original_result,
)
from tests.test_os_auth import SECRET


@pytest.fixture
def lifecycle(monkeypatch):
    value = os.environ.get('OPENTIN_OWNERSHIP_POSTGRES_URL')
    assert value, 'Explicit owned-loopback PostgreSQL opt-in is required.'
    url = make_url(value)
    assert url.host == '127.0.0.1' and url.database == 'postgres' and url.username == 'kannankhosla' and not url.password
    control = create_engine(url)
    schema = 'opentin_b4b_' + uuid4().hex
    assert re.fullmatch(r'opentin_b4b_[0-9a-f]{32}', schema)
    with control.begin() as connection:
        connection.exec_driver_sql(f'CREATE SCHEMA "{schema}"')
    settings = Settings(_env_file=None, app_env='test', database_url=value, opentin_os_mode=True, auth_required=False, opentin_os_internal_secret=SECRET, opentin_inventory_schema=schema)
    engine = make_engine(value, settings)
    backend_pids = set()
    @event.listens_for(engine, 'connect')
    def remember_pid(connection, _record):
        backend_pids.add(connection.info.backend_pid)
    monkeypatch.setattr('app.db.session.get_settings', lambda: settings)
    with engine.connect() as connection:
        assert connection.scalar(text('SELECT current_schema()')) == schema
    Base.metadata.create_all(engine)
    harness = configure_harness(engine, settings, monkeypatch)
    harness.url, harness.schema = value, schema
    harness.control, harness.backend_pids = control, backend_pids
    print('OWNED_SCHEMA_CREATE', schema)
    try:
        yield harness
    finally:
        harness.client.close(); engine.dispose()
        with control.begin() as connection:
            connection.exec_driver_sql(f'DROP SCHEMA "{schema}" CASCADE')
        with control.connect() as connection:
            assert connection.scalar(text('SELECT count(*) FROM pg_namespace WHERE nspname=:schema'), {'schema': schema}) == 0
        control.dispose()
        print('OWNED_SCHEMA_REMOVED', schema)


class Pause:
    """Pause after a real function completed, once; never fabricate its answer."""
    def __init__(self, monkeypatch, name, *, after=True):
        self.reached, self.release = Event(), Event()
        original = getattr(workflow, name)
        self.original = original
        self.calls = []
        def wrapped(*args, **kwargs):
            result = original(*args, **kwargs) if after else None
            db = next((arg for arg in args if isinstance(arg, Session)), None)
            if db is not None and db.get_bind().dialect.name == 'postgresql':
                print('REAL_BOUNDARY', name, dict(db.execute(text('SELECT pg_backend_pid() AS pid, txid_current() AS xid, current_schema() AS schema')).mappings().one()))
            self.calls.append(result)
            if not self.reached.is_set():
                self.reached.set()
                assert self.release.wait(15), 'finite scheduling pause expired'
            return result if after else original(*args, **kwargs)
        monkeypatch.setattr(workflow, name, wrapped)

    def wait(self):
        assert self.reached.wait(10), 'real import boundary was not reached'


def pending_or_result(future):
    try:
        return future.result(timeout=.3)
    except TimeoutError:
        return None


def assert_advisory_wait(harness):
    with harness.control.connect() as observer:
        rows = [dict(row) for row in observer.execute(text("SELECT pid,wait_event_type,wait_event,state,query FROM pg_stat_activity WHERE pid=ANY(:pids)"), {'pids': list(harness.backend_pids)}).mappings()]
    assert any(row['wait_event_type'] == 'Lock' and row['wait_event'] == 'advisory' for row in rows), rows
    print('ACTUAL_PG_ADVISORY_WAIT', rows)


@pytest.mark.parametrize('outcome', ['add_items', 'starting_inventory'])
@pytest.mark.parametrize('same_key', [False, True])
def test_same_preview_simultaneous_commits_preserve_original_job(lifecycle, monkeypatch, outcome, same_key):
    preview, source = lifecycle.starting() if outcome == 'starting_inventory' else (lifecycle.preview(), None)
    pause = Pause(monkeypatch, 'stale_rows')
    with ThreadPoolExecutor(2) as pool:
        first = pool.submit(lifecycle.commit, preview, 'original-intent')
        pause.wait()
        second = pool.submit(lifecycle.commit, preview, 'original-intent' if same_key else 'second-intent')
        early = pending_or_result(second)
        pause.release.set()
        first_response, second_response = first.result(15), second.result(15)
    assert first_response.status_code == 200, first_response.text
    assert second_response.status_code in {200, 409}, second_response.text
    if second_response.status_code == 200:
        assert second_response.json() == first_response.json()
    state = assert_original(lifecycle, preview, first_response, source)
    if outcome == 'add_items':
        assert len(state['inventory_items']) == len(state['inventory_audit_events']) == 1
        assert state['stock_movements'] == state['stock_mutation_requests'] == []
    else:
        assert len(state['stock_movements']) == len(state['stock_mutation_requests']) == 1
        assert state['inventory_items'][0]['in_stock'] == 12
    print('SAME_PREVIEW', outcome, same_key, 'early', None if early is None else early.status_code, 'result', first_response.json(), 'state', state)


@pytest.mark.parametrize('outcome', ['add_items', 'starting_inventory'])
def test_cancel_cannot_overwrite_an_active_commit(lifecycle, monkeypatch, outcome):
    preview = lifecycle.starting()[0] if outcome == 'starting_inventory' else lifecycle.preview()
    pause = Pause(monkeypatch, 'set_opening_balance' if outcome == 'starting_inventory' else 'stale_rows')
    with ThreadPoolExecutor(2) as pool:
        first = pool.submit(lifecycle.commit, preview)
        pause.wait()
        cancel = pool.submit(mutate, lifecycle, preview, 'cancel')
        early = pending_or_result(cancel)
        pause.release.set()
        result, denied = first.result(15), cancel.result(15)
    assert denied.status_code == 409, denied.text
    assert_original(lifecycle, preview, result)
    print('CANCEL_ACTIVE', outcome, 'early', None if early is None else early.status_code)


@pytest.mark.parametrize('outcome', ['add_items', 'update_items'])
def test_distinct_previews_serialize_real_absence_and_fingerprint(lifecycle, monkeypatch, outcome):
    if outcome == 'update_items':
        lifecycle.item()
    source = 'SKU,Product name\nLIFE-ITEM,Imported\n' if outcome == 'add_items' else 'SKU,Brand\nLIFE-ITEM,BrandA\n'
    first = lifecycle.preview(outcome, source)
    second = lifecycle.preview(outcome, source.replace('BrandA', 'BrandB'), who=1)
    pause = Pause(monkeypatch, 'stale_rows')
    with ThreadPoolExecutor(2) as pool:
        a = pool.submit(lifecycle.commit, first, 'first')
        pause.wait()
        b = pool.submit(lifecycle.commit, second, 'second', 1)
        early = pending_or_result(b)
        if early is None:
            assert_advisory_wait(lifecycle)
        pause.release.set()
        ar, br = a.result(15), b.result(15)
    assert ar.status_code == 200, ar.text
    assert br.status_code == 409 and br.json()['detail']['code'] == 'stale_preview', br.text
    state = assert_original(lifecycle, first, ar)
    assert len(state['inventory_items']) == 1
    if outcome == 'update_items':
        assert state['inventory_items'][0]['brand'] == 'BrandA'
        brand_changes = [c for c in state['item_import_changes'] if c['field_name'] == 'brand']
        assert len(brand_changes) == 1 and brand_changes[0]['previous_value'] == 'OriginalBrand'
    print('DISTINCT_PREVIEWS', outcome, 'early', None if early is None else early.status_code, 'real_stale_results', pause.calls)


@pytest.mark.parametrize('kind', ['manual_create', 'manual_patch', 'canonical_csv', 'enrichment', 'rollback', 'woo', 'bulk'])
def test_adjacent_writer_and_import_share_actual_boundary(lifecycle, monkeypatch, kind):
    with woo_transport(lifecycle, monkeypatch) if kind == 'woo' else nullcontext():
        preview, writer, source = prepare_writer(lifecycle, kind)
        pause = Pause(monkeypatch, 'stale_rows')
        with ThreadPoolExecutor(2) as pool:
            imported = pool.submit(lifecycle.commit, preview)
            pause.wait()
            adjacent = pool.submit(writer)
            early = pending_or_result(adjacent)
            if early is None:
                assert_advisory_wait(lifecycle)
            # A serialized writer may be blocked before the old stale-check barrier.
            pause.release.set()
            response, written = imported.result(15), adjacent.result(15)
        assert_writer(written, kind)
        state = lifecycle.snapshot()
        if early is not None:
            assert response.status_code == 409 and response.json()['detail']['code'] == 'stale_preview', response.text
        else:
            assert response.status_code in {200, 409}, response.text
            if response.status_code == 200:
                assert_original(lifecycle, preview, response, source)
            else:
                assert response.json()['detail']['code'] == 'stale_preview'
                retry = lifecycle.commit(preview)
                assert retry.status_code == 200 and retry.json()['status'] == 'failed', retry.text
                job = next(j for j in state['import_jobs'] if j['id'] == retry.json()['import_job_id'])
                assert job['result_json'] == retry.json()
                assert not any(c['import_job_id'] == job['id'] for c in state['item_import_changes'])
            if kind == 'manual_create' and response.status_code == 200:
                # Blind manual duplicate ordered after an import remains legal.
                assert len(state['inventory_items']) == 2
        assert state['stock_movements'] == state['stock_mutation_requests'] == []
        print('ADJACENT', kind, 'writer_completed_before_release', early is not None, 'import_status', response.status_code, 'state', state)


@pytest.mark.parametrize('delete_first', [False, True])
def test_profile_delete_and_audit_reference_have_safe_orders(lifecycle, monkeypatch, delete_first):
    profile = lifecycle.profile()
    preview = lifecycle.preview()
    mapped = lifecycle.request('PATCH', f'/api/items/import/previews/{preview}/mapping', json={'mapping': PROFILE_MAPPING, 'mapping_profile_id': profile['id']})
    assert mapped.status_code == 200, mapped.text
    if delete_first:
        assert lifecycle.request('DELETE', f"/api/items/import/profiles/{profile['id']}").status_code == 204
        response = lifecycle.commit(preview)
        assert response.status_code == 409, response.text
        assert lifecycle.snapshot()['inventory_items'] == []
    else:
        pause = Pause(monkeypatch, 'audit_metadata_item', after=False)
        with ThreadPoolExecutor(2) as pool:
            imported = pool.submit(lifecycle.commit, preview)
            pause.wait()
            deleted = pool.submit(lifecycle.request, 'DELETE', f"/api/items/import/profiles/{profile['id']}")
            early = pending_or_result(deleted)
            pause.release.set()
            result, deletion = imported.result(15), deleted.result(15)
        assert result.status_code == 200, result.text
        assert deletion.status_code == 409 and deletion.json()['detail']['code'] == 'profile_in_use', deletion.text
        assert_original(lifecycle, preview, result)
        print('PROFILE_DELETE', 'early', None if early is None else early.status_code)


PROFILE_MAPPING = {'SKU': 'sku', 'Product name': 'product_name'}


@pytest.mark.parametrize('operation', ['mapping', 'correction', 'exclusion', 'revalidate', 'cancel', 'expiry'])
def test_active_starting_input_is_frozen_after_running_job_commit(lifecycle, monkeypatch, operation):
    preview, source = lifecycle.starting(2)
    pause = Pause(monkeypatch, 'set_opening_balance', after=False)
    with ThreadPoolExecutor(2) as pool:
        imported = pool.submit(lifecycle.commit, preview)
        pause.wait()
        private_before = lifecycle.snapshot()
        denied = lifecycle.request('GET', f'/api/items/import/previews/{preview}', who=1) if operation == 'expiry' else mutate(lifecycle, preview, operation, who=1)
        assert denied.status_code == 403 and lifecycle.snapshot() == private_before, denied.text
        if operation == 'expiry':
            from datetime import timedelta
            with Session(lifecycle.engine) as db:
                saved = db.get(ImportPreview, preview)
                saved.expires_at = workflow.utcnow() - timedelta(seconds=1); db.commit()
            response = lifecycle.request('GET', f'/api/items/import/previews/{preview}')
            assert response.status_code == 200 and response.json()['status'] == 'running', response.text
        else:
            response = mutate(lifecycle, preview, operation)
        pause.release.set()
        if operation != 'expiry':
            assert response.status_code == 409, response.text
        result = imported.result(15)
    state = assert_original(lifecycle, preview, result, source)
    assert result.json()['updated_count'] == 2 and result.json()['starting_units'] == 25
    assert len(state['stock_mutation_requests']) == len(state['stock_movements']) == 2


def _crash_worker(url, schema, preview_id, owner_key, stage, sender):
    """A separate OS process with its own engine, transactions and real services."""
    settings = Settings(_env_file=None, app_env='test', database_url=url, opentin_os_mode=True, opentin_inventory_schema=schema, opentin_os_internal_secret=SECRET)
    engine = make_engine(url, settings)
    from app.core.config import get_settings
    import app.services.location_inventory as stock
    seen = 0
    active_db = None
    def stop(db):
        info = dict(db.execute(text('SELECT pg_backend_pid() AS pid, txid_current() AS xid, current_schema() AS schema')).mappings().one())
        sender.send({'stage': stage, 'process': os.getpid(), **info})
        signal.pause()
    if stage in {'before_job_durable', 'metadata_before_job'}:
        original = workflow.stale_rows
        def stale(*args):
            result = original(*args); stop(args[2]); return result
        workflow.stale_rows = stale
    elif stage == 'metadata_after_running':
        original = workflow.apply_metadata_row
        def apply(preview, row, job, db, **kwargs):
            stop(db); return original(preview, row, job, db, **kwargs)
        workflow.apply_metadata_row = apply
    elif stage == 'after_running_job':
        original = workflow.set_opening_balance
        def opening(db, *args, **kwargs):
            stop(db); return original(db, *args, **kwargs)
        workflow.set_opening_balance = opening
    elif stage in {'after_first_proof', 'after_first_proof_with_errors'}:
        original = workflow.set_opening_balance
        def opening(db, *args, **kwargs):
            nonlocal seen
            result = original(db, *args, **kwargs); seen += 1
            if seen == 1: stop(db)
            return result
        workflow.set_opening_balance = opening
    else:
        original = workflow.finalize_job
        def finalize(*args, **kwargs):
            # All real opening proofs are committed before this boundary.
            stop(active_db)
            return original(*args, **kwargs)
        workflow.finalize_job = finalize
    try:
        with Session(engine) as db:
            active_db = db
            preview = workflow.get_preview(db, preview_id, ImportOwner('user', owner_key))
            result = workflow.commit_preview(preview, db, actor='owner@example.invalid', idempotency_key='crash-original')
            sender.send({'unexpected_completion': result})
    finally:
        engine.dispose(); sender.close()


@pytest.mark.parametrize('stage', ['before_job_durable', 'after_running_job', 'after_first_proof', 'before_finalization', 'after_first_proof_with_errors'])
def test_real_process_death_recovers_original_multirow_job_and_proofs(lifecycle, stage):
    preview, source = lifecycle.starting(3)
    if stage.endswith('with_errors'):
        source += 'MISSING,1,Invented Warehouse,R1\nEXCLUDED,1,Invented Warehouse,R1\n'
        preview = lifecycle.preview('starting_inventory', source)
        assert lifecycle.request('PATCH', f'/api/items/import/previews/{preview}/rows/6', json={'excluded': True}).status_code == 200
    with Session(lifecycle.engine) as db:
        owner_key = db.get(ImportPreview, preview).owner_key
    context = multiprocessing.get_context('spawn')
    receiver, sender = context.Pipe(duplex=False)
    process = context.Process(target=_crash_worker, args=(lifecycle.url, lifecycle.schema, preview, owner_key, stage, sender))
    process.start(); sender.close()
    try:
        assert receiver.poll(20), 'child failed to reach real interruption boundary'
        stopped = receiver.recv()
        assert stopped['stage'] == stage and stopped['schema'] == lifecycle.schema, stopped
        before = lifecycle.snapshot()
        durable_job = next((j for j in before['import_jobs'] if j['preview_id'] == preview), None)
        assert (durable_job is None) == (stage == 'before_job_durable')
        expected_proofs = {'before_job_durable': 0, 'after_running_job': 0, 'after_first_proof': 1, 'before_finalization': 3, 'after_first_proof_with_errors': 1}[stage]
        assert len(before['stock_mutation_requests']) == expected_proofs
        os.kill(process.pid, signal.SIGKILL); process.join(10)
        assert process.exitcode == -signal.SIGKILL
        # A real new request must acquire the released exclusion and resume, not stay running.
        if durable_job:
            lifecycle.labels[0] = 'renamed-recovery@example.invalid'
        result = lifecycle.commit(preview, 'different-recovery-key' if durable_job else 'crash-original')
        state = assert_original(lifecycle, preview, result, source)
        if durable_job:
            assert result.json()['import_job_id'] == durable_job['id']
        assert result.json()['updated_count'] == result.json()['successful_count'] == 3
        assert result.json()['failed_count'] == (1 if stage.endswith('with_errors') else 0)
        assert result.json()['excluded_count'] == (1 if stage.endswith('with_errors') else 0)
        assert result.json()['starting_units'] == 39
        assert len(state['import_errors']) == (1 if stage.endswith('with_errors') else 0)
        job = next(j for j in state['import_jobs'] if j['id'] == result.json()['import_job_id'])
        assert all(row['created_by'] == job['created_by'] for row in state['inventory_audit_events'])
        with lifecycle.control.connect() as control:
            assert control.scalar(text('SELECT count(*) FROM pg_stat_activity WHERE pid=:pid'), {'pid': stopped['pid']}) == 0
        assert len(state['stock_mutation_requests']) == len(state['stock_movements']) == len(state['inventory_audit_events']) == 3
        assert sorted(int(i['in_stock']) for i in state['inventory_items']) == [12, 13, 14]
        print('PROCESS_DEATH', stopped, 'exit', process.exitcode, 'before', before, 'after', state)
    finally:
        if process.is_alive(): process.kill(); process.join(10)
        receiver.close()


def test_small_pool_overlap_releases_all_preview_session_locks(lifecycle, monkeypatch):
    from app.db.session import postgres_connect_args
    engine = create_engine(lifecycle.url, connect_args=postgres_connect_args(lifecycle.settings), pool_size=2, max_overflow=0, pool_timeout=2)
    harness = configure_harness(engine, lifecycle.settings, monkeypatch)
    try:
        preview = harness.preview()
        pause = Pause(monkeypatch, 'stale_rows')
        with ThreadPoolExecutor(2) as pool:
            imported = pool.submit(harness.commit, preview)
            pause.wait()
            overlap = pool.submit(harness.commit, preview, 'other')
            early = pending_or_result(overlap)
            pause.release.set()
            first, second = imported.result(15), overlap.result(15)
        assert first.status_code == 200 and second.status_code in {200, 409}, (first.text, second.text)
        assert_original(harness, preview, first)
        with engine.connect() as a, engine.connect() as b:
            pids = [a.scalar(text('SELECT pg_backend_pid()')), b.scalar(text('SELECT pg_backend_pid()'))]
            assert a.scalar(text("SELECT count(*) FROM pg_locks WHERE locktype='advisory' AND pid=ANY(:pids)"), {'pids': pids}) == 0
        print('SMALL_POOL_NO_SESSION_LOCK_LEAK', pids, 'early', None if early is None else early.status_code)
    finally:
        harness.client.close(); engine.dispose()


@pytest.mark.parametrize('stage', ['metadata_before_job', 'metadata_after_running', 'metadata_before_finalization'])
def test_real_metadata_process_death_rolls_back_work_and_recovers_job(lifecycle, stage):
    preview = lifecycle.preview(source='SKU,Product name\nMETA-A,First\nMETA-B,Second\n')
    with Session(lifecycle.engine) as db:
        owner_key = db.get(ImportPreview, preview).owner_key
    context = multiprocessing.get_context('spawn')
    receiver, sender = context.Pipe(duplex=False)
    process = context.Process(target=_crash_worker, args=(lifecycle.url, lifecycle.schema, preview, owner_key, stage, sender))
    process.start(); sender.close()
    try:
        assert receiver.poll(20), 'metadata child did not reach real interruption boundary'
        stopped = receiver.recv(); assert stopped['stage'] == stage
        before = lifecycle.snapshot()
        original_job = next((j for j in before['import_jobs'] if j['preview_id'] == preview), None)
        assert (original_job is None) == (stage == 'metadata_before_job')
        assert before['inventory_items'] == before['inventory_audit_events'] == before['item_import_changes'] == []
        os.kill(process.pid, signal.SIGKILL); process.join(10)
        assert process.exitcode == -signal.SIGKILL
        result = lifecycle.commit(preview, 'crash-original')
        state = assert_original(lifecycle, preview, result)
        if original_job:
            assert result.json()['import_job_id'] == original_job['id']
        assert result.json()['created_count'] == 2 and len(state['inventory_items']) == 2
        assert len(state['inventory_audit_events']) == 2 and len(state['item_import_changes']) == 4
        assert state['stock_movements'] == state['stock_mutation_requests'] == []
        print('METADATA_PROCESS_DEATH', stopped, 'before', before, 'after', state)
    finally:
        if process.is_alive(): process.kill(); process.join(10)
        receiver.close()


def test_distinct_previews_simultaneously_claiming_one_global_key_conflict(lifecycle, monkeypatch):
    first = lifecycle.preview()
    second = lifecycle.preview(source='SKU,Product name\nGLOBAL-SECOND,Second\n', who=1)
    pause = Pause(monkeypatch, 'stale_rows')
    with ThreadPoolExecutor(2) as pool:
        a = pool.submit(lifecycle.commit, first, 'shared-global-key')
        pause.wait()
        b = pool.submit(lifecycle.commit, second, 'shared-global-key', 1)
        early = pending_or_result(b)
        if early is None: assert_advisory_wait(lifecycle)
        pause.release.set()
        first_result, conflict = a.result(15), b.result(15)
    assert conflict.status_code == 409 and conflict.json()['detail']['code'] == 'idempotency_key_conflict', conflict.text
    state = assert_original(lifecycle, first, first_result)
    assert len(state['import_jobs']) == len(state['inventory_items']) == 1
    assert next(p for p in state['import_previews'] if p['id'] == second)['import_job_id'] is None


@pytest.mark.parametrize('case,args', [
    ('test_concurrent_postgres_stock_decrements_serialize', ()),
    ('test_concurrent_postgres_receipt_retries_apply_once', ()),
    ('test_concurrent_manual_order_auto_allocation_preserves_all_reservations', ('monkeypatch',)),
    ('test_concurrent_postgres_completion_and_unpick_cannot_both_commit', ()),
    ('test_concurrent_postgres_location_deactivation_and_receipt_cannot_both_commit', ()),
    ('test_concurrent_postgres_location_deactivation_and_adjustment_cannot_both_commit', ()),
    ('test_concurrent_postgres_fulfillments_consume_picked_units_once', ('monkeypatch', False)),
    ('test_concurrent_postgres_fulfillments_consume_picked_units_once', ('monkeypatch', True)),
    ('test_postgres_fulfillment_waits_for_workflow_lock_and_refreshes_stale_state', ('unpick',)),
    ('test_postgres_fulfillment_waits_for_workflow_lock_and_refreshes_stale_state', ('completion',)),
])
def test_existing_canonical_stock_oracles_in_owned_namespace(lifecycle, monkeypatch, case, args):
    # Invoke inspected functions only; never collect the old public-schema suite.
    from tests import test_postgres_concurrency as canonical
    def owned_engine(value):
        assert value == lifecycle.url
        return lifecycle.engine
    monkeypatch.setenv('OPENTIN_TEST_POSTGRES_URL', lifecycle.url)
    monkeypatch.setattr(canonical, 'make_engine', owned_engine)
    with lifecycle.engine.connect() as connection:
        assert connection.scalar(text('SELECT current_schema()')) == lifecycle.schema
    getattr(canonical, case)(*(monkeypatch if arg == 'monkeypatch' else arg for arg in args))
    print('CANONICAL_STOCK_OWNED_ORACLE', case, args, lifecycle.schema)


@pytest.mark.parametrize('phase', ['metadata', 'starting', 'before_claim', 'before_finalization', 'after_final_commit'])
def test_lost_preview_connection_cannot_overwrite_successful_owner_retry(lifecycle, monkeypatch, phase):
    original_apply, original_opening = workflow.apply_metadata_row, workflow.set_opening_balance
    original_stale, original_finalize = workflow.stale_rows, workflow.finalize_job
    original_rollback, original_commit = Session.rollback, Session.commit
    reached, release = Event(), Event()
    target = {'db': None, 'killed': False, 'paused': False, 'finalizing': False}
    def disconnect(db):
        target['db'] = db; target['killed'] = True
        info = dict(db.execute(text('SELECT pg_backend_pid() AS pid,txid_current() AS xid,current_schema() AS schema')).mappings().one())
        assert info['schema'] == lifecycle.schema
        target['terminated'] = info
        with lifecycle.control.connect().execution_options(isolation_level='AUTOCOMMIT') as control:
            assert control.scalar(text('SELECT pg_terminate_backend(:pid)'), {'pid': info['pid']}) is True
        # A genuine driver error, not a substituted validator/error response.
        db.execute(text('SELECT 1'))
    def apply(preview, row, job, db, **kwargs):
        if target['db'] is None: target['db'] = db
        result = original_apply(preview, row, job, db, **kwargs)
        if phase == 'metadata' and not target['killed']: disconnect(db)
        return result
    def opening(db, *args, **kwargs):
        result = original_opening(db, *args, **kwargs)
        if phase == 'starting' and not target['killed']: disconnect(db)
        return result
    def stale(preview, rows, db):
        result = original_stale(preview, rows, db)
        if phase == 'before_claim' and not target['killed']: disconnect(db)
        return result
    def finalize(*args, **kwargs):
        result = original_finalize(*args, **kwargs)
        target['finalizing'] = True
        if phase == 'before_finalization' and not target['killed']: disconnect(target['db'])
        return result
    def commit(db, *args, **kwargs):
        result = original_commit(db, *args, **kwargs)
        if phase == 'after_final_commit' and db is target['db'] and target['finalizing'] and not target['killed']: disconnect(db)
        return result
    def rollback(db, *args, **kwargs):
        result = original_rollback(db, *args, **kwargs)
        if db is target['db'] and getattr(db.get_bind(), 'invalidated', False) and not target['paused']:
            target['paused'] = True; reached.set(); assert release.wait(15)
        return result
    monkeypatch.setattr(workflow, 'apply_metadata_row', apply)
    monkeypatch.setattr(workflow, 'set_opening_balance', opening)
    monkeypatch.setattr(workflow, 'stale_rows', stale)
    monkeypatch.setattr(workflow, 'finalize_job', finalize)
    monkeypatch.setattr(Session, 'rollback', rollback)
    monkeypatch.setattr(Session, 'commit', commit)
    preview, source = lifecycle.starting(2) if phase == 'starting' else (lifecycle.preview(source='SKU,Product name\nLOSS-A,First\nLOSS-B,Second\n'), 'SKU,Product name\nLOSS-A,First\nLOSS-B,Second\n')
    with ThreadPoolExecutor(1) as pool:
        old = pool.submit(lifecycle.commit, preview, 'lost-connection-original')
        try:
            assert reached.wait(15), 'real invalidated connection did not reach rollback boundary'
            recovered = lifecycle.commit(preview, 'lost-connection-original')
            assert recovered.status_code == 200, recovered.text
            before_old_handler = lifecycle.snapshot()
        finally:
            release.set()
        old_response = old.result(15)
    assert old_response.status_code == 409 and old_response.json()['detail']['code'] == 'preview_interrupted', old_response.text
    assert lifecycle.snapshot() == before_old_handler
    state = assert_original(lifecycle, preview, recovered, source)
    assert recovered.json()['successful_count'] == 2 and recovered.json()['failed_count'] == 0
    if phase == 'starting':
        assert recovered.json()['starting_units'] == 25
        assert len(state['stock_movements']) == len(state['stock_mutation_requests']) == 2
    else:
        assert len(state['inventory_items']) == 2 and len(state['inventory_audit_events']) == 2
        assert state['stock_movements'] == state['stock_mutation_requests'] == []
    print('REAL_CONNECTION_LOSS', phase, target['terminated'], 'recovered_result', recovered.json(), 'state', state)


@pytest.mark.parametrize('boundary', ['pg_try_advisory_lock', 'pg_advisory_unlock'])
def test_connection_loss_at_preview_exclusion_boundary_is_recoverable(lifecycle, boundary):
    preview = lifecycle.preview()
    terminated = []
    def terminate_owned(connection, _cursor, statement, _parameters, _context, _many):
        if boundary in statement and not terminated:
            info = dict(connection.execute(text('SELECT pg_backend_pid() AS pid,current_schema() AS schema')).mappings().one())
            assert info['schema'] == lifecycle.schema
            terminated.append(info)
            with lifecycle.control.connect().execution_options(isolation_level='AUTOCOMMIT') as control:
                assert control.scalar(text('SELECT pg_terminate_backend(:pid)'), {'pid': info['pid']}) is True
    event.listen(lifecycle.engine, 'before_cursor_execute', terminate_owned)
    try:
        interrupted = lifecycle.commit(preview)
        assert interrupted.status_code == 409 and interrupted.json()['detail']['code'] == 'preview_interrupted', interrupted.text
        before_retry = lifecycle.snapshot()
        if boundary == 'pg_try_advisory_lock':
            assert before_retry['import_jobs'] == before_retry['inventory_items'] == []
        else:
            assert len(before_retry['import_jobs']) == len(before_retry['inventory_items']) == 1
            assert before_retry['import_jobs'][0]['status'] == 'completed'
        result = lifecycle.commit(preview)
        assert_original(lifecycle, preview, result)
        if boundary == 'pg_advisory_unlock':
            assert result.json() == before_retry['import_jobs'][0]['result_json']
            assert lifecycle.snapshot() == before_retry
        print('REAL_EXCLUSION_CONNECTION_LOSS', boundary, terminated)
    finally:
        event.remove(lifecycle.engine, 'before_cursor_execute', terminate_owned)
