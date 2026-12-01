"""Ownership schema must be enforced in both fresh and upgraded databases."""
from pathlib import Path
import importlib.util

from alembic import command
from alembic.config import Config
from alembic.migration import MigrationContext
from alembic.operations import Operations
import pytest
from sqlalchemy import create_engine, inspect

from app.models import Base

BACKEND = Path(__file__).resolve().parents[1]
REVISION = '20261129_0042'
HEAD_REVISION = '20261130_0045'


def test_current_metadata_has_durable_identity_and_explicit_owner_states():
    engine = create_engine('sqlite://')
    Base.metadata.create_all(engine)
    inspector = inspect(engine)
    assert 'import_owner_key' in {c['name'] for c in inspector.get_columns('users')}
    for table in ['import_previews', 'import_mapping_profiles']:
        assert {'owner_kind', 'owner_key'} <= {c['name'] for c in inspector.get_columns(table)}
        assert any('owner' in check['name'] for check in inspector.get_check_constraints(table))
    assert {'uq_import_profiles_user_name', 'uq_import_profiles_optional_name'} <= {idx['name'] for idx in inspector.get_indexes('import_mapping_profiles')}


def ownership_migration(connection, monkeypatch):
    path = BACKEND / f'alembic/versions/{REVISION}_import_ownership.py'
    spec = importlib.util.spec_from_file_location('import_ownership_migration', path)
    migration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(migration)
    monkeypatch.setattr(migration.context, 'is_offline_mode', lambda: False)
    migration.op = Operations(MigrationContext.configure(connection))
    return migration


def run_upgrade(url, monkeypatch, target='head', schema=None):
    from app.core.config import Settings
    settings = Settings(_env_file=None, app_env='test', database_url=url, opentin_inventory_schema=schema or '')
    monkeypatch.setattr('app.core.config.get_settings', lambda: settings)
    config = Config(str(BACKEND / 'alembic.ini'))
    config.set_main_option('script_location', str(BACKEND / 'alembic'))
    command.upgrade(config, target)


def test_actual_old_0041_fixture_upgrades_to_explicit_unclaimed_ownership(tmp_path, monkeypatch):
    import sqlite3
    path = tmp_path / 'actual-old.sqlite'
    raw = sqlite3.connect(path)
    raw.executescript((BACKEND / 'tests/fixtures/import_ownership_0041.sql').read_text())
    raw.close()
    url = f'sqlite:///{path}'
    run_upgrade(url, monkeypatch)
    engine = create_engine(url)
    inspector = inspect(engine)
    assert {'owner_kind', 'owner_key'} <= {c['name'] for c in inspector.get_columns('import_previews')}
    with engine.connect() as connection:
        assert connection.exec_driver_sql('SELECT version_num FROM alembic_version').scalar_one() == HEAD_REVISION
    engine.dispose()


def test_ownership_migration_requires_online_introspection_before_ddl(monkeypatch, capsys):
    config = Config(str(BACKEND / 'alembic.ini'))
    config.set_main_option('script_location', str(BACKEND / 'alembic'))
    with pytest.raises(RuntimeError, match='online'):
        command.upgrade(config, '20261023_0041:head', sql=True)
    assert 'ALTER TABLE' not in capsys.readouterr().out


def load_old_sqlite(engine):
    raw = engine.raw_connection()
    raw.executescript((BACKEND / 'tests/fixtures/import_ownership_0041.sql').read_text())
    raw.close()


