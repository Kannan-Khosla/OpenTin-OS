"""Additive static schema migration against owned SQLite and marked PG schemas."""
import importlib.util
from pathlib import Path

from alembic import command
from alembic.config import Config
from alembic.migration import MigrationContext
from alembic.operations import Operations
import pytest
from sqlalchemy import inspect, text
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.models import Base, InventoryItem
from app.models.checkout_commerce import ExternalSaleAttachment, ExternalSaleCommerceLine
from tests.test_external_checkout_concurrency import owned_database

PATH = Path(__file__).resolve().parents[1] / 'alembic/versions/20261130_0045_checkout_commerce.py'
TABLES = [ExternalSaleCommerceLine.__table__, ExternalSaleAttachment.__table__]


def migration():
    assert PATH.is_file(), 'Feature absence: adjunct commerce migration.'
    spec = importlib.util.spec_from_file_location('b2b1_migration', PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def run(connection, operation):
    with Operations.context(MigrationContext.configure(connection)):
        getattr(migration(), operation)()


def test_missing_tables_upgrade_and_roundtrip_preserve_existing_data(owned_database):
    engine, _, _ = owned_database
    with engine.begin() as connection:
        for table in TABLES: table.drop(connection)
        run(connection, 'upgrade')
        assert set(table.name for table in TABLES) <= set(inspect(connection).get_table_names())
        assert connection.scalar(text('SELECT count(*) FROM external_stock_authority')) == 1
        assert connection.scalar(text('SELECT count(*) FROM inventory_items')) == 1
        run(connection, 'upgrade')
        run(connection, 'downgrade')
        assert not set(table.name for table in TABLES) & set(inspect(connection).get_table_names())
        run(connection, 'upgrade')
    with Session(engine) as db:
        assert db.get(InventoryItem, 1).in_stock == 1


@pytest.mark.parametrize('present', ['attachment', 'both'])
def test_canonical_bootstrap_and_partial_presence_are_accepted(owned_database, present):
    engine, _, _ = owned_database
    with engine.begin() as connection:
        if present == 'attachment': TABLES[0].drop(connection)
        run(connection, 'upgrade')
        assert all(inspect(connection).has_table(table.name) for table in TABLES)


def test_incompatible_precreated_table_refuses_before_missing_table_ddl(owned_database):
    engine, _, _ = owned_database
    with engine.begin() as connection:
        for table in TABLES: table.drop(connection)
        connection.exec_driver_sql('CREATE TABLE external_sale_commerce_lines (local_order_item_id INTEGER PRIMARY KEY)')
        with pytest.raises(RuntimeError, match='Incompatible'):
            run(connection, 'upgrade')
        assert not inspect(connection).has_table('external_sale_attachments')
        connection.exec_driver_sql('DROP TABLE external_sale_commerce_lines')


def test_fresh_actual_alembic_head_accepts_current_base_bootstrap(owned_database, monkeypatch):
    engine, url, schema = owned_database
    get_settings.cache_clear()
    monkeypatch.setenv('DATABASE_URL', url)
    monkeypatch.setenv('OPENTIN_INVENTORY_SCHEMA', schema or '')
    config = Config(str(PATH.parents[2] / 'alembic.ini'))
    config.set_main_option('path_separator', 'os')
    config.set_main_option('script_location', str(PATH.parents[1]))
    try:
        settings = get_settings()
        assert settings.database_url == url and settings.opentin_inventory_schema == (schema or '')
        if schema:
            from sqlalchemy import create_engine
            from app.db.session import postgres_connect_args
            args = postgres_connect_args(settings)
            assert args['options'] == '-csearch_path=' + schema
            preflight = create_engine(url, connect_args=args)
            try:
                with preflight.connect() as connection:
                    from sqlalchemy.engine import make_url
                    assert connection.scalar(text('SELECT current_database()')) == make_url(url).database
                    assert connection.scalar(text('SELECT current_schema()')) == schema
                    assert connection.scalar(text('SELECT marker FROM l213b1_owner'))
            finally:
                preflight.dispose()
        Base.metadata.drop_all(engine)
        command.upgrade(config, 'head')
        with engine.connect() as connection:
            assert connection.scalar(text('SELECT version_num FROM alembic_version')) == '20261130_0045'
            assert all(inspect(connection).has_table(table.name) for table in TABLES)
            assert connection.scalar(text('SELECT count(*) FROM external_stock_authority')) == 0
    finally:
        get_settings.cache_clear()
