"""Private authentication readiness, never a stock receiver fixture."""
import asyncio
import base64
from hashlib import sha256
import hmac
import importlib.util
import json
import os
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4
from pathlib import Path

from fastapi import Depends, Request
from fastapi.testclient import TestClient
import pytest
import httpx
from sqlalchemy import create_engine, event, func, select, text
from sqlalchemy.orm import Session

from app.core.config import Settings, get_settings
from app.main import create_app
from app.models import Base, ServiceAssertionNonce, User
from app.services import private_service, route_policy

PATH = '/_services/inventory/v1/readiness'
HEADER = 'X-OpenTin-Service'
KEY = 'L21.3A invented counter service key only 2026'
WEBSITE_KEY = 'L21.3A invented website service key only 2026'
RECEIVING_KEY = 'L21.3A invented receiving service key only 2026'
ACTOR = '90000000-0000-4000-8000-000000000abc'


def assertion(body=b'', key=KEY, omit=(), **overrides):
    now = int(time.time())
    claims = dict(v=1, aud='opentin-inventory-private', service='opentin-books-counter',
                  purpose='stock.counter', operation='boundary.readiness', method='GET', path=PATH,
                  bodySha256=sha256(body).hexdigest(), iat=now, exp=now + 15,
                  nonce=str(uuid4()), actorType='human', actorId=ACTOR)
    claims.update({name: value(now) if callable(value) else value for name, value in overrides.items()})
    for name in omit:
        claims.pop(name)
    payload = base64.urlsafe_b64encode(json.dumps(claims, separators=(',', ':')).encode()).rstrip(b'=').decode()
    return payload + '.' + hmac.new(key.encode(), b'opentin-inventory-service:v1\n' + payload.encode(), sha256).hexdigest()


@pytest.fixture
def private_client(monkeypatch, tmp_path):
    engine = create_engine('sqlite:///' + str(tmp_path / 'private.sqlite'), connect_args={'check_same_thread': False, 'timeout': 0.1})
    Base.metadata.create_all(engine)
    settings = Settings(_env_file=None, app_env='test', database_url=str(engine.url),
                        opentin_os_mode=True, opentin_os_internal_secret='L21.3A invented browser identity key only')
    settings = settings.model_copy(update={'opentin_service_counter_key': KEY,
        'opentin_service_website_key': WEBSITE_KEY, 'opentin_service_receiving_key': RECEIVING_KEY})
    monkeypatch.setattr('app.main.get_settings', lambda: settings)
    module = sys.modules.get('app.services.private_service')
    if module is not None:
        monkeypatch.setattr(module, 'engine', engine)
    app = create_app()
    app.dependency_overrides[get_settings] = lambda: settings
    with TestClient(app) as client:
        client.test_engine = engine
        client.test_settings = settings
        yield client
    engine.dispose()


@pytest.mark.parametrize(('service', 'purpose', 'actor_type', 'key'), [
    ('opentin-books-counter', 'stock.counter', 'human', KEY),
    ('opentin-woocommerce-website', 'stock.website', 'service', WEBSITE_KEY),
    ('opentin-books-receiving', 'receiving.references', 'human', RECEIVING_KEY),
])
def test_actual_app_admits_only_authenticated_private_readiness(private_client, service, purpose, actor_type, key):
    response = private_client.get(PATH, headers={HEADER: assertion(service=service, purpose=purpose, actorType=actor_type, key=key)})
    assert response.status_code == 200, response.text
    assert response.json() == {'protocolVersion': 1, 'stockCommandsImplemented': True}
    assert response.headers['cache-control'] == 'private, no-store'
    assert 'set-cookie' not in response.headers


def test_private_readiness_never_uses_browser_cookie_or_identity(private_client):
    for headers in ({}, {'Cookie': 'opentin_session=forged'}, {'X-OpenTin-Identity': 'forged'}):
        response = private_client.get(PATH, headers=headers)
        assert response.status_code in {401, 403}
        assert 'stockCommandsImplemented' not in response.text