def seed_legacy(connection):
    from datetime import datetime, timezone
    import sqlalchemy as sa
    from sqlalchemy.orm import Session
    from app.models.imports import ImportJob
    from app.models.inventory import InventoryItem
    metadata = sa.MetaData()
    metadata.reflect(connection, only=['users', 'user_sessions', 'os_identities', 'import_jobs', 'import_previews', 'import_preview_rows', 'import_mapping_profiles', 'item_import_changes', 'inventory_items'])
    with Session(connection) as db:
        item = InventoryItem(sku='INVENTED-LEGACY', unit_cost='4.25')
        job = ImportJob(file_name='invented.csv', import_type='items_add_items', outcome='add_items', created_by='old-label', result_json={'proof': 'unchanged', 'unit_cost': '4.25'})
        db.add_all([item, job]); db.flush()
        item_id, job_id = item.id, job.id
        db.commit()
    connection.execute(metadata.tables['users'].insert(), {'id': 41, 'email': 'invented@example.invalid', 'display_name': 'Legacy inventor', 'password_hash': 'not-a-real-password', 'active': True, 'failed_login_count': 0})
    connection.execute(metadata.tables['user_sessions'].insert(), {'id': 42, 'user_id': 41, 'token_hash': 'a' * 64, 'expires_at': datetime(2099, 1, 1, tzinfo=timezone.utc)})
    connection.execute(metadata.tables['os_identities'].insert(), {'subject': '11111111-1111-4111-8111-111111111111', 'user_id': 41})
    connection.execute(metadata.tables['import_mapping_profiles'].insert(), {'id': 43, 'name': 'Éléphant RAW', 'outcome': 'add_items', 'source_signature': 'b' * 64, 'source_headers': ['SKU'], 'mapping_json': {'SKU': 'sku'}, 'created_by': 'old-label'})
    for index, status in enumerate(['draft', 'ready', 'running', 'unexpected', 'committed', 'cancelled', 'expired']):
        preview_id = f'22222222-2222-4222-8222-{index:012d}'
        connection.execute(metadata.tables['import_previews'].insert(), {'id': preview_id, 'outcome': 'add_items', 'file_name': 'invented.csv', 'file_sha256': 'c' * 64, 'source_file_text': 'SKU,Unit cost\r\nINVENTED-LEGACY,4.25\r\n', 'schema_version': 'old', 'source_headers': ['SKU', 'Unit cost'], 'source_columns_json': [], 'mapping_json': {'SKU': 'sku'}, 'options_json': {'mapping_profile_id': 43}, 'summary_json': {'cost': '4.25'}, 'status': status, 'result_json': {'proof': 'exact result'}, 'import_job_id': job_id, 'created_by': 'system' if index == 0 else 'old-label', 'expires_at': datetime(2099, 1, 1, tzinfo=timezone.utc)})
        connection.execute(metadata.tables['import_preview_rows'].insert(), {'id': 50 + index, 'preview_id': preview_id, 'row_number': 2, 'sku': 'INVENTED-LEGACY', 'source_data': {'SKU': 'INVENTED-LEGACY', 'Unit cost': '4.25'}, 'normalized_data': {'unit_cost': '4.25'}, 'corrected_data': {}, 'existing_item_id': item_id, 'source_item_hash': 'd' * 64, 'proposed_changes': {}, 'issues_json': [], 'state': 'will_update', 'excluded': False})
    connection.execute(metadata.tables['item_import_changes'].insert(), {'id': 60, 'import_job_id': job_id, 'preview_id': preview_id, 'item_id': item_id, 'sku': 'INVENTED-LEGACY', 'field_name': 'unit_cost', 'previous_value': '2.25', 'new_value': '4.25', 'source_filename': 'invented.csv', 'outcome': 'add_items', 'mapping_profile_id': 43, 'created_by': 'old-label'})


def snapshot_tables(connection):
    import sqlalchemy as sa
    tables = ['users', 'user_sessions', 'os_identities', 'import_jobs', 'import_previews', 'import_preview_rows', 'import_mapping_profiles', 'item_import_changes', 'inventory_items']
    return {table: [dict(row) for row in connection.execute(sa.text(f'SELECT * FROM {table} ORDER BY 1')).mappings()] for table in tables}


@pytest.mark.parametrize('foreign_keys', [False, True])
def test_populated_old_schema_preserves_every_original_value_and_reference(tmp_path, monkeypatch, foreign_keys):
    engine = create_engine(f'sqlite:///{tmp_path / "populated.sqlite"}')
    load_old_sqlite(engine)
    with engine.begin() as connection:
        seed_legacy(connection)
        before = snapshot_tables(connection)
        before_storage = original_storage(connection)
    with engine.connect() as connection:
        connection.exec_driver_sql(f'PRAGMA foreign_keys={int(foreign_keys)}'); connection.commit()
        migration = ownership_migration(connection, monkeypatch)
        with migration.op.get_context().begin_transaction(_per_migration=True):
            migration.upgrade()
        after = snapshot_tables(connection)
        assert original_storage(connection) == before_storage
        for table, rows in before.items():
            assert [{key: row[key] for key in rows[0]} for row in after[table]] == rows
        assert all(row['owner_kind'] == 'legacy_unknown' and row['owner_key'] is None for row in after['import_previews'] + after['import_mapping_profiles'])
        assert all(row['name_key'] is None for row in after['import_mapping_profiles'])
        assert len(after['users'][0]['import_owner_key']) == 36
        assert not connection.exec_driver_sql('PRAGMA foreign_key_check').all()
        assert bool(connection.exec_driver_sql('PRAGMA foreign_keys').scalar()) == foreign_keys
        connection.commit()
        with migration.op.get_context().begin_transaction(_per_migration=True):
            migration.upgrade()
        assert snapshot_tables(connection) == after
    engine.dispose()


