"""Explicit opt-in real PostgreSQL proof, confined to fresh owned schemas."""
from concurrent.futures import ThreadPoolExecutor
import os
import re
from threading import Barrier
from uuid import uuid4

from fastapi.testclient import TestClient
import pytest
from sqlalchemy import create_engine, inspect, select, text
from sqlalchemy.engine import make_url
from sqlalchemy.orm import Session, sessionmaker

from app.core.config import Settings, get_settings
from app.db.session import get_db, make_engine
from app.main import create_app
from app.models import Base, OSIdentity, User
from app.models.imports import ImportMappingProfile, ImportPreview
from app.services.import_ownership import ImportOwner
from tests.test_item_import_ownership_api import Harness, OPERATIONS, PROFILE, BASE, assert_profile_namespace_concurrency
from tests.test_import_ownership_migration import ownership_migration, run_upgrade, seed_legacy, snapshot_tables, original_storage, REVISION, HEAD_REVISION
from tests.test_os_auth import SECRET


@pytest.fixture
def pg_namespace(monkeypatch):
    value = os.environ.get('OPENTIN_OWNERSHIP_POSTGRES_URL')
    assert value, 'Explicit OPENTIN_OWNERSHIP_POSTGRES_URL is required; run PostgreSQL verification separately.'
    url = make_url(value)
    assert url.host == '127.0.0.1' and url.database == 'postgres' and not url.password
    control = create_engine(url)
    schema = 'opentin_b4a_' + uuid4().hex
    assert re.fullmatch(r'opentin_b4a_[0-9a-f]{32}', schema)
    with control.begin() as connection:
        connection.exec_driver_sql(f'CREATE SCHEMA "{schema}"')
    settings = Settings(_env_file=None, app_env='test', database_url=value, opentin_os_mode=True, auth_required=False, opentin_os_internal_secret=SECRET, opentin_inventory_schema=schema)
    engine = make_engine(value, settings)
    monkeypatch.setattr('app.db.session.get_settings', lambda: settings)
    print(f'OWNED_SCHEMA_CREATE {schema}')
    try:
        with engine.connect() as connection:
            assert connection.scalar(text('SELECT current_schema()')) == schema
        yield engine, settings, value, schema
    finally:
        engine.dispose()
        with control.begin() as connection:
            connection.exec_driver_sql(f'DROP SCHEMA "{schema}" CASCADE')
        with control.connect() as connection:
            assert connection.scalar(text('SELECT count(*) FROM pg_namespace WHERE nspname=:schema'), {'schema': schema}) == 0
        control.dispose()
        print(f'OWNED_SCHEMA_REMOVED {schema}')


@pytest.fixture
def pg_owner(pg_namespace, monkeypatch):
    engine, settings, _, _ = pg_namespace
    Base.metadata.create_all(engine)
    monkeypatch.setattr('app.main.get_settings', lambda: settings)
    app = create_app()
    factory = sessionmaker(engine)
    def db_override():
        with factory() as db:
            yield db
    app.dependency_overrides[get_db] = db_override
    app.dependency_overrides[get_settings] = lambda: settings
    with TestClient(app, raise_server_exceptions=False) as client:
        harness = Harness(client, engine, settings, 'os')
        yield harness
        for extra in harness.extra_clients:
            extra.__exit__(None, None, None)


@pytest.mark.parametrize('namespace', ['user', 'optional'])
def test_postgres_profile_namespace_is_atomic_across_sessions(pg_owner, namespace):
    preview = pg_owner.upload()
    with Session(pg_owner.engine) as db:
        key = db.get(ImportPreview, preview['preview_id']).owner_key if namespace == 'user' else None
    assert_profile_namespace_concurrency(pg_owner.engine, ImportOwner(namespace, key))