@pytest.mark.parametrize('overrides', [
    {'v': True}, {'v': 2}, {'aud': 'opentin-inventory'}, {'service': 'unknown'},
    {'purpose': 'stock.website'}, {'operation': 'stock.reserve'}, {'method': 'POST'},
    {'path': '/api/items'}, {'bodySha256': '0' * 64}, {'actorType': 'owner'},
    {'actorId': 'owner'}, {'actorId': ACTOR.upper()}, {'nonce': 'not-a-nonce'},
    {'iat': True}, {'exp': False}, {'iat': '1'}, {'exp': '2'},
    {'iat': lambda now: now + 10, 'exp': lambda now: now + 25},
    {'iat': 1, 'exp': 16}, {'exp': lambda now: now + 120}, {'extra': True},
])
def test_private_claims_fail_closed(private_client, overrides):
    response = private_client.get(PATH, headers={HEADER: assertion(**overrides)})
    assert response.status_code == 401
    assert response.json() == {'detail': 'Private Inventory service authentication required.'}


@pytest.mark.parametrize('name', ['v', 'aud', 'service', 'purpose', 'operation', 'method', 'path',
                                  'bodySha256', 'iat', 'exp', 'nonce', 'actorType', 'actorId'])
def test_every_assertion_claim_is_required(private_client, name):
    assert private_client.get(PATH, headers={HEADER: assertion(omit=[name])}).status_code == 401


@pytest.mark.parametrize('path', [
    '/_services/inventory/v1/unknown', PATH + '/', PATH + '?x=1',
    '/inventory' + PATH, '/%5fservices/inventory/v1/readiness',
    '/_services%2finventory/v1/readiness', '/_services//inventory/v1/readiness',
    '/_services/inventory/v1/%72eadiness',
])
def test_private_wire_path_is_exact_through_os_root_path(private_client, path):
    response = private_client.get(path, headers={HEADER: assertion()})
    assert response.status_code in {401, 403}
    assert response.headers['cache-control'] == 'private, no-store'


def test_private_assertion_is_not_browser_authority(private_client):
    assert private_client.get('/api/items', headers={HEADER: assertion()}).status_code in {401, 403}
    assert private_client.post(PATH, content=b'{broken', headers={HEADER: assertion()}).status_code in {401, 403}


def test_get_requires_actual_empty_body_and_no_duplicate_header(private_client):
    for headers, body in [
        ({HEADER: assertion(body=b'x')}, b'x'),
        ([(HEADER, assertion()), (HEADER, assertion())], b''),
        ({HEADER: assertion() + 'x'}, b''),
        ({HEADER: 'x' * 4097}, b''),
        ({HEADER: assertion(key=WEBSITE_KEY)}, b''),
    ]:
        assert private_client.request('GET', PATH, headers=headers, content=body).status_code == 401


def test_replayed_assertion_rejected_fresh_assertion_permits_transport_retry(private_client):
    token = assertion()
    assert private_client.get(PATH, headers={HEADER: token}).status_code == 200
    assert private_client.get(PATH, headers={HEADER: token}).status_code == 401
    assert private_client.get(PATH, headers={HEADER: assertion()}).status_code == 200


def signed_json(raw):
    payload = base64.urlsafe_b64encode(raw).rstrip(b'=').decode()
    return payload + '.' + hmac.new(KEY.encode(), b'opentin-inventory-service:v1\n' + payload.encode(), sha256).hexdigest()


def test_duplicate_json_and_noncanonical_encodings_fail_closed(private_client):
    payload = assertion().split('.')[0]
    raw = base64.urlsafe_b64decode(payload + '=' * (-len(payload) % 4))
    duplicate = raw[:-1] + b',"v":1}'
    for token in [signed_json(duplicate), signed_json(b'[' * 1000 + b'0' + b']' * 1000),
                  payload + '=.' + '0' * 64, 'a.' + '0' * 64]:
        response = private_client.get(PATH, headers={HEADER: token})
        assert response.status_code == 401
        assert response.json() == {'detail': private_service.AUTH_ERROR}


def test_deeply_nested_assertion_json_fails_closed(private_client):
    previous = sys.getrecursionlimit()
    try:
        sys.setrecursionlimit(500)
        token = signed_json(b'[' * 600 + b'0' + b']' * 600)
        response = private_client.get(PATH, headers={HEADER: token})
        assert response.status_code == 401
        assert response.json() == {'detail': private_service.AUTH_ERROR}
    finally:
        sys.setrecursionlimit(previous)