def test_fresh_full_alembic_and_direct_repeat_accept_current_metadata(tmp_path, monkeypatch):
    url = f'sqlite:///{tmp_path / "fresh.sqlite"}'
    run_upgrade(url, monkeypatch)
    engine = create_engine(url)
    with engine.begin() as connection:
        migration = ownership_migration(connection, monkeypatch)
        migration.upgrade(); migration.upgrade()
        assert connection.exec_driver_sql('SELECT version_num FROM alembic_version').scalar_one() == HEAD_REVISION
    run_upgrade(url, monkeypatch)
    engine.dispose()


@pytest.mark.parametrize('damage', ['owner_type', 'owner_check', 'owner_index', 'history_fk', 'owner_default', 'legacy_unique'])
def test_incompatible_shape_is_rejected_before_migration_changes(tmp_path, monkeypatch, damage):
    import sqlalchemy as sa
    engine = create_engine(f'sqlite:///{tmp_path / "damaged.sqlite"}')
    Base.metadata.create_all(engine)
    with engine.begin() as connection:
        if damage == 'owner_index':
            connection.exec_driver_sql('DROP INDEX uq_import_profiles_optional_name')
            connection.exec_driver_sql('CREATE UNIQUE INDEX uq_import_profiles_optional_name ON import_mapping_profiles (name_key)')
        elif damage == 'legacy_unique':
            connection.exec_driver_sql('CREATE UNIQUE INDEX uq_import_mapping_profiles_actor_outcome_name ON import_mapping_profiles (created_by, outcome, name)')
        else:
            table, old, new = {
                'owner_default': ('import_previews', "DEFAULT 'legacy_unknown'", "DEFAULT 'optional'"),
                'owner_type': ('import_previews', 'owner_key VARCHAR(36)', 'owner_key INTEGER'),
                'owner_check': ('import_previews', "ELSE false END", 'ELSE true END'),
                'history_fk': ('item_import_changes', 'REFERENCES import_mapping_profiles (id)', 'REFERENCES import_jobs (id)'),
            }[damage]
            connection.exec_driver_sql('PRAGMA writable_schema=ON')
            connection.execute(sa.text('UPDATE sqlite_master SET sql=replace(sql,:old,:new) WHERE type=\'table\' AND name=:table'), {'old': old, 'new': new, 'table': table})
            connection.exec_driver_sql('PRAGMA writable_schema=OFF')
    engine.dispose()
    engine = create_engine(f'sqlite:///{tmp_path / "damaged.sqlite"}')
    with engine.begin() as connection:
        before = connection.exec_driver_sql('SELECT type,name,sql FROM sqlite_master ORDER BY name').all()
        with pytest.raises(RuntimeError, match='unexpected shape'):
            ownership_migration(connection, monkeypatch).upgrade()
        assert connection.exec_driver_sql('SELECT type,name,sql FROM sqlite_master ORDER BY name').all() == before
    engine.dispose()


def test_lossy_downgrade_is_rejected_before_any_ddl(tmp_path, monkeypatch):
    from sqlalchemy.orm import Session
    from app.models.imports import ImportMappingProfile
    engine = create_engine(f'sqlite:///{tmp_path / "downgrade-conflict.sqlite"}')
    Base.metadata.create_all(engine)
    with Session(engine) as db:
        for key in ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']:
            db.add(ImportMappingProfile(name='same raw', name_key='same raw', outcome='add_items', source_signature='a' * 64, source_headers=['SKU'], mapping_json={'SKU': 'sku'}, created_by='same label', owner_kind='user', owner_key=key))
        db.commit()
    with engine.begin() as connection:
        before = connection.exec_driver_sql('SELECT type,name,sql FROM sqlite_master ORDER BY name').all()
        with pytest.raises(RuntimeError, match='would lose data'):
            ownership_migration(connection, monkeypatch).downgrade()
        assert connection.exec_driver_sql('SELECT type,name,sql FROM sqlite_master ORDER BY name').all() == before
    engine.dispose()


