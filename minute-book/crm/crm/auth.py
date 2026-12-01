"""Staff logins: users with roles, scrypt password hashes, cookie sessions, CSRF tokens and a login throttle.

Roles:  owner  everything, including users and business settings
        staff  contacts, pipeline, templates, segments, automations
        viewer read-only
The first owner is created on /setup with a one-time token the server prints when it starts with no users.
Only hashes are stored: of passwords (scrypt) and of session tokens (sha256), never the values themselves.
"""
import hashlib
import hmac
import re
import secrets
import time

ROLES = ("owner", "staff", "viewer")
SESSION_DAYS = 7
MIN_PASSWORD = 10
MAX_FAILURES, LOCKOUT_SECONDS = 5, 15 * 60
COOKIE = "crm_session"
SCRYPT_N, SCRYPT_R, SCRYPT_P = 2 ** 14, 8, 1

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  name          TEXT,
  role          TEXT NOT NULL CHECK (role IN ('owner', 'staff', 'viewer')),
  password_hash TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  last_login_at INTEGER,
  disabled_at   INTEGER
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS audit (
  id         INTEGER PRIMARY KEY,
  user_id    INTEGER,
  action     TEXT NOT NULL,
  detail     TEXT,
  created_at INTEGER NOT NULL
);
"""


class AuthError(Exception):
    pass


def ensure_schema(db):
    db.executescript(SCHEMA)


# ------------------------------------------------------------------ passwords
def hash_password(password):
    salt = secrets.token_bytes(16)
    digest = hashlib.scrypt(password.encode(), salt=salt, n=SCRYPT_N, r=SCRYPT_R, p=SCRYPT_P, dklen=32)
    return f"scrypt${SCRYPT_N}${SCRYPT_R}${SCRYPT_P}${salt.hex()}${digest.hex()}"


def check_password(password, stored):
    try:
        _, n, r, p, salt, digest = stored.split("$")
        got = hashlib.scrypt(password.encode(), salt=bytes.fromhex(salt), n=int(n), r=int(r), p=int(p),
                             dklen=len(digest) // 2)
    except (ValueError, TypeError):
        return False
    return hmac.compare_digest(got.hex(), digest)


def password_problem(password):
    if len(password or "") < MIN_PASSWORD:
        return f"use at least {MIN_PASSWORD} characters"
    if len(set(password)) < 4:
        return "use more than a few different characters"
    return None


# ------------------------------------------------------------------ users
def _email(email):
    email = (email or "").strip().lower()
    if not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", email):
        raise AuthError("enter a valid email address")
    return email


def user_count(db):
    return db.execute("SELECT COUNT(*) FROM users").fetchone()[0]


def create_user(db, email, password, role, name=None, now=None):
    email = _email(email)
    if role not in ROLES:
        raise AuthError(f"role must be one of {', '.join(ROLES)}")
    problem = password_problem(password)
    if problem:
        raise AuthError(f"password too weak: {problem}")
    if db.execute("SELECT 1 FROM users WHERE email = ?", (email,)).fetchone():
        raise AuthError("a user with that email already exists")
    cur = db.execute("INSERT INTO users(email, name, role, password_hash, created_at) VALUES (?, ?, ?, ?, ?)",
                     (email, (name or "").strip() or None, role, hash_password(password), now or int(time.time())))
    return cur.lastrowid


def list_users(db):
    return [dict(r) for r in db.execute("SELECT id, email, name, role, created_at, last_login_at, disabled_at "
                                        "FROM users ORDER BY id")]


def get_user(db, uid):
    row = db.execute("SELECT id, email, name, role, created_at, last_login_at, disabled_at FROM users WHERE id = ?",
                     (uid,)).fetchone()
    return dict(row) if row else None


def _active_owners(db, excluding=None):
    return db.execute("SELECT COUNT(*) FROM users WHERE role = 'owner' AND disabled_at IS NULL AND id != ?",
                      (excluding or 0,)).fetchone()[0]


def update_user(db, uid, role=None, disabled=None, now=None):
    """Change a role or (dis)able a user. The last active owner can never be demoted or disabled."""
    user = get_user(db, uid)
    if user is None:
        raise AuthError("no such user")
    losing_owner = user["role"] == "owner" and ((role and role != "owner") or disabled)
    if losing_owner and _active_owners(db, excluding=uid) == 0:
        raise AuthError("keep at least one active owner")
    if role is not None:
        if role not in ROLES:
            raise AuthError(f"role must be one of {', '.join(ROLES)}")
        db.execute("UPDATE users SET role = ? WHERE id = ?", (role, uid))
    if disabled is not None:
        db.execute("UPDATE users SET disabled_at = ? WHERE id = ?", ((now or int(time.time())) if disabled else None, uid))
        if disabled:
            db.execute("DELETE FROM sessions WHERE user_id = ?", (uid,))


def set_password(db, uid, password):
    problem = password_problem(password)
    if problem:
        raise AuthError(f"password too weak: {problem}")
    db.execute("UPDATE users SET password_hash = ? WHERE id = ?", (hash_password(password), uid))
    db.execute("DELETE FROM sessions WHERE user_id = ?", (uid,))  # sign out everywhere


def audit(db, user_id, action, detail=None, now=None):
    db.execute("INSERT INTO audit(user_id, action, detail, created_at) VALUES (?, ?, ?, ?)",
               (user_id, action, detail, now or int(time.time())))


# ------------------------------------------------------------------ login throttle (in memory, per process)
class Throttle:
    def __init__(self, clock=time.time):
        self.clock = clock
        self.failures = {}

    def locked(self, key):
        count, since = self.failures.get(key, (0, 0))
        if count >= MAX_FAILURES and self.clock() - since < LOCKOUT_SECONDS:
            return True
        if count >= MAX_FAILURES:
            self.failures.pop(key, None)  # lockout over
        return False

    def fail(self, key):
        count, since = self.failures.get(key, (0, self.clock()))
        self.failures[key] = (count + 1, self.clock() if count + 1 >= MAX_FAILURES else since)

    def clear(self, key):
        self.failures.pop(key, None)


# ------------------------------------------------------------------ sessions
def _token_hash(token):
    return hashlib.sha256(token.encode()).hexdigest()


def login(db, email, password, now=None):
    """(user, session token). Same error for a wrong email and a wrong password."""
    now = now or int(time.time())
    try:
        email = _email(email)
    except AuthError:
        raise AuthError("wrong email or password") from None
    row = db.execute("SELECT * FROM users WHERE email = ?", (email,)).fetchone()
    if row is None:
        hash_password("timing-equaliser")  # don't reveal which emails exist through response time
        raise AuthError("wrong email or password")
    if not check_password(password or "", row["password_hash"]):
        raise AuthError("wrong email or password")
    if row["disabled_at"]:
        raise AuthError("this account is disabled")
    token = secrets.token_urlsafe(32)
    db.execute("INSERT INTO sessions(token_hash, user_id, csrf, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
               (_token_hash(token), row["id"], secrets.token_urlsafe(24), now, now + SESSION_DAYS * 86400))
    db.execute("UPDATE users SET last_login_at = ? WHERE id = ?", (now, row["id"]))
    db.execute("DELETE FROM sessions WHERE expires_at < ?", (now,))
    return get_user(db, row["id"]), token


def session_user(db, token, now=None):
    """(user, csrf token) for a valid session cookie, else (None, None)."""
    if not token:
        return None, None
    now = now or int(time.time())
    row = db.execute("SELECT s.csrf, s.expires_at, u.id FROM sessions s JOIN users u ON u.id = s.user_id "
                     "WHERE s.token_hash = ? AND u.disabled_at IS NULL", (_token_hash(token),)).fetchone()
    if row is None or row["expires_at"] < now:
        return None, None
    return get_user(db, row["id"]), row["csrf"]


def logout(db, token):
    if token:
        db.execute("DELETE FROM sessions WHERE token_hash = ?", (_token_hash(token),))


def parse_cookies(header):
    cookies = {}
    for part in (header or "").split(";"):
        name, sep, value = part.strip().partition("=")
        if sep:
            cookies[name] = value
    return cookies


def session_cookie(token, secure, max_age=SESSION_DAYS * 86400):
    flags = "; Secure" if secure else ""
    return f"{COOKIE}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={max_age}{flags}"


def can(user, permission):
    """read: everyone signed in. write: owner + staff. admin (users, settings): owner."""
    if user is None:
        return False
    return {"read": True, "write": user["role"] in ("owner", "staff"), "admin": user["role"] == "owner"}[permission]