@pytest.mark.parametrize('operation', OPERATIONS)
def test_postgres_owner_and_reused_label_claimant_concurrently_use_preview(pg_owner, operation):
    preview = pg_owner.upload()
    pg_owner.rename()
    # Resolve both authenticated identities before the concurrent requests.
    assert pg_owner.request('GET', BASE + '/profiles', who=1).status_code == 200
    barrier = Barrier(2)
    def invoke(who):
        from copy import copy
        with TestClient(pg_owner.client.app, raise_server_exceptions=False) as client:
            worker = copy(pg_owner); worker.client = client
            barrier.wait(timeout=10)
            return worker.operation(preview['preview_id'], operation, who=who)
    with ThreadPoolExecutor(max_workers=2) as pool:
        owner, claimant = list(pool.map(invoke, [0, 1]))
    assert owner.status_code == 200, owner.text
    assert claimant.status_code == 403, claimant.text
    with Session(pg_owner.engine) as db:
        resource = db.get(ImportPreview, preview['preview_id'])
        assert resource.created_by == 'owner@example.invalid'
        assert resource.owner_key == db.get(OSIdentity, pg_owner.subjects[0]).user.import_owner_key


def test_postgres_deletion_integer_reuse_keeps_old_owner_private(pg_owner):
    from tests.test_item_import_ownership_api import test_deleting_user_and_explicit_integer_id_reuse_does_not_transfer_ownership
    test_deleting_user_and_explicit_integer_id_reuse_does_not_transfer_ownership(pg_owner)


def test_postgres_raw_sql_delete_integer_reuse_cannot_claim_old_resources(pg_owner):
    preview = pg_owner.upload(); profile = pg_owner.profile()
    with pg_owner.engine.begin() as connection:
        old_id = connection.scalar(text('SELECT user_id FROM os_identities WHERE subject=:subject'), {'subject': pg_owner.subjects[0]})
        old_key = connection.scalar(text('SELECT import_owner_key FROM users WHERE id=:id'), {'id': old_id})
        connection.execute(text('DELETE FROM users WHERE id=:id'), {'id': old_id})
        new_key = str(uuid4()); assert new_key != old_key
        connection.execute(text("INSERT INTO users (id,email,display_name,password_hash,active,failed_login_count,import_owner_key) VALUES (:id,:email,'Replacement','fixture',true,0,:key)"), {'id': old_id, 'email': pg_owner.labels[0], 'key': new_key})
        connection.execute(text('INSERT INTO os_identities (subject,user_id) VALUES (:subject,:id)'), {'subject': pg_owner.subjects[0], 'id': old_id})
    assert pg_owner.operation(preview['preview_id'], ('GET', '')).status_code == 403
    assert pg_owner.request('GET', BASE + '/profiles').json() == []
    assert pg_owner.request('DELETE', BASE + f'/profiles/{profile["id"]}').status_code == 404


def test_postgres_profiles_duplicate_unicode_and_used_history_are_safe(pg_owner):
    from tests.test_item_import_ownership_api import test_profile_post_and_patch_name_collision_are_deliberate_conflicts, test_already_used_profile_delete_preserves_import_history
    test_profile_post_and_patch_name_collision_are_deliberate_conflicts(pg_owner, 'Éléphant')
    test_already_used_profile_delete_preserves_import_history(pg_owner)


def test_postgres_fresh_full_alembic_and_repeat_are_isolated(pg_namespace, monkeypatch):
    engine, settings, value, schema = pg_namespace
    run_upgrade(value, monkeypatch, schema=schema)
    with engine.begin() as connection:
        assert connection.scalar(text(f'SELECT version_num FROM "{schema}".alembic_version')) == HEAD_REVISION
        ownership_migration(connection, monkeypatch).upgrade()
        ownership_migration(connection, monkeypatch).upgrade()
        inspector = inspect(connection)
        assert {'owner_kind', 'owner_key'} <= {c['name'] for c in inspector.get_columns('import_previews')}
        assert {idx['name'] for idx in inspector.get_indexes('import_mapping_profiles')} >= {'uq_import_profiles_user_name', 'uq_import_profiles_optional_name'}
        assert connection.scalar(text("SELECT count(*) FROM pg_indexes WHERE schemaname=:schema AND indexname LIKE 'uq_import_profiles_%'"), {'schema': schema}) == 2
    run_upgrade(value, monkeypatch, schema=schema)