@pytest.mark.parametrize('current_metadata', [False, True])
def test_compatible_downgrade_restores_old_shape_without_losing_data(tmp_path, monkeypatch, current_metadata):
    engine = create_engine(f'sqlite:///{tmp_path / "safe-down.sqlite"}')
    if current_metadata:
        Base.metadata.create_all(engine)
    else:
        load_old_sqlite(engine)
    with engine.begin() as connection:
        migration = ownership_migration(connection, monkeypatch)
        migration.upgrade()
        migration.downgrade()
        inspector = inspect(connection)
        assert 'owner_kind' not in {column['name'] for column in inspector.get_columns('import_previews')}
        assert 'import_owner_key' not in {column['name'] for column in inspector.get_columns('users')}
        assert any(key['column_names'] == ['created_by', 'outcome', 'name'] for key in inspector.get_unique_constraints('import_mapping_profiles'))
    engine.dispose()


def original_storage(connection):
    """Compare database text values too, including original JSON representation."""
    import sqlalchemy as sa
    result = {}
    for table in ['users', 'user_sessions', 'os_identities', 'import_jobs', 'import_previews', 'import_preview_rows', 'import_mapping_profiles', 'item_import_changes', 'inventory_items']:
        columns = [c['name'] for c in inspect(connection).get_columns(table) if c['name'] not in {'import_owner_key', 'owner_kind', 'owner_key', 'name_key'}]
        statement = sa.select(*(sa.cast(sa.column(name), sa.Text).label(name) for name in columns)).select_from(sa.table(table)).order_by(sa.column(columns[0]))
        result[table] = [tuple(row) for row in connection.execute(statement)]
    return result


# Compatibility rejection must precede SQLite recreation and PostgreSQL writes.
NEW_DEFAULT_COLUMNS = [('users', 'import_owner_key'), ('import_previews', 'owner_kind'), ('import_previews', 'owner_key'), ('import_mapping_profiles', 'owner_kind'), ('import_mapping_profiles', 'owner_key'), ('import_mapping_profiles', 'name_key')]
LITERAL_VARIANTS = ['USER', 'u ser', 'us(er)', 'u"ser', "us'er", 'user::text', 'user::character varying', 'user\t']


def database_definition_and_values(connection):
    import sqlalchemy as sa
    inspector = inspect(connection)
    quote = connection.dialect.identifier_preparer.quote_identifier
    tables = inspector.get_table_names()
    values = {}
    for table in tables:
        columns = [c['name'] for c in inspector.get_columns(table)]
        fields = ','.join(f'CAST({quote(name)} AS TEXT)' for name in columns)
        values[table] = (columns, [tuple(row) for row in connection.exec_driver_sql(f'SELECT {fields} FROM {quote(table)} ORDER BY 1')])
    if connection.dialect.name == 'sqlite':
        definition = connection.exec_driver_sql('SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name').all()
    else:
        definition = [tuple(row) for row in connection.execute(sa.text("SELECT c.relname,pg_get_constraintdef(k.oid),k.conname FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=current_schema() ORDER BY c.relname,k.conname"))]
        definition += [tuple(row) for row in connection.execute(sa.text('SELECT indexname,indexdef FROM pg_indexes WHERE schemaname=current_schema() ORDER BY indexname'))]
        definition += [tuple(row) for row in connection.execute(sa.text('SELECT table_name,column_name,data_type,character_maximum_length,is_nullable,column_default FROM information_schema.columns WHERE table_schema=current_schema() ORDER BY table_name,ordinal_position'))]
    return definition, values


def assert_rejected_without_writes(engine, monkeypatch, foreign_keys=False):
    import re
    from sqlalchemy import event
    statements = []
    def capture(_connection, _cursor, statement, _parameters, _context, _many):
        if re.match(r'\s*(ALTER|CREATE|DROP|UPDATE|INSERT|DELETE|REPLACE|TRUNCATE|PRAGMA\s+foreign_keys\s*=)', statement, re.I):
            statements.append(statement)
    with engine.connect() as connection:
        if connection.dialect.name == 'sqlite':
            connection.exec_driver_sql(f'PRAGMA foreign_keys={int(foreign_keys)}'); connection.commit()
        before = database_definition_and_values(connection)
        connection.commit()
        migration = ownership_migration(connection, monkeypatch)
        event.listen(engine, 'before_cursor_execute', capture)
        error = None
        try:
            with migration.op.get_context().begin_transaction(_per_migration=True):
                migration.upgrade()
        except RuntimeError as failure:
            error = failure
        finally:
            event.remove(engine, 'before_cursor_execute', capture)
        connection.rollback()
        after = database_definition_and_values(connection)
        assert not statements, f'Rejection must precede every mutation: {statements}'
        assert after == before
        assert error is not None, 'Incompatible definition was accepted.'
        if connection.dialect.name == 'sqlite':
            assert bool(connection.exec_driver_sql('PRAGMA foreign_keys').scalar()) == foreign_keys