@pytest.mark.parametrize('os_mode', [False, True])
@pytest.mark.parametrize('key', ['', 'short', 'x' * 1025])
def test_missing_or_invalid_service_key_never_falls_back_to_browser(private_client, monkeypatch, os_mode, key):
    settings = private_client.test_settings.model_copy(update={'opentin_os_mode': os_mode,
        'auth_required': False, 'opentin_service_counter_key': key})
    monkeypatch.setattr('app.main.get_settings', lambda: settings)
    app = create_app()
    app.dependency_overrides[get_settings] = lambda: settings
    with TestClient(app) as client:
        for headers in [{}, {HEADER: assertion()}, {'Cookie': 'opentin_session=invented'}]:
            assert client.get(PATH, headers=headers).status_code == 401


def test_standalone_auth_disabled_still_requires_private_authentication(private_client, monkeypatch):
    settings = private_client.test_settings.model_copy(update={'opentin_os_mode': False, 'auth_required': False})
    monkeypatch.setattr('app.main.get_settings', lambda: settings)
    app = create_app()
    app.dependency_overrides[get_settings] = lambda: settings
    with TestClient(app) as client:
        assert client.get(PATH).status_code == 401
        assert client.get(PATH, headers={HEADER: assertion()}).status_code == 200
        assert client.get('/health').status_code == 200


@pytest.fixture
def raw_body_receiver(private_client, monkeypatch):
    """Test-only verifier proof; no stock DTO, command, or production registration."""
    path = '/_services/inventory/v1/test-only-raw-body-proof'
    operation = 'boundary.test-only-raw-body-proof'
    monkeypatch.setattr(private_service, 'SERVICE_OPERATIONS', {**private_service.SERVICE_OPERATIONS, ('POST', path): operation})
    monkeypatch.setattr(route_policy, 'ROUTE_POLICIES', {**route_policy.ROUTE_POLICIES,
        ('POST', path): route_policy.RoutePolicy((), route_policy.OutputProfile.HEALTH, boundary='service')})
    effects = []

    async def receiver(request: Request):
        value = await request.json()
        effects.append(value)
        return {'testOnlyParsed': True}

    app = private_client.app
    from app.api.route import InventoryAPIRoute
    app.router.route_class = InventoryAPIRoute
    app.add_api_route(path, receiver, methods=['POST'], dependencies=[Depends(private_service.require_private_service)])
    app.router.routes.insert(0, app.router.routes.pop())
    app.state.inventory_native_boundaries = route_policy.bind_inventory_native_boundaries(app)
    return private_client, path, operation, effects


def test_exact_raw_bytes_verified_before_test_only_business_json(raw_body_receiver):
    client, path, operation, effects = raw_body_receiver
    body = b' { "message": "caf\\u00e9", "quantity": 1 }\n'
    token = assertion(body, path=path, method='POST', operation=operation)
    headers = {HEADER: token, 'Content-Type': 'application/json'}
    assert client.post(path, content=body.replace(b' 1', b' 2'), headers=headers).status_code == 401
    assert effects == []
    assert client.post(path, content=body, headers=headers).status_code == 200
    assert effects == [{'message': 'café', 'quantity': 1}]
    assert client.post(path, content=body, headers=headers).status_code == 401
    assert len(effects) == 1
    headers[HEADER] = assertion(body, path=path, method='POST', operation=operation)
    assert client.post(path, content=body, headers=headers).status_code == 200
    assert len(effects) == 2


def test_unauthenticated_malformed_and_oversized_bodies_never_reach_json_or_effect(raw_body_receiver):
    client, path, operation, effects = raw_body_receiver
    for body, token in [(b'{secret-do-not-echo', 'forged'), (b'x' * 65537, assertion(b'x' * 65537, path=path, method='POST', operation=operation))]:
        response = client.post(path, content=body, headers={HEADER: token, 'Content-Type': 'application/json'})
        assert response.status_code == 401
        assert response.json() == {'detail': private_service.AUTH_ERROR}
    assert effects == []


def test_test_only_json_receiver_requires_single_json_content_type(raw_body_receiver):
    client, path, operation, effects = raw_body_receiver
    body = b'{"fixture":true}'
    for content_types in [[], [('Content-Type', 'text/plain')], [('Content-Type', 'application/json'), ('Content-Type', 'text/plain')]]:
        headers = [(HEADER, assertion(body, path=path, method='POST', operation=operation)), *content_types]
        assert client.post(path, content=body, headers=headers).status_code == 401
    assert effects == []