def test_postgres_populated_old_shape_preserves_history_and_repeats(pg_namespace, monkeypatch):
    import sqlalchemy as sa
    from tests.test_import_ownership_migration import load_old_sqlite
    engine, _, _, _ = pg_namespace
    source = create_engine('sqlite://')
    load_old_sqlite(source)
    old = sa.MetaData()
    old.reflect(source)
    for table in old.tables.values():
        for column in table.columns:
            column.type = column.type.as_generic()
            if isinstance(column.type, sa.DateTime):
                column.type = sa.DateTime(timezone=True)
    old.create_all(engine)
    with engine.begin() as connection:
        seed_legacy(connection)
        before = snapshot_tables(connection)
        before_storage = original_storage(connection)
        migration = ownership_migration(connection, monkeypatch)
        migration.upgrade()
        after = snapshot_tables(connection)
        assert original_storage(connection) == before_storage
        for table, rows in before.items():
            assert [{key: row[key] for key in rows[0]} for row in after[table]] == rows
        assert all(row['owner_kind'] == 'legacy_unknown' and row['owner_key'] is None for row in after['import_previews'] + after['import_mapping_profiles'])
        migration.upgrade()
        assert snapshot_tables(connection) == after
    source.dispose()


def test_postgres_incompatible_index_denies_without_changing_schema(pg_namespace, monkeypatch):
    engine, _, _, _ = pg_namespace
    Base.metadata.create_all(engine)
    with engine.begin() as connection:
        connection.exec_driver_sql('DROP INDEX uq_import_profiles_optional_name')
        connection.exec_driver_sql('CREATE UNIQUE INDEX uq_import_profiles_optional_name ON import_mapping_profiles (name_key)')
        before = [(c['name'], str(c['type']), c['nullable'], c['default']) for c in inspect(connection).get_columns('import_previews')]
        with pytest.raises(RuntimeError, match='unexpected shape'):
            ownership_migration(connection, monkeypatch).upgrade()
        assert [(c['name'], str(c['type']), c['nullable'], c['default']) for c in inspect(connection).get_columns('import_previews')] == before


@pytest.mark.parametrize('name', ['test_concurrent_postgres_stock_decrements_serialize', 'test_concurrent_postgres_receipt_retries_apply_once', 'test_concurrent_postgres_login_failures_enforce_lockout'])
def test_existing_real_postgres_stock_and_auth_regressions_in_owned_schema(pg_namespace, monkeypatch, name):
    from tests import test_postgres_concurrency
    engine, settings, value, _ = pg_namespace
    Base.metadata.create_all(engine)
    monkeypatch.setenv('OPENTIN_TEST_POSTGRES_URL', value)
    monkeypatch.setattr('app.db.session.get_settings', lambda: settings)
    getattr(test_postgres_concurrency, name)()


def test_postgres_only_genuine_unique_violations_become_name_conflicts(pg_owner):
    with pg_owner.engine.begin() as connection:
        connection.exec_driver_sql("ALTER TABLE import_mapping_profiles ADD CONSTRAINT uq_import_profiles_user_name CHECK (name <> 'BLOCKED')")
    response = pg_owner.request('POST', BASE + '/profiles', json={**PROFILE, 'name': 'BLOCKED'})
    assert response.status_code == 500, response.text
    assert pg_owner.request('GET', BASE + '/profiles').json() == []