def set_unexpected_default(engine, table, column, expression):
    import sqlalchemy as sa
    with engine.begin() as connection:
        info = next(c for c in inspect(connection).get_columns(table) if c['name'] == column)
        with Operations(MigrationContext.configure(connection)).batch_alter_table(table) as batch:
            batch.alter_column(column, existing_type=info['type'], existing_nullable=info['nullable'], server_default=sa.text(expression))


def change_namespace_definition(engine, target, literal):
    with engine.begin() as connection:
        quoted = "'" + literal.replace("'", "''") + "'"
        if target in {'user', 'optional'}:
            columns = 'owner_key,outcome,name_key' if target == 'user' else 'outcome,name_key'
            connection.exec_driver_sql(f'DROP INDEX uq_import_profiles_{target}_name')
            connection.exec_driver_sql(f'CREATE UNIQUE INDEX uq_import_profiles_{target}_name ON import_mapping_profiles ({columns}) WHERE owner_kind = {quoted}')
        else:
            table, name = {'preview_check': ('import_previews', 'ck_import_previews_owner'), 'profile_check': ('import_mapping_profiles', 'ck_import_profiles_owner'), 'name_check': ('import_mapping_profiles', 'ck_import_profiles_name_key')}[target]
            check = next(c['sqltext'] for c in inspect(connection).get_check_constraints(table) if c['name'] == name)
            original = "'legacy_unknown'" if target == 'name_check' else "'user'"
            changed = check.replace(original, quoted)
            assert check != changed
            with Operations(MigrationContext.configure(connection)).batch_alter_table(table) as batch:
                batch.drop_constraint(name, type_='check')
                batch.create_check_constraint(name, changed)


def add_unexpected_uniqueness(engine, table, kind):
    with engine.begin() as connection:
        column = {'users': 'display_name', 'import_previews': 'status', 'import_mapping_profiles': 'name'}[table]
        if kind == 'index':
            connection.exec_driver_sql(f'CREATE UNIQUE INDEX invented_extra_unique ON {table} ({column})')
        else:
            with Operations(MigrationContext.configure(connection)).batch_alter_table(table) as batch:
                batch.create_unique_constraint('invented_extra_unique', [column])


@pytest.mark.parametrize('table,column', NEW_DEFAULT_COLUMNS)
@pytest.mark.parametrize('expression', ["'99999999-9999-4999-8999-999999999999'", 'NULL'])
def test_sqlite_every_new_default_is_validated_before_writes(tmp_path, monkeypatch, table, column, expression):
    engine = create_engine(f'sqlite:///{tmp_path / "default.sqlite"}')
    Base.metadata.create_all(engine)
    set_unexpected_default(engine, table, column, expression)
    assert_rejected_without_writes(engine, monkeypatch)
    engine.dispose()


@pytest.mark.parametrize('literal', LITERAL_VARIANTS)
@pytest.mark.parametrize('target', ['user', 'preview_check', 'profile_check'])
def test_sqlite_sql_literal_bytes_are_never_normalized_away(tmp_path, monkeypatch, target, literal):
    engine = create_engine(f'sqlite:///{tmp_path / "literal.sqlite"}')
    Base.metadata.create_all(engine)
    change_namespace_definition(engine, target, literal)
    assert_rejected_without_writes(engine, monkeypatch)
    engine.dispose()


@pytest.mark.parametrize('target,literal', [('optional', 'OPTIONAL'), ('name_check', 'LEGACY_UNKNOWN')])
def test_sqlite_all_namespace_literal_positions_are_validated(tmp_path, monkeypatch, target, literal):
    engine = create_engine(f'sqlite:///{tmp_path / "namespace.sqlite"}')
    Base.metadata.create_all(engine)
    change_namespace_definition(engine, target, literal)
    assert_rejected_without_writes(engine, monkeypatch)
    engine.dispose()