def test_chunked_test_only_request_obeys_raw_body_limit(raw_body_receiver):
    client, path, operation, effects = raw_body_receiver
    body = b'x' * 65537
    token = assertion(body, path=path, method='POST', operation=operation)
    response = client.post(path, content=iter([body[:32000], body[32000:]]), headers={HEADER: token, 'Content-Type': 'application/json'})
    assert response.status_code == 401
    assert effects == []


def test_nonce_commit_survives_caller_rollback_without_losing_unrelated_work(private_client):
    engine = private_client.test_engine
    with Session(engine) as db:
        db.add(User(email='kept@fixture.invalid', display_name='Kept', password_hash='invented'))
        db.commit()
        db.add(User(email='rolled-back@fixture.invalid', display_name='Pending', password_hash='invented'))
        token = assertion()
        assert private_client.get(PATH, headers={HEADER: token}).status_code == 200
        assert db.new and db.is_active
        db.rollback()
        assert private_client.get(PATH, headers={HEADER: token}).status_code == 401
        assert db.scalar(select(func.count(User.id))) == 1
        assert db.scalar(select(User.email)) == 'kept@fixture.invalid'


def test_sqlite_writer_busy_refuses_without_rolling_back_caller(private_client):
    with Session(private_client.test_engine) as db:
        db.add(User(email='pending-writer@fixture.invalid', display_name='Pending', password_hash='invented'))
        db.flush()
        response = private_client.get(PATH, headers={HEADER: assertion()})
        assert response.status_code == 503
        assert db.is_active and db.in_transaction()
        db.commit()
    assert private_client.get(PATH, headers={HEADER: assertion()}).status_code == 200
    with Session(private_client.test_engine) as db:
        assert db.scalar(select(User.email)) == 'pending-writer@fixture.invalid'


def test_missing_nonce_storage_refuses_without_readiness_success(private_client):
    ServiceAssertionNonce.__table__.drop(private_client.test_engine)
    response = private_client.get(PATH, headers={HEADER: assertion()})
    assert response.status_code == 503
    assert response.json() == {'detail': 'Private Inventory service is unavailable.'}


def test_nonce_expiry_prunes_only_after_valid_authentication(private_client):
    with private_client.test_engine.begin() as connection:
        connection.execute(ServiceAssertionNonce.__table__.insert().values(service='old', nonce=str(uuid4()), expires_at=1))
    assert private_client.get(PATH, headers={HEADER: assertion(key=WEBSITE_KEY)}).status_code == 401
    with Session(private_client.test_engine) as db:
        assert db.scalar(select(func.count(ServiceAssertionNonce.nonce))) == 1
    assert private_client.get(PATH, headers={HEADER: assertion()}).status_code == 200
    with Session(private_client.test_engine) as db:
        assert db.scalar(select(func.count(ServiceAssertionNonce.nonce)).where(ServiceAssertionNonce.service == 'old')) == 0


WORKER = '''from app.core.config import Settings
Settings.model_config['env_file'] = None
import json, sys
from fastapi.testclient import TestClient
from app.main import app
token = json.load(sys.stdin)['token']
with TestClient(app) as client:
    print(json.dumps({'status': client.get('/_services/inventory/v1/readiness', headers={'X-OpenTin-Service': token}).status_code}))
'''


def test_independent_process_requests_share_nonce_store_and_restart(private_client):
    env = {**os.environ, 'DATABASE_URL': str(private_client.test_engine.url), 'OPENTIN_OS_MODE': 'true',
           'OPENTIN_OS_INTERNAL_SECRET': 'L21.3A invented process browser key only', 'OPENTIN_SERVICE_COUNTER_KEY': KEY}
    token = assertion()
    workers = [subprocess.Popen([sys.executable, '-B', '-c', WORKER], env=env, stdin=subprocess.PIPE,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) for _ in range(2)]
    for worker in workers:
        worker.stdin.write(json.dumps({'token': token}))
        worker.stdin.close()
        worker.stdin = None
    statuses = []
    for worker in workers:
        stdout, stderr = worker.communicate(timeout=30)
        assert worker.returncode == 0, stderr
        statuses.append(json.loads(stdout)['status'])
    assert sorted(statuses) == [200, 401]
    restart = subprocess.run([sys.executable, '-B', '-c', WORKER], env=env, input=json.dumps({'token': token}),
                             capture_output=True, text=True, timeout=30)
    assert restart.returncode == 0, restart.stderr
    assert json.loads(restart.stdout)['status'] == 401
    assert private_client.get(PATH, headers={HEADER: assertion()}).status_code == 200