def test_postgres_cross_schema_foreign_key_is_rejected(pg_namespace, monkeypatch):
    engine, _, _, schema = pg_namespace
    Base.metadata.create_all(engine)
    other = schema + '_other'
    assert re.fullmatch(r'opentin_b4a_[0-9a-f]{32}_other', other)
    try:
        with engine.begin() as connection:
            connection.exec_driver_sql(f'CREATE SCHEMA "{other}"')
            connection.exec_driver_sql(f'CREATE TABLE "{other}".users (id INTEGER PRIMARY KEY)')
            key = inspect(connection).get_foreign_keys('os_identities')[0]['name']
            connection.exec_driver_sql(f'ALTER TABLE os_identities DROP CONSTRAINT "{key}"')
            connection.exec_driver_sql(f'ALTER TABLE os_identities ADD FOREIGN KEY (user_id) REFERENCES "{other}".users(id) ON DELETE CASCADE')
        print(f'OWNED_SCHEMA_CREATE {other}')
        with engine.begin() as connection:
            with pytest.raises(RuntimeError, match='unexpected shape'):
                ownership_migration(connection, monkeypatch).upgrade()
    finally:
        with engine.begin() as connection:
            connection.exec_driver_sql(f'DROP SCHEMA IF EXISTS "{other}" CASCADE')
            assert connection.scalar(text('SELECT count(*) FROM pg_namespace WHERE nspname=:schema'), {'schema': other}) == 0
        print(f'OWNED_SCHEMA_REMOVED {other}')


@pytest.mark.parametrize('table,column', [('users', 'import_owner_key'), ('import_previews', 'owner_kind'), ('import_previews', 'owner_key'), ('import_mapping_profiles', 'owner_kind'), ('import_mapping_profiles', 'owner_key'), ('import_mapping_profiles', 'name_key')])
@pytest.mark.parametrize('expression', ["'99999999-9999-4999-8999-999999999999'", 'NULL'])
def test_postgres_every_new_default_is_validated_before_writes(pg_namespace, monkeypatch, table, column, expression):
    from tests.test_import_ownership_migration import set_unexpected_default, assert_rejected_without_writes
    engine = pg_namespace[0]
    Base.metadata.create_all(engine)
    set_unexpected_default(engine, table, column, expression)
    assert_rejected_without_writes(engine, monkeypatch)


@pytest.mark.parametrize('literal', ['USER', 'u ser', 'us(er)', 'u"ser', "us'er", 'user::text', 'user::character varying', 'user\t'])
@pytest.mark.parametrize('target', ['user', 'preview_check', 'profile_check'])
def test_postgres_sql_literal_bytes_are_never_normalized_away(pg_namespace, monkeypatch, target, literal):
    from tests.test_import_ownership_migration import change_namespace_definition, assert_rejected_without_writes
    engine = pg_namespace[0]
    Base.metadata.create_all(engine)
    change_namespace_definition(engine, target, literal)
    assert_rejected_without_writes(engine, monkeypatch)


@pytest.mark.parametrize('target,literal', [('optional', 'OPTIONAL'), ('name_check', 'LEGACY_UNKNOWN')])
def test_postgres_all_namespace_literal_positions_are_validated(pg_namespace, monkeypatch, target, literal):
    from tests.test_import_ownership_migration import change_namespace_definition, assert_rejected_without_writes
    engine = pg_namespace[0]
    Base.metadata.create_all(engine)
    change_namespace_definition(engine, target, literal)
    assert_rejected_without_writes(engine, monkeypatch)


@pytest.mark.parametrize('table', ['users', 'import_previews', 'import_mapping_profiles'])
@pytest.mark.parametrize('kind', ['index', 'constraint'])
@pytest.mark.parametrize('shape', ['old', 'current'])
def test_postgres_all_old_and_new_uniqueness_is_preflighted(pg_namespace, monkeypatch, table, kind, shape):
    from tests.test_import_ownership_migration import add_unexpected_uniqueness, assert_rejected_without_writes
    engine = pg_namespace[0]
    Base.metadata.create_all(engine)
    if shape == 'old':
        with engine.begin() as connection:
            ownership_migration(connection, monkeypatch).downgrade()
            seed_legacy(connection)
    add_unexpected_uniqueness(engine, table, kind)
    assert_rejected_without_writes(engine, monkeypatch)