@pytest.mark.parametrize('table', ['users', 'import_previews', 'import_mapping_profiles'])
@pytest.mark.parametrize('kind', ['index', 'constraint'])
@pytest.mark.parametrize('shape', ['old_fk_off', 'old_fk_on', 'current'])
def test_sqlite_all_old_and_new_uniqueness_is_preflighted(tmp_path, monkeypatch, table, kind, shape):
    engine = create_engine(f'sqlite:///{tmp_path / "uniqueness.sqlite"}')
    if shape == 'current':
        Base.metadata.create_all(engine)
    else:
        load_old_sqlite(engine)
        with engine.begin() as connection:
            seed_legacy(connection)
    add_unexpected_uniqueness(engine, table, kind)
    assert_rejected_without_writes(engine, monkeypatch, foreign_keys=shape == 'old_fk_on')
    engine.dispose()


@pytest.mark.parametrize('left,right', [
    ("'user::text'", "'user'"),
    ("'us''er'", "'user'"),
    ('"OWNER_KIND"', 'owner_kind'),
    ('owner_key IS NOT (NULL AND length(owner_key) = 36)', 'owner_key IS NOT NULL AND length(owner_key) = 36'),
])
def test_sql_comparison_preserves_literals_identifiers_and_grouping(monkeypatch, left, right):
    engine = create_engine('sqlite://')
    with engine.connect() as connection:
        migration = ownership_migration(connection, monkeypatch)
        assert migration.normalized(left) != migration.normalized(right)
    engine.dispose()


@pytest.mark.parametrize('left,right', [
    ('(("owner_kind")::text = \'user\'::text)', "owner_kind = 'user'"),
    ("(('legacy_unknown'::character varying))", "'legacy_unknown'"),
    ('length(("owner_key")::text) = (36)', 'length(owner_key) = 36'),
])
def test_sql_comparison_accepts_demonstrated_harmless_reflection(monkeypatch, left, right):
    engine = create_engine('sqlite://')
    with engine.connect() as connection:
        migration = ownership_migration(connection, monkeypatch)
        assert migration.normalized(left) == migration.normalized(right)
        assert migration.normalized(right) is not None
    engine.dispose()


OWNERSHIP_FOREIGN_KEYS = [
    ('import_previews', ['import_job_id'], 'import_jobs', ['id'], None),
    ('import_preview_rows', ['preview_id'], 'import_previews', ['id'], 'CASCADE'),
    ('item_import_changes', ['mapping_profile_id'], 'import_mapping_profiles', ['id'], None),
    ('user_sessions', ['user_id'], 'users', ['id'], 'CASCADE'),
    ('os_identities', ['user_id'], 'users', ['id'], 'CASCADE'),
]
OWNERSHIP_CHECKS = [('import_previews', 'ck_import_previews_owner'), ('import_mapping_profiles', 'ck_import_profiles_owner'), ('import_mapping_profiles', 'ck_import_profiles_name_key')]


def prepare_definition_fixture(engine, monkeypatch, old):
    if old and engine.dialect.name == 'sqlite':
        load_old_sqlite(engine)
    else:
        Base.metadata.create_all(engine)
        if old:
            with engine.begin() as connection:
                ownership_migration(connection, monkeypatch).downgrade()
    if old:
        with engine.begin() as connection:
            seed_legacy(connection)


def alter_ownership_fk(engine, index, option):
    table, columns, target, remote, ondelete = OWNERSHIP_FOREIGN_KEYS[index]
    naming = {'fk': 'fk_%(table_name)s_%(column_0_name)s_%(referred_table_name)s'}
    with engine.begin() as connection:
        current = next(k for k in inspect(connection).get_foreign_keys(table) if k['constrained_columns'] == columns)
        name = current['name'] or f'fk_{table}_{columns[0]}_{target}'
        options = {'ondelete': ondelete}
        if option == 'onupdate':
            options['onupdate'] = 'CASCADE'
        elif option == 'deferrable':
            options.update(deferrable=True, initially='DEFERRED')
        elif option == 'defaults':
            options.update(ondelete=ondelete or 'NO ACTION', onupdate='NO ACTION', deferrable=False, initially='IMMEDIATE')
        elif option == 'match':
            options['match'] = 'FULL'
        elif option == 'not_valid':
            options['postgresql_not_valid'] = True
        else:
            raise AssertionError(option)
        with Operations(MigrationContext.configure(connection)).batch_alter_table(table, naming_convention=naming) as batch:
            batch.drop_constraint(name, type_='foreignkey')
            batch.create_foreign_key(name, target, columns, remote, **options)