def nonce_revision():
    path = Path(__file__).resolve().parents[1] / 'alembic/versions/20261130_0043_service_assertions.py'
    spec = importlib.util.spec_from_file_location('l213a_nonce_revision', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def apply_nonce_revision(engine):
    from alembic.migration import MigrationContext
    from alembic.operations import Operations
    with engine.begin() as connection, Operations.context(MigrationContext.configure(connection)):
        nonce_revision().upgrade()


def test_nonce_migration_accepts_exact_current_metadata_bootstrap(private_client):
    apply_nonce_revision(private_client.test_engine)
    assert private_client.get(PATH, headers={HEADER: assertion()}).status_code == 200


def test_nonce_migration_appends_when_missing(private_client):
    ServiceAssertionNonce.__table__.drop(private_client.test_engine)
    apply_nonce_revision(private_client.test_engine)
    assert private_client.get(PATH, headers={HEADER: assertion()}).status_code == 200


def test_nonce_migration_rejects_malformed_existing_table(private_client):
    ServiceAssertionNonce.__table__.drop(private_client.test_engine)
    with private_client.test_engine.begin() as connection:
        connection.execute(text('CREATE TABLE service_assertion_nonces (service TEXT, nonce TEXT, expires_at TEXT)'))
    with pytest.raises(RuntimeError, match='service assertion nonce schema'):
        apply_nonce_revision(private_client.test_engine)


@pytest.mark.parametrize(('definition', 'index', 'trigger'), [
    ('service VARCHAR(64) NOT NULL,nonce VARCHAR(36) NOT NULL,expires_at BIGINT NOT NULL', 'normal', False),
    ('service VARCHAR(65) NOT NULL,nonce VARCHAR(36) NOT NULL,expires_at BIGINT NOT NULL,PRIMARY KEY(service,nonce)', 'normal', False),
    ('service VARCHAR(64) NOT NULL,nonce VARCHAR(36) NOT NULL,expires_at BIGINT,PRIMARY KEY(service,nonce)', 'normal', False),
    ('service VARCHAR(64) NOT NULL,nonce VARCHAR(36) NOT NULL,expires_at INTEGER NOT NULL,PRIMARY KEY(service,nonce)', 'normal', False),
    ('service VARCHAR(64) NOT NULL,nonce VARCHAR(36) NOT NULL,expires_at BIGINT NOT NULL DEFAULT 0,PRIMARY KEY(service,nonce)', 'normal', False),
    ('service VARCHAR(64) NOT NULL,nonce VARCHAR(36) NOT NULL,expires_at BIGINT NOT NULL,PRIMARY KEY(service,nonce)', 'missing', False),
    ('service VARCHAR(64) NOT NULL,nonce VARCHAR(36) NOT NULL,expires_at BIGINT NOT NULL,PRIMARY KEY(service,nonce)', 'partial', False),
    ('service VARCHAR(64) NOT NULL,nonce VARCHAR(36) NOT NULL,expires_at BIGINT NOT NULL,PRIMARY KEY(service,nonce)', 'normal', True),
])
def test_nonce_migration_refusal_preserves_other_schema_and_data(private_client, definition, index, trigger):
    engine = private_client.test_engine
    ServiceAssertionNonce.__table__.drop(engine)
    with engine.begin() as connection:
        connection.execute(text('CREATE TABLE service_assertion_nonces (' + definition + ')'))
        if index != 'missing':
            connection.execute(text('CREATE INDEX ix_service_assertion_nonces_expires_at ON service_assertion_nonces (expires_at)' + (' WHERE expires_at > 0' if index == 'partial' else '')))
        if trigger:
            connection.execute(text('CREATE TRIGGER erase_nonce AFTER INSERT ON service_assertion_nonces BEGIN DELETE FROM service_assertion_nonces; END'))
        connection.execute(text("CREATE TABLE unrelated_fixture (value TEXT NOT NULL)"))
        connection.execute(text("INSERT INTO unrelated_fixture(value) VALUES ('preserve invented marker')"))
        before = connection.execute(text('SELECT type,name,sql FROM sqlite_master ORDER BY type,name')).all()
    with pytest.raises(RuntimeError, match='service assertion nonce schema'):
        apply_nonce_revision(engine)
    with engine.connect() as connection:
        assert connection.execute(text('SELECT type,name,sql FROM sqlite_master ORDER BY type,name')).all() == before
        assert connection.scalar(text('SELECT value FROM unrelated_fixture')) == 'preserve invented marker'


def test_expired_delayed_empty_stream_cannot_reuse_pruned_assertion(private_client):
    async def scenario():
        now = int(time.time())
        expires = now + 15
        token = assertion(iat=now, exp=expires)
        entered, release = asyncio.Event(), asyncio.Event()

        class DelayedEmpty(httpx.AsyncByteStream):
            async def __aiter__(self):
                yield b''
                entered.set()
                await release.wait()

        started = time.monotonic()
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=private_client.app), base_url='http://fixture.invalid') as client:
            first = await client.get(PATH, headers={HEADER: token})
            pending = asyncio.create_task(client.request('GET', PATH, headers={HEADER: token}, content=DelayedEmpty()))
            try:
                await asyncio.wait_for(entered.wait(), 3)
                await asyncio.sleep(max(0, expires + 0.15 - time.time()))
                expired = await client.get(PATH, headers={HEADER: token})
                fresh = await client.get(PATH, headers={HEADER: assertion()})
            finally:
                release.set()
            delayed = await asyncio.wait_for(pending, 3)
        statuses = [response.status_code for response in (first, expired, fresh, delayed)]
        print(json.dumps({'proof': 'delayed-empty-body', 'clock': 'real wall clock', 'declaredLifetimeSeconds': 15,
                          'elapsedSeconds': time.monotonic() - started, 'statuses': statuses}))
        assert statuses == [200, 401, 200, 401]
        assert delayed.json() == {'detail': private_service.AUTH_ERROR}

    asyncio.run(scenario())


