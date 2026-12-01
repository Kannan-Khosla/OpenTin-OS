import os
import importlib.util
from pathlib import Path
import subprocess
import sys

import pytest
from pydantic import ValidationError
from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy import create_engine, inspect, text

from app.core.config import Settings
from app.db.session import make_engine, postgres_connect_args
from app.models import Base


@pytest.mark.parametrize("schema", ["public", "information_schema", "pg_catalog", "minute_book", "minute_book_auth", "other; DROP SCHEMA public", "a,b", 'evil"schema', "A", "a" * 64])
def test_inventory_schema_rejects_shared_or_unsafe_names(schema):
    with pytest.raises(ValidationError):
        Settings(_env_file=None, opentin_inventory_schema=schema)


def test_shared_postgres_engine_requires_isolated_schema_and_bounded_pool():
    settings = Settings(_env_file=None, opentin_os_mode=True, opentin_inventory_schema="opentin_inventory")
    assert postgres_connect_args(settings) == {"options": "-csearch_path=opentin_inventory"}
    engine = make_engine("postgres://test:test@localhost/test", settings)
    assert engine.pool.size() == 4
    assert engine.pool._max_overflow == 0
    with pytest.raises(RuntimeError, match="dedicated OPENTIN_INVENTORY_SCHEMA"):
        make_engine("postgres://test:test@localhost/test", Settings(_env_file=None, opentin_os_mode=True))


def test_hosted_shared_postgres_requires_ca_and_hostname_validation(monkeypatch):
    settings = Settings(_env_file=None, app_env="production", opentin_os_mode=True, opentin_inventory_schema="opentin_inventory", opentin_inventory_database_ca_file="/trusted/postgres-ca.pem")
    captured = {}

    def engine_options(url, **kwargs):
        captured.update(kwargs)
        return url

    monkeypatch.setattr("app.db.session.create_engine", engine_options)
    make_engine("postgresql://test:test@db.example/test?sslmode=require", settings)
    assert captured["connect_args"] == {"options": "-csearch_path=opentin_inventory", "sslmode": "verify-full", "sslrootcert": "/trusted/postgres-ca.pem"}


def test_identity_migration_sql_keeps_version_and_ddl_in_inventory_schema():
    root = Path(__file__).resolve().parents[1]
    env = {**os.environ, "DATABASE_URL": "postgresql://test:test@localhost/test", "APP_ENV": "test", "OPENTIN_OS_MODE": "true", "OPENTIN_OS_INTERNAL_SECRET": "test-internal-secret-with-at-least-32-bytes", "OPENTIN_INVENTORY_SCHEMA": "opentin_inventory"}
    result = subprocess.run([sys.executable, "-m", "alembic", "upgrade", "20260913_0040:20261023_0041", "--sql"], cwd=root, env=env, capture_output=True, text=True, check=True)
    sql = result.stdout
    assert 'CREATE SCHEMA IF NOT EXISTS "opentin_inventory"' in sql
    assert 'SET search_path TO "opentin_inventory"' in sql
    assert "CREATE TABLE os_identities" in sql
    assert "UPDATE opentin_inventory.alembic_version" in sql
    assert "FOREIGN KEY(user_id) REFERENCES users (id)" in sql
    assert "public." not in sql
    assert "minute_book" not in sql
    assert "DROP " not in sql


def identity_migration(connection, monkeypatch):
    path = Path(__file__).resolve().parents[1] / "alembic/versions/20261023_0041_os_identities.py"
    spec = importlib.util.spec_from_file_location("os_identity_migration", path)
    migration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(migration)
    monkeypatch.setattr(migration.context, "is_offline_mode", lambda: False)
    migration.op = Operations(MigrationContext.configure(connection))
    return migration


def test_identity_migration_accepts_current_metadata_on_fresh_database(monkeypatch):
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    with engine.begin() as connection:
        identity_migration(connection, monkeypatch).upgrade()
        assert "os_identities" in inspect(connection).get_table_names()


def test_identity_migration_rejects_an_unexpected_existing_table(monkeypatch):
    engine = create_engine("sqlite://")
    with engine.begin() as connection:
        connection.execute(text("CREATE TABLE os_identities (subject TEXT PRIMARY KEY, user_id INTEGER)"))
        with pytest.raises(RuntimeError, match="unexpected shape"):
            identity_migration(connection, monkeypatch).upgrade()


def test_identity_migration_adds_mapping_without_changing_existing_users(monkeypatch):
    engine = create_engine("sqlite://")
    with engine.begin() as connection:
        connection.execute(text("CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT)"))
        connection.execute(text("INSERT INTO users (id, email) VALUES (1, 'existing@opentin.ca')"))
        identity_migration(connection, monkeypatch).upgrade()
        assert connection.scalar(text("SELECT email FROM users WHERE id=1")) == "existing@opentin.ca"
        assert inspect(connection).get_foreign_keys("os_identities")[0]["referred_table"] == "users"