def observed_definition_upgrade(engine, monkeypatch, foreign_keys=False):
    import re
    from sqlalchemy import event
    writes = []
    def capture(_connection, _cursor, statement, _parameters, _context, _many):
        if re.match(r'\s*(ALTER|CREATE|DROP|UPDATE|INSERT|DELETE|REPLACE|TRUNCATE|PRAGMA\s+foreign_keys\s*=)', statement, re.I):
            writes.append(statement)
    with engine.connect() as connection:
        if connection.dialect.name == 'sqlite':
            connection.exec_driver_sql(f'PRAGMA foreign_keys={int(foreign_keys)}'); connection.commit()
        before = database_definition_and_values(connection)
        connection.commit()
        migration = ownership_migration(connection, monkeypatch)
        event.listen(engine, 'before_cursor_execute', capture)
        error = None
        try:
            with migration.op.get_context().begin_transaction(_per_migration=True):
                migration.upgrade()
        except RuntimeError as failure:
            error = failure
        finally:
            event.remove(engine, 'before_cursor_execute', capture)
        connection.rollback() if error else connection.commit()
        after = database_definition_and_values(connection)
        if connection.dialect.name == 'sqlite':
            assert bool(connection.exec_driver_sql('PRAGMA foreign_keys').scalar()) == foreign_keys
    return error, writes, before, after


def assert_definition_control_preserves_values(engine, monkeypatch, foreign_keys=False):
    error, _writes, before, after = observed_definition_upgrade(engine, monkeypatch, foreign_keys)
    assert error is None, str(error)
    for table, (columns, rows) in before[1].items():
        new_columns, new_rows = after[1][table]
        positions = [new_columns.index(column) for column in columns]
        assert [tuple(row[i] for i in positions) for row in new_rows] == rows


@pytest.mark.parametrize('table,name', OWNERSHIP_CHECKS)
def test_sqlite_duplicate_named_checks_are_rejected_with_multiplicity(tmp_path, monkeypatch, table, name):
    from sqlalchemy import event
    engine = create_engine(f'sqlite:///{tmp_path / "duplicate-check.sqlite"}')
    def duplicate(_connection, _cursor, sql, params, _context, _many):
        if sql.lstrip().startswith('CREATE TABLE ' + table + ' '):
            needle = f'CONSTRAINT {name} CHECK'
            assert needle in sql
            sql = sql.replace(needle, f"CONSTRAINT {name} CHECK (owner_kind <> 'optional'), {needle}")
        return sql, params
    event.listen(engine, 'before_cursor_execute', duplicate, retval=True)
    Base.metadata.create_all(engine)
    event.remove(engine, 'before_cursor_execute', duplicate)
    with engine.connect() as connection:
        assert len([c for c in inspect(connection).get_check_constraints(table) if c['name'] == name]) == 2
    assert_rejected_without_writes(engine, monkeypatch)
    engine.dispose()


@pytest.mark.parametrize('index', range(5))
@pytest.mark.parametrize('option', ['onupdate', 'deferrable'])
@pytest.mark.parametrize('shape', ['old_fk_off', 'old_fk_on', 'current'])
def test_sqlite_all_relevant_fk_enforcement_is_preflighted(tmp_path, monkeypatch, index, option, shape):
    engine = create_engine(f'sqlite:///{tmp_path / "fk-enforcement.sqlite"}')
    prepare_definition_fixture(engine, monkeypatch, old=shape != 'current')
    alter_ownership_fk(engine, index, option)
    assert_rejected_without_writes(engine, monkeypatch, foreign_keys=shape == 'old_fk_on')
    engine.dispose()


@pytest.mark.parametrize('old', [False, True])
def test_sqlite_explicit_default_fk_options_are_compatible(tmp_path, monkeypatch, old):
    engine = create_engine(f'sqlite:///{tmp_path / "default-fk.sqlite"}')
    prepare_definition_fixture(engine, monkeypatch, old)
    for index in range(5):
        alter_ownership_fk(engine, index, 'defaults')
    assert_definition_control_preserves_values(engine, monkeypatch, foreign_keys=old)
    engine.dispose()