@pytest.mark.parametrize('phase', ['write', 'commit'])
def test_expired_assertion_after_real_sqlite_storage_wait_is_denied(private_client, monkeypatch, phase):
    engine = create_engine(str(private_client.test_engine.url), connect_args={'check_same_thread': False, 'timeout': 6})
    monkeypatch.setattr(private_service, 'engine', engine)
    waiting = threading.Event()
    if phase == 'write':
        event.listen(engine, 'before_cursor_execute', lambda connection, cursor, statement, parameters, context, many:
                     waiting.set() if statement.startswith('DELETE') else None)
    else:
        event.listen(engine, 'commit', lambda connection: waiting.set())
    with private_client.test_engine.begin() as connection:
        connection.execute(text('CREATE TABLE repair_wait_marker(value TEXT NOT NULL)'))
        connection.execute(text("INSERT INTO repair_wait_marker VALUES ('preserve unrelated marker')"))
    locker = private_client.test_engine.connect()
    pool = ThreadPoolExecutor(max_workers=1)
    try:
        if phase == 'write':
            locker.exec_driver_sql('BEGIN IMMEDIATE')
            locker.execute(text("UPDATE repair_wait_marker SET value='committed unrelated marker'"))
        else:
            locker.exec_driver_sql('BEGIN')
            locker.execute(text('SELECT * FROM repair_wait_marker')).all()
        now = int(time.time())
        expires = now + 3
        token = assertion(iat=now, exp=expires)
        started = time.monotonic()
        pending = pool.submit(private_client.get, PATH, headers={HEADER: token})
        assert waiting.wait(3), 'request must reach the actual SQLite wait'
        time.sleep(max(0, expires + 0.15 - time.time()))
        assert not pending.done(), 'the owned SQLite lock must still hold the request'
        locker.commit()
        response = pending.result(timeout=4)
        print(json.dumps({'proof': 'sqlite-' + phase + '-wait', 'clock': 'real wall clock',
                          'declaredLifetimeSeconds': 3, 'elapsedSeconds': time.monotonic() - started,
                          'status': response.status_code}))
        assert response.status_code == 401
        assert response.json() == {'detail': private_service.AUTH_ERROR}
        with private_client.test_engine.connect() as connection:
            assert connection.scalar(text('SELECT count(*) FROM service_assertion_nonces')) == (1 if phase == 'commit' else 0)
            assert connection.scalar(text('SELECT value FROM repair_wait_marker')) == (
                'committed unrelated marker' if phase == 'write' else 'preserve unrelated marker')
        fresh = assertion()
        assert private_client.get(PATH, headers={HEADER: fresh}).status_code == 200
        assert private_client.get(PATH, headers={HEADER: fresh}).status_code == 401
    finally:
        locker.rollback(); locker.close()
        pool.shutdown(wait=True)
        engine.dispose()