@pytest.mark.parametrize('index', range(5))
@pytest.mark.parametrize('option', ['onupdate', 'deferrable', 'not_valid'])
@pytest.mark.parametrize('old', [False, True])
def test_postgres_all_relevant_fk_enforcement_is_preflighted(pg_namespace, monkeypatch, index, option, old):
    from tests.test_import_ownership_migration import prepare_definition_fixture, alter_ownership_fk, assert_rejected_without_writes
    engine = pg_namespace[0]
    prepare_definition_fixture(engine, monkeypatch, old)
    alter_ownership_fk(engine, index, option)
    assert_rejected_without_writes(engine, monkeypatch)


@pytest.mark.parametrize('option', ['defaults', 'match'])
@pytest.mark.parametrize('old', [False, True])
def test_postgres_equivalent_fk_controls_are_compatible(pg_namespace, monkeypatch, option, old):
    from tests.test_import_ownership_migration import prepare_definition_fixture, alter_ownership_fk, assert_definition_control_preserves_values
    engine = pg_namespace[0]
    prepare_definition_fixture(engine, monkeypatch, old)
    for index in range(5):
        alter_ownership_fk(engine, index, option)
    assert_definition_control_preserves_values(engine, monkeypatch)


@pytest.mark.parametrize('table,name', [('import_previews', 'ck_import_previews_owner'), ('import_mapping_profiles', 'ck_import_profiles_owner'), ('import_mapping_profiles', 'ck_import_profiles_name_key')])
@pytest.mark.parametrize('option', ['NOT VALID', 'NO INHERIT'])
def test_postgres_owner_check_enforcement_flags_are_preflighted(pg_namespace, monkeypatch, table, name, option):
    from tests.test_import_ownership_migration import assert_rejected_without_writes
    engine = pg_namespace[0]
    Base.metadata.create_all(engine)
    with engine.begin() as connection:
        check = next(c for c in inspect(connection).get_check_constraints(table) if c['name'] == name)
        connection.exec_driver_sql(f'ALTER TABLE {table} DROP CONSTRAINT {name}')
        connection.exec_driver_sql(f'ALTER TABLE {table} ADD CONSTRAINT {name} CHECK ({check["sqltext"]}) {option}')
    assert_rejected_without_writes(engine, monkeypatch)


@pytest.mark.parametrize('old', [False, True])
@pytest.mark.parametrize('deferred', [False, True])
def test_postgres_expected_unique_enforcement_timing(pg_namespace, monkeypatch, old, deferred):
    from tests.test_import_ownership_migration import prepare_definition_fixture, assert_rejected_without_writes, assert_definition_control_preserves_values
    engine = pg_namespace[0]
    prepare_definition_fixture(engine, monkeypatch, old)
    table, columns = ('import_mapping_profiles', ['created_by', 'outcome', 'name']) if old else ('users', ['import_owner_key'])
    with engine.begin() as connection:
        key = next(k for k in inspect(connection).get_unique_constraints(table) if k['column_names'] == columns)
        quote = connection.dialect.identifier_preparer.quote_identifier
        connection.exec_driver_sql(f'ALTER TABLE {quote(table)} DROP CONSTRAINT {quote(key["name"])}')
        timing = 'DEFERRABLE INITIALLY DEFERRED' if deferred else 'NOT DEFERRABLE INITIALLY IMMEDIATE'
        connection.exec_driver_sql(f'ALTER TABLE {quote(table)} ADD CONSTRAINT {quote(key["name"])} UNIQUE ({",".join(quote(column) for column in columns)}) {timing}')
    if deferred:
        assert_rejected_without_writes(engine, monkeypatch)
    else:
        assert_definition_control_preserves_values(engine, monkeypatch)


def test_postgres_populated_old_all_fk_options_refuse_as_one_plan(pg_namespace, monkeypatch):
    from tests.test_import_ownership_migration import prepare_definition_fixture, alter_ownership_fk, assert_rejected_without_writes
    engine = pg_namespace[0]
    prepare_definition_fixture(engine, monkeypatch, old=True)
    for index in range(5):
        alter_ownership_fk(engine, index, 'onupdate')
    assert_rejected_without_writes(engine, monkeypatch)