@pytest.mark.parametrize('old', [False, True])
def test_sqlite_ignored_scalar_match_is_compatible_or_refuses_without_writes(tmp_path, monkeypatch, old):
    engine = create_engine(f'sqlite:///{tmp_path / "match-fk.sqlite"}')
    prepare_definition_fixture(engine, monkeypatch, old)
    for index in range(5):
        alter_ownership_fk(engine, index, 'match')
    error, writes, before, after = observed_definition_upgrade(engine, monkeypatch, foreign_keys=old)
    if error is not None:
        assert not writes and before == after
    else:
        for table, (columns, rows) in before[1].items():
            new_columns, new_rows = after[1][table]
            assert [tuple(row[new_columns.index(column)] for column in columns) for row in new_rows] == rows
    engine.dispose()


def sqlite_unique_policy_fixture(engine, shape, policy):
    import re
    from sqlalchemy import event
    if shape == 'old_profile':
        text = (BACKEND / 'tests/fixtures/import_ownership_0041.sql').read_text()
        needle = 'CONSTRAINT uq_import_mapping_profiles_actor_outcome_name UNIQUE (created_by, outcome, name)'
        assert needle in text
        if policy == 'decorated':
            replacement = 'CONSTRAINT "uq_import_mapping_profiles_actor_outcome_name" UNIQUE ("created_by", outcome, "name") /* ON CONFLICT REPLACE */ ON /* policy */ CONFLICT ABORT'
        else:
            replacement = needle + (f' ON CONFLICT {policy}' if policy else '')
        raw = engine.raw_connection(); raw.executescript(text.replace(needle, replacement)); raw.close()
        return
    def customize(_connection, _cursor, sql, params, _context, _many):
        if sql.lstrip().startswith('CREATE TABLE users '):
            needle = 'UNIQUE (import_owner_key)'
            assert needle in sql
            if policy == 'decorated':
                sql = sql.replace(needle, 'CONSTRAINT "ON CONFLICT REPLACE" UNIQUE ("import_owner_key") /* ON CONFLICT IGNORE */ ON /* policy */ CONFLICT ABORT')
                sql = sql.replace('display_name VARCHAR(160) NOT NULL', "display_name VARCHAR(160) DEFAULT 'UNIQUE (import_owner_key) ON CONFLICT FAIL' NOT NULL")
            elif policy == 'inline':
                sql = re.sub(r',\s*UNIQUE \(import_owner_key\)', '', sql)
                sql = sql.replace('import_owner_key VARCHAR(36) NOT NULL', 'import_owner_key VARCHAR(36) NOT NULL UNIQUE ON CONFLICT ABORT')
            elif policy:
                sql = sql.replace(needle, needle + f' ON CONFLICT {policy}')
        return sql, params
    event.listen(engine, 'before_cursor_execute', customize, retval=True)
    Base.metadata.create_all(engine)
    event.remove(engine, 'before_cursor_execute', customize)


@pytest.mark.parametrize('shape', ['old_profile', 'current_user'])
@pytest.mark.parametrize('policy', ['FAIL', 'IGNORE', 'REPLACE', 'ROLLBACK'])
def test_sqlite_expected_unique_conflict_enforcement_is_preflighted(tmp_path, monkeypatch, shape, policy):
    engine = create_engine(f'sqlite:///{tmp_path / "unique-policy.sqlite"}')
    sqlite_unique_policy_fixture(engine, shape, policy)
    if shape == 'old_profile':
        with engine.begin() as connection:
            seed_legacy(connection)
    assert_rejected_without_writes(engine, monkeypatch)
    engine.dispose()


@pytest.mark.parametrize('shape', ['old_profile', 'current_user'])
@pytest.mark.parametrize('policy', [None, 'ABORT', 'decorated'])
def test_sqlite_default_unique_policies_and_quoted_comment_controls(tmp_path, monkeypatch, shape, policy):
    engine = create_engine(f'sqlite:///{tmp_path / "unique-control.sqlite"}')
    sqlite_unique_policy_fixture(engine, shape, policy)
    if shape == 'old_profile':
        with engine.begin() as connection:
            seed_legacy(connection)
    assert_definition_control_preserves_values(engine, monkeypatch)
    engine.dispose()


def test_sqlite_inline_unique_default_control(tmp_path, monkeypatch):
    engine = create_engine(f'sqlite:///{tmp_path / "inline-control.sqlite"}')
    sqlite_unique_policy_fixture(engine, 'current_user', 'inline')
    with engine.connect() as connection:
        reflected = inspect(connection).get_unique_constraints('users')
    if reflected:
        assert_definition_control_preserves_values(engine, monkeypatch)
    else:
        # This reflector omits the inline UNIQUE, so batch reconstruction is unsupported.
        assert_rejected_without_writes(engine, monkeypatch)
    engine.dispose()