def install_conflict_policy(engine, policy):
    assert policy in {'IGNORE', 'REPLACE'}
    ServiceAssertionNonce.__table__.drop(engine)
    with engine.begin() as connection:
        connection.execute(text('CREATE TABLE service_assertion_nonces(service VARCHAR(64) NOT NULL,nonce VARCHAR(36) NOT NULL,expires_at BIGINT NOT NULL,PRIMARY KEY(service,nonce) ON CONFLICT ' + policy + ')'))
        connection.execute(text('CREATE INDEX ix_service_assertion_nonces_expires_at ON service_assertion_nonces(expires_at)'))
        connection.execute(text('CREATE TABLE repair_conflict_marker(value TEXT NOT NULL)'))
        connection.execute(text("INSERT INTO repair_conflict_marker VALUES ('preserve invented marker')"))


@pytest.mark.parametrize('policy', ['IGNORE', 'REPLACE'])
def test_nonce_migration_refuses_sqlite_conflict_policy_without_changes(private_client, policy):
    engine = private_client.test_engine
    install_conflict_policy(engine, policy)
    with engine.connect() as connection:
        before = connection.execute(text('SELECT type,name,sql FROM sqlite_master ORDER BY type,name')).all()
    with pytest.raises(RuntimeError, match='service assertion nonce schema'):
        apply_nonce_revision(engine)
    with engine.connect() as connection:
        assert connection.execute(text('SELECT type,name,sql FROM sqlite_master ORDER BY type,name')).all() == before
        assert connection.scalar(text('SELECT value FROM repair_conflict_marker')) == 'preserve invented marker'


@pytest.mark.parametrize('policy', ['IGNORE', 'REPLACE'])
def test_runtime_duplicate_nonce_cannot_use_sqlite_table_conflict_default(private_client, policy):
    install_conflict_policy(private_client.test_engine, policy)
    token = assertion()
    statuses = [private_client.get(PATH, headers={HEADER: token}).status_code for _ in range(2)]
    assert statuses == [200, 401]
    with private_client.test_engine.connect() as connection:
        assert connection.scalar(text('SELECT count(*) FROM service_assertion_nonces')) == 1
        assert connection.scalar(text('SELECT value FROM repair_conflict_marker')) == 'preserve invented marker'


@pytest.mark.parametrize('encoding', [
    [('Content-Encoding', 'gzip')],
    [('Content-Encoding', ''), ('Content-Encoding', 'gzip')],
    [('Content-Encoding', 'gzip'), ('Content-Encoding', '')],
    [('Content-Encoding', '')],
])
def test_request_encoding_fields_are_denied_before_nonce_admission(private_client, encoding):
    token = assertion()
    response = private_client.get(PATH, headers=[(HEADER, token), *encoding])
    assert response.status_code == 401
    assert response.json() == {'detail': private_service.AUTH_ERROR}
    assert response.headers['cache-control'] == 'private, no-store'
    with Session(private_client.test_engine) as db:
        assert db.scalar(select(func.count(ServiceAssertionNonce.nonce))) == 0
    accepted = private_client.get(PATH, headers={HEADER: token, 'Accept-Encoding': 'gzip'})
    assert accepted.status_code == 200
    assert accepted.json() == {'protocolVersion': 1, 'stockCommandsImplemented': True}
    assert private_client.get(PATH, headers={HEADER: token}).status_code == 401


def test_encoding_rejection_precedes_test_only_handler_and_nonce(raw_body_receiver):
    client, path, operation, effects = raw_body_receiver
    body = b'{"fixture":true}'
    token = assertion(body, path=path, method='POST', operation=operation)
    headers = [(HEADER, token), ('Content-Type', 'application/json'),
               ('Content-Encoding', ''), ('Content-Encoding', 'gzip')]
    response = client.post(path, content=body, headers=headers)
    assert response.status_code == 401
    assert effects == []
    with Session(client.test_engine) as db:
        assert db.scalar(select(func.count(ServiceAssertionNonce.nonce))) == 0
    accepted = client.post(path, content=body,
        headers={HEADER: token, 'Content-Type': 'application/json', 'Accept-Encoding': 'gzip'})
    assert accepted.status_code == 200
    assert effects == [{'fixture': True}]
