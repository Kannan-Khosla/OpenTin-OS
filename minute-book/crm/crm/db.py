"""SQLite storage. One database file per client install."""
import sqlite3
import os

SCHEMA = """
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS contacts (
  id                 INTEGER PRIMARY KEY,
  email              TEXT NOT NULL UNIQUE,
  first_name         TEXT,
  last_name          TEXT,
  phone              TEXT,
  fields             TEXT NOT NULL DEFAULT '{}',
  consent            TEXT NOT NULL DEFAULT 'none' CHECK (consent IN ('none', 'implied', 'express')),
  consent_source     TEXT,
  consent_at         INTEGER,
  implied_expires_at INTEGER,
  unsubscribed_at    INTEGER,
  suppressed_at      INTEGER,
  suppressed_reason  TEXT,
  sms_unsubscribed_at INTEGER,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tags (
  contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  tag        TEXT NOT NULL,
  added_at   INTEGER NOT NULL,
  PRIMARY KEY (contact_id, tag)
);

CREATE TABLE IF NOT EXISTS events (
  id          INTEGER PRIMARY KEY,
  contact_id  INTEGER REFERENCES contacts(id) ON DELETE CASCADE,
  type        TEXT NOT NULL,
  data        TEXT NOT NULL DEFAULT '{}',
  source      TEXT NOT NULL,
  external_id TEXT UNIQUE,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS events_contact ON events(contact_id, id);

CREATE TABLE IF NOT EXISTS templates (
  key     TEXT PRIMARY KEY,
  kind    TEXT NOT NULL CHECK (kind IN ('marketing', 'transactional', 'internal')),
  subject TEXT NOT NULL,
  html    TEXT NOT NULL,
  text    TEXT
);

CREATE TABLE IF NOT EXISTS segments (
  key   TEXT PRIMARY KEY,
  name  TEXT NOT NULL,
  rules TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS automations (
  key     TEXT PRIMARY KEY,
  name    TEXT NOT NULL,
  trigger TEXT NOT NULL,
  steps   TEXT NOT NULL,
  reentry TEXT NOT NULL DEFAULT '"never"',
  active  INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS enrollments (
  id             INTEGER PRIMARY KEY,
  automation_key TEXT NOT NULL,
  contact_id     INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  step           INTEGER NOT NULL DEFAULT 0,
  status         TEXT NOT NULL,
  next_run_at    INTEGER,
  context        TEXT NOT NULL DEFAULT '{}',
  error          TEXT,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS enrollments_due ON enrollments(status, next_run_at);
CREATE INDEX IF NOT EXISTS enrollments_contact ON enrollments(automation_key, contact_id, id);

CREATE TABLE IF NOT EXISTS emails (
  id              INTEGER PRIMARY KEY,
  contact_id      INTEGER REFERENCES contacts(id) ON DELETE SET NULL,
  template_key    TEXT,
  automation_key  TEXT,
  broadcast_id    TEXT,
  to_email        TEXT NOT NULL,
  subject         TEXT,
  status          TEXT NOT NULL,
  provider_id     TEXT,
  error           TEXT,
  idempotency_key TEXT UNIQUE,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS emails_provider ON emails(provider_id);

CREATE TABLE IF NOT EXISTS sms_templates (
  key  TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('marketing', 'transactional', 'internal')),
  body TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sms (
  id              INTEGER PRIMARY KEY,
  contact_id      INTEGER REFERENCES contacts(id) ON DELETE SET NULL,
  template_key    TEXT,
  automation_key  TEXT,
  to_phone        TEXT,
  body            TEXT,
  status          TEXT NOT NULL,
  provider_id     TEXT,
  error           TEXT,
  idempotency_key TEXT UNIQUE,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sms_provider ON sms(provider_id);

CREATE TABLE IF NOT EXISTS deals (
  id          INTEGER PRIMARY KEY,
  contact_id  INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  pipeline    TEXT NOT NULL,
  stage       TEXT NOT NULL,
  title       TEXT,
  value_cents INTEGER,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
"""


# Columns added after the first release. CREATE TABLE IF NOT EXISTS skips tables that already exist,
# so older databases (e.g. out/demo-*.db) get these added on open instead.
ADDED_COLUMNS = (("contacts", "sms_unsubscribed_at", "INTEGER"),)


def migrate(conn):
    """Add any missing ADDED_COLUMNS. Safe to run on every open."""
    for table, column, decl in ADDED_COLUMNS:
        have = {row["name"] for row in conn.execute(f"PRAGMA table_info({table})")}
        if column not in have:
            conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {decl}")


def connect(path,initialize=True):
    """Open (and create if needed) a CRM database. Autocommit mode: every statement is saved at once."""
    path=str(path)
    if path.startswith(('postgres://','postgresql://','postgresql+psycopg://')):
        from .postgres import Connection
        conn=Connection(path,initialize=initialize)
        if initialize:
            conn.executescript(SCHEMA)
            conn.execute('ALTER TABLE contacts ADD COLUMN IF NOT EXISTS sms_unsubscribed_at BIGINT')
        return conn
    if os.environ.get('DYNO'):raise ValueError('Hosted CRM requires PostgreSQL.')
    if path.startswith('sqlite:///'):path=path[len('sqlite:///'):]
    conn = sqlite3.connect(path, isolation_level=None, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    if path != ":memory:":
        conn.execute("PRAGMA journal_mode = WAL")
    if initialize:
        conn.executescript(SCHEMA)
        migrate(conn)
    return conn
