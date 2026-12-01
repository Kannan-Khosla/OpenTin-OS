"""Admin web UI for staff: overview, contacts, pipeline board, automations (drag-and-drop builder),
email + SMS templates, segments, message log, settings, users and the signed-in user's account.

Server-rendered HTML plus two static scripts (crm/static); no framework, no CDN, nothing fetched from
outside. Every page needs a signed-in user (crm/auth.py); every POST needs the session's CSRF token.
"""
import csv
import io
import json
import re
import secrets
import sqlite3
import urllib.parse
from datetime import datetime, timezone
from html import escape as esc
from pathlib import Path

from . import auth, automations, conditions, ingest, rendering, snapshot
from .errors import ConfigError

STATIC_DIR = Path(__file__).resolve().parent / "static"
STATIC_TYPES = {".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8",
                ".svg": "image/svg+xml"}
CSP = ("default-src 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline'; script-src 'self'; "
       "frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
PAGE_SIZE = 50
MAX_FORM = 2_000_000
KEY_RE = re.compile(r"^[a-z0-9][a-z0-9_]{0,63}$")
KNOWN_EVENTS = ["order.paid", "order.completed", "order.refunded", "form.submitted", "cart.updated",
                "tag.added", "deal.stage_changed", "contact.unsubscribed", "booking.created", "booking.cancelled",
                "email.clicked", "email.bounced"]
SETTING_FIELDS = [  # key, label, help
    ("business_name", "Business name", "Shown in every email footer."),
    ("mailing_address", "Mailing address", "Required in commercial email (CASL)."),
    ("contact_email", "Contact email", "One way to reach you is required in every message."),
    ("phone", "Phone", ""),
    ("website", "Website", ""),
    ("from_email", "From address", 'e.g. Shop Name <hello@updates.example.com>; the domain must be verified in Resend.'),
    ("reply_to", "Reply-to address", ""),
    ("base_url", "This CRM's public URL", "Used to build unsubscribe links, e.g. https://crm.example.com"),
    ("team_email", "Team alert email", "Where notify-team emails go."),
    ("team_phone", "Team alert phone", "Where internal SMS alerts go."),
    ("timezone", "Time zone", "e.g. America/Edmonton (for showing times)."),
]
NAV = [("/", "Overview", "read"), ("/contacts", "Contacts", "read"), ("/pipeline", "Pipeline", "read"),
       ("/automations", "Automations", "read"), ("/templates", "Templates", "read"),
       ("/segments", "Segments", "read"), ("/messages", "Messages", "read"),
       ("/settings", "Settings", "admin"), ("/users", "Users", "admin")]


class Redirect(Exception):
    def __init__(self, location):
        super().__init__(location)
        self.location = location


class Forbidden(Exception):
    pass


class NotFound(Exception):
    pass


# ------------------------------------------------------------------ request context
class Ctx:
    def __init__(self, crm, secrets, environ, state):
        self.crm, self.secrets, self.environ, self.state = crm, secrets, environ, state
        self.method = environ["REQUEST_METHOD"]
        self.path = environ.get("PATH_INFO") or "/"
        self.query = {k: v[0] for k, v in urllib.parse.parse_qs(environ.get("QUERY_STRING", "")).items()}
        self.cookies = auth.parse_cookies(environ.get("HTTP_COOKIE"))
        self.token = self.cookies.get(auth.COOKIE)
        if environ.get('opentin.os_user'):
            self.user,self.csrf=environ['opentin.os_user'],environ['opentin.os_claims']['csrf']
        else:
            self.user, self.csrf = auth.session_user(crm.db, self.token, now=crm.now())
        self._body = None

    @property
    def secure(self):
        return (self.environ.get("wsgi.url_scheme") == "https"
                or self.environ.get("HTTP_X_FORWARDED_PROTO", "").split(",")[0].strip() == "https"
                or bool(self.secrets.get("cookie_secure")))

    @property
    def ip(self):
        return self.environ.get("REMOTE_ADDR", "")

    def body(self):
        if self._body is None:
            try:
                length = int(self.environ.get("CONTENT_LENGTH") or 0)
            except ValueError:
                length = 0
            if length > MAX_FORM:
                raise ValueError("request too large")
            self._body = self.environ["wsgi.input"].read(length) if length else b""
        return self._body

    def form(self):
        pairs = urllib.parse.parse_qsl(self.body().decode("utf-8", "replace"), keep_blank_values=True)
        out = {}
        for k, v in pairs:
            out.setdefault(k, v)
        return out

    def json(self):
        try:
            data = json.loads(self.body().decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            raise ValueError("body is not valid JSON") from None
        if not isinstance(data, dict):
            raise ValueError("JSON body must be an object")
        return data

    def need(self, permission):
        if not auth.can(self.user, permission):
            raise Forbidden()

    def check_csrf(self, supplied):
        origin = self.environ.get("HTTP_ORIGIN")
        if origin:
            host = self.environ.get("HTTP_HOST") or ""
            if urllib.parse.urlsplit(origin).netloc != host:
                raise Forbidden()
        if not self.csrf or not supplied or not _eq(supplied, self.csrf):
            raise Forbidden()

    def post_form(self, permission="write"):
        """A form POST from a signed-in user with the right role and a valid CSRF token."""
        self.need(permission)
        form = self.form()
        self.check_csrf(form.get("csrf"))
        return form

    def post_json(self, permission="write"):
        self.need(permission)
        self.check_csrf(self.environ.get("HTTP_X_CSRF_TOKEN"))
        return self.json()

    def audit(self, action, detail=None):
        auth.audit(self.crm.db, self.user["id"] if self.user else None, action, detail, now=self.crm.now())


def _eq(a, b):
    import hmac
    return hmac.compare_digest(str(a).encode(), str(b).encode())


def _back(path, ok=None, err=None):
    params = {k: v for k, v in (("ok", ok), ("err", err)) if v}
    return Redirect(path + ("?" + urllib.parse.urlencode(params) if params else ""))


# ------------------------------------------------------------------ entry point
def handle(crm, secrets, environ, state):
    """(status, content type, body, extra headers) for an admin path."""
    ctx = Ctx(crm, secrets, environ, state)
    try:
        return _dispatch(ctx)
    except Redirect as r:
        return "303 See Other", "text/plain", "", [("Location", r.location)]
    except Forbidden:
        if environ.get('opentin.os_user'):
            return '403 Forbidden','text/html; charset=utf-8',_page(ctx,'Not allowed',"<h1>Not allowed</h1><p>Your account cannot perform this action, or the form has expired. Reload and try again.</p>"),[]
        return "403 Forbidden", "text/html; charset=utf-8", _bare("Not allowed", "<h1>Not allowed</h1><p>Your "
               "role can't do that, or the form expired. Go back, reload the page and try again.</p>"), []
    except NotFound:
        if environ.get('opentin.os_user'):
            return '404 Not Found','text/html; charset=utf-8',_page(ctx,'Not found',"<h1>Not found</h1><p><a href='/'>Return to CRM</a></p>"),[]
        return "404 Not Found", "text/html; charset=utf-8", _bare("Not found", "<h1>Not found</h1>"
               "<p><a href='/'>Back to the overview</a></p>"), []


ROUTES = []


def route(method, pattern):
    def wrap(fn):
        ROUTES.append((method, re.compile("^" + pattern + "$"), fn))
        return fn
    return wrap


def _dispatch(ctx):
    path = ctx.path
    if path.startswith("/static/") and ctx.method == "GET":
        return _static(path[len("/static/"):])
    if ctx.environ.get('opentin.os_user'):
        if path in ('/login','/setup','/logout','/account','/users') or path.startswith('/users/'):
            raise NotFound()
    elif path in ("/login", "/setup", "/logout"):
        pass
    elif auth.user_count(ctx.crm.db) == 0:
        raise Redirect("/setup")
    elif ctx.user is None:
        raise Redirect("/login?next=" + urllib.parse.quote(path))
    for method, pattern, fn in ROUTES:
        m = pattern.match(path)
        if m and method == ctx.method:
            result = fn(ctx, *m.groups())
            if isinstance(result, tuple):
                return result
            return "200 OK", "text/html; charset=utf-8", result, []
    raise NotFound()


def _static(name):
    target = (STATIC_DIR / name).resolve()
    if STATIC_DIR not in target.parents or not target.is_file() or target.suffix not in STATIC_TYPES:
        raise NotFound()
    return "200 OK", STATIC_TYPES[target.suffix], target.read_bytes(), [("Cache-Control", "no-cache")]


def _json_out(data, status="200 OK"):
    return status, "application/json", json.dumps(data), []


# ------------------------------------------------------------------ html helpers
def _when(crm, ts, short=False):
    if not ts:
        return ""
    moment = datetime.fromtimestamp(ts, timezone.utc)
    zone = crm.settings.get("timezone")
    label = "UTC"
    if zone:
        try:
            from zoneinfo import ZoneInfo
            moment, label = moment.astimezone(ZoneInfo(zone)), ""
        except Exception:  # no tz database on this machine: stay in UTC and say so
            pass
    text = moment.strftime("%b %d" if short else "%b %d, %H:%M")
    return f"{text} {label}".strip()


def _bare(title, inner):
    return (f"<!doctype html><html lang='en'><head><meta charset='utf-8'><meta name='viewport' "
            f"content='width=device-width,initial-scale=1'><title>{esc(title)}</title>"
            f"<link rel='stylesheet' href='/static/admin.css'></head><body class='bare'><main class='bare-card'>"
            f"{inner}</main></body></html>")


def _page(ctx, title, body, active="/", scripts=(), wide=False):
    if ctx.environ.get('opentin.os_user'):
        from .os_shell import page
        return page(ctx,title,body,active,scripts)
    crm = ctx.crm
    business = crm.settings.get("business_name") or "CRM"
    nav = "".join(f"<a href='{href}' class='{'on' if href == active else ''}'>{esc(label)}</a>"
                  for href, label, perm in NAV if auth.can(ctx.user, perm))
    flash = ""
    if ctx.query.get("ok"):
        flash += f"<div class='flash ok' role='status'>{esc(ctx.query['ok'])}</div>"
    if ctx.query.get("err"):
        flash += f"<div class='flash err' role='alert'>{esc(ctx.query['err'])}</div>"
    who = esc(ctx.user["name"] or ctx.user["email"])
    mode = "LIVE email" if crm.provider.live else "Dry run: nothing is sent"
    tags = "".join(f"<script src='/static/{s}' defer></script>" for s in ("admin.js", *scripts))
    return (f"<!doctype html><html lang='en'><head><meta charset='utf-8'><meta name='viewport' "
            f"content='width=device-width,initial-scale=1'><meta name='csrf' content='{esc(ctx.csrf or '')}'>"
            f"<title>{esc(title)} · {esc(business)}</title><link rel='stylesheet' href='/static/admin.css'>{tags}"
            f"</head><body><div class='shell'><nav class='rail' aria-label='Main'><div class='brand'>"
            f"<span class='logo' aria-hidden='true'>C</span><span>{esc(business)}</span></div>{nav}"
            f"<div class='rail-foot'><span class='mode {'live' if crm.provider.live else ''}'>{mode}</span>"
            f"<a href='/account'>{who} · {esc(ctx.user['role'])}</a>"
            f"<form method='post' action='/logout'>{_csrf(ctx)}<button class='link'>Sign out</button></form>"
            f"</div></nav><main class='content{' wide' if wide else ''}'>{flash}{body}</main></div></body></html>")


def _csrf(ctx):
    return f"<input type='hidden' name='csrf' value='{esc(ctx.csrf or '')}'>"


def _table(headers, rows, empty="Nothing here yet."):
    head = "".join(f"<th scope='col'>{esc(h)}</th>" for h in headers)
    if not rows:
        return f"<p class='empty'>{esc(empty)}</p>"
    body = "".join("<tr>" + "".join(f"<td>{c}</td>" for c in row) + "</tr>" for row in rows)
    return f"<div class='table-wrap'><table><thead><tr>{head}</tr></thead><tbody>{body}</tbody></table></div>"


def _head(title, sub="", actions=""):
    return (f"<header class='page-head'><div><h1>{esc(title)}</h1>{f'<p class=sub>{sub}</p>' if sub else ''}</div>"
            f"<div class='actions'>{actions}</div></header>")


def _pill(text, tone=""):
    return f"<span class='pill {tone}'>{esc(text)}</span>"


def _embed(data):
    """JSON for a <script type=application/json> block (can't close the tag early)."""
    return json.dumps(data).replace("<", "\\u003c").replace(">", "\\u003e").replace("&", "\\u0026")


def _options(values, selected=None):
    out = []
    for v in values:
        value, label = v if isinstance(v, tuple) else (v, v)
        out.append(f"<option value='{esc(str(value))}'{' selected' if str(value) == str(selected) else ''}>"
                   f"{esc(str(label))}</option>")
    return "".join(out)


def _status_pill(contact):
    if contact["suppressed_at"]:
        return _pill("suppressed", "bad")
    if contact["unsubscribed_at"]:
        return _pill("unsubscribed", "warn")
    return _pill(contact["consent"], "good" if contact["consent"] != "none" else "")


def _has_table(crm, name):
    return crm.db.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", (name,)).fetchone()


def _scalar(crm, sql, *args):
    try:
        return crm.db.execute(sql, args).fetchone()[0]
    except sqlite3.OperationalError:
        return 0


# ------------------------------------------------------------------ setup, login, logout, account
@route("GET", "/setup")
def setup_page(ctx, error=None):
    if auth.user_count(ctx.crm.db):
        raise Redirect("/login")
    token = esc(ctx.query.get("token", ""))
    return _bare("First-time setup", f"<h1>Create the owner account</h1><p class='sub'>Use the setup token the "
                 f"server printed when it started.</p>{f'<p class=error>{esc(error)}</p>' if error else ''}"
                 f"<form method='post' action='/setup' class='stack'>"
                 f"<label>Setup token<input name='token' value='{token}' required autocomplete='off'></label>"
                 f"<label>Your name<input name='name' autocomplete='name'></label>"
                 f"<label>Email<input name='email' type='email' required autocomplete='username'></label>"
                 f"<label>Password (10+ characters)<input name='password' type='password' required minlength='10' "
                 f"autocomplete='new-password'></label><button class='primary'>Create owner</button></form>")


@route("POST", "/setup")
def setup_post(ctx):
    if auth.user_count(ctx.crm.db):
        raise Redirect("/login")
    form = ctx.form()
    expected = ctx.state.get("setup_token")
    if not expected or not _eq(form.get("token", ""), expected):
        return "403 Forbidden", "text/html; charset=utf-8", setup_page(ctx, "That setup token is wrong."), []
    try:
        auth.create_user(ctx.crm.db, form.get("email"), form.get("password"), "owner", form.get("name"),
                         now=ctx.crm.now())
    except auth.AuthError as exc:
        return "400 Bad Request", "text/html; charset=utf-8", setup_page(ctx, str(exc)), []
    ctx.state["setup_token"] = None  # one-time
    raise Redirect("/login?ok=" + urllib.parse.quote("Owner created. Sign in."))


@route("GET", "/login")
def login_page(ctx, error=None, status=None):
    if auth.user_count(ctx.crm.db) == 0:
        raise Redirect("/setup")
    if ctx.user:
        raise Redirect("/")
    nxt = esc(ctx.query.get("next", "/"))
    note = f"<p class='flash ok'>{esc(ctx.query['ok'])}</p>" if ctx.query.get("ok") else ""
    business = esc(ctx.crm.settings.get("business_name") or "CRM")
    return _bare("Sign in", f"<h1>Sign in</h1><p class='sub'>{business}</p>{note}"
                 f"{f'<p class=error role=alert>{esc(error)}</p>' if error else ''}"
                 f"<form method='post' action='/login' class='stack'><input type='hidden' name='next' value='{nxt}'>"
                 f"<label>Email<input name='email' type='email' required autocomplete='username' autofocus></label>"
                 f"<label>Password<input name='password' type='password' required autocomplete='current-password'>"
                 f"</label><button class='primary'>Sign in</button></form>")


@route("POST", "/login")
def login_post(ctx):
    form = ctx.form()
    throttle = ctx.state["throttle"]
    key = f"{(form.get('email') or '').strip().lower()}|{ctx.ip}"
    if throttle.locked(key):
        return "429 Too Many Requests", "text/html; charset=utf-8", login_page(
            ctx, "Too many tries. Wait 15 minutes and try again."), []
    try:
        user, token = auth.login(ctx.crm.db, form.get("email"), form.get("password"), now=ctx.crm.now())
    except auth.AuthError as exc:
        throttle.fail(key)
        return "401 Unauthorized", "text/html; charset=utf-8", login_page(ctx, str(exc)), []
    throttle.clear(key)
    auth.audit(ctx.crm.db, user["id"], "login", None, now=ctx.crm.now())
    nxt = form.get("next") or "/"
    if not nxt.startswith("/") or nxt.startswith("//"):
        nxt = "/"  # never redirect off-site
    return "303 See Other", "text/plain", "", [("Location", nxt),
                                               ("Set-Cookie", auth.session_cookie(token, ctx.secure))]


@route("POST", "/logout")
def logout_post(ctx):
    if ctx.user:
        ctx.check_csrf(ctx.form().get("csrf"))
        auth.logout(ctx.crm.db, ctx.token)
    return "303 See Other", "text/plain", "", [("Location", "/login"),
                                               ("Set-Cookie", auth.session_cookie("", ctx.secure, max_age=0))]


@route("GET", "/account")
def account_page(ctx):
    u = ctx.user
    body = (_head("Your account", f"{esc(u['email'])} · {esc(u['role'])}") +
            f"<section class='card narrow'><h2>Change password</h2><form method='post' action='/account' class='stack'>"
            f"{_csrf(ctx)}<label>Current password<input type='password' name='current' required "
            f"autocomplete='current-password'></label><label>New password (10+ characters)<input type='password' "
            f"name='new' required minlength='10' autocomplete='new-password'></label><button class='primary'>"
            f"Change password</button></form><p class='hint'>Changing it signs you out everywhere.</p></section>")
    return _page(ctx, "Account", body, active="")


@route("POST", "/account")
def account_post(ctx):
    form = ctx.post_form("read")
    row = ctx.crm.db.execute("SELECT password_hash FROM users WHERE id = ?", (ctx.user["id"],)).fetchone()
    if not auth.check_password(form.get("current", ""), row["password_hash"]):
        raise _back("/account", err="Current password is wrong.")
    try:
        auth.set_password(ctx.crm.db, ctx.user["id"], form.get("new", ""))
    except auth.AuthError as exc:
        raise _back("/account", err=str(exc))
    ctx.audit("password.changed")
    raise Redirect("/login?ok=" + urllib.parse.quote("Password changed. Sign in again."))


# ------------------------------------------------------------------ overview
@route("GET", "/")
def overview(ctx):
    crm = ctx.crm
    stats = crm.stats()
    now = crm.now()
    month_ago = now - 30 * 86400
    sent_30 = _scalar(crm, "SELECT COUNT(*) FROM emails WHERE status NOT IN ('skipped','failed','queued') "
                           "AND created_at >= ?", month_ago)
    sms_30 = _scalar(crm, "SELECT COUNT(*) FROM sms WHERE status = 'sent' AND created_at >= ?", month_ago)
    active = stats["enrollments"].get("active", 0)
    errors = crm.db.execute("SELECT e.*, c.email FROM enrollments e JOIN contacts c ON c.id = e.contact_id "
                            "WHERE e.status = 'error' ORDER BY e.updated_at DESC LIMIT 5").fetchall()
    new_7 = _scalar(crm, "SELECT COUNT(*) FROM contacts WHERE created_at >= ?", now - 7 * 86400)
    tiles = [("Contacts", stats["contacts"], f"{new_7} new this week"),
             ("Can get marketing", stats["marketable"], "express or unexpired implied consent"),
             ("In automations now", active, "contacts mid-way through a flow"),
             ("Emails sent, 30 days", sent_30, f"{sms_30} SMS" if _has_table(crm, "sms") else "")]
    tile_html = "".join(f"<div class='tile'><span class='label'>{esc(label)}</span><span class='value'>{value:,}"
                        f"</span><span class='note'>{esc(note)}</span></div>" for label, value, note in tiles)
    recent = crm.db.execute("SELECT e.*, c.email FROM events e LEFT JOIN contacts c ON c.id = e.contact_id "
                            "WHERE e.type NOT LIKE 'automation.%' ORDER BY e.id DESC LIMIT 12").fetchall()
    activity = [[esc(_when(crm, r["created_at"])), f"<a href='/contacts/{r['contact_id']}'>{esc(r['email'] or '')}</a>"
                 if r["contact_id"] else "", esc(_event_label(r["type"])), esc(r["source"])] for r in recent]
    per_auto = {}
    for row in crm.db.execute("SELECT automation_key, status, COUNT(*) n FROM enrollments GROUP BY 1, 2"):
        per_auto.setdefault(row["automation_key"], {})[row["status"]] = row["n"]
    autos = [[f"<a href='/automations/{esc(a['key'])}'>{esc(a['name'])}</a>",
              _pill("on", "good") if a["active"] else _pill("off"),
              esc(str(per_auto.get(a["key"], {}).get("active", 0))),
              esc(str(per_auto.get(a["key"], {}).get("completed", 0)))]
             for a in automations.load(crm, active_only=False)]
    error_html = ""
    if errors:
        rows = [[f"<a href='/contacts/{r['contact_id']}'>{esc(r['email'])}</a>", esc(r["automation_key"]),
                 esc(r["error"] or "")] for r in errors]
        error_html = f"<section class='card alert'><h2>Automation errors</h2>{_table(['Contact', 'Automation', 'Error'], rows)}</section>"
    body = (_head("Overview", esc(crm.settings.get("business_name") or "")) +
            f"<div class='tiles'>{tile_html}</div>{error_html}<div class='grid2'>"
            f"<section class='card'><h2>Recent activity</h2>{_table(['When', 'Contact', 'What', 'Source'], activity)}</section>"
            f"<section class='card'><h2>Automations</h2>{_table(['Name', 'Status', 'In now', 'Finished'], autos)}"
            f"<p><a href='/automations'>All automations &rarr;</a></p></section></div>")
    return _page(ctx, "Overview", body, active="/")


def _event_label(etype):
    labels = {"contact.created": "Contact created", "form.submitted": "Form submitted", "order.paid": "Order paid",
              "order.created": "Order placed", "order.updated": "Order updated", "customer.created": "Store account created",
              "customer.updated": "Store account updated", "sms.received": "Text received", "cart.emptied": "Cart emptied",
              "order.completed": "Order completed", "order.refunded": "Order refunded", "tag.added": "Tag added",
              "email.sent": "Email sent", "email.skipped": "Email skipped", "email.team_alert": "Team alert",
              "consent.granted": "Consent recorded", "contact.unsubscribed": "Unsubscribed",
              "deal.stage_changed": "Deal moved", "note.added": "Note", "cart.updated": "Cart updated",
              "sms.sent": "SMS sent", "sms.skipped": "SMS skipped", "automation.enrolled": "Started an automation",
              "automation.completed": "Finished an automation", "automation.exited": "Left an automation (goal met)",
              "automation.error": "Automation error", "email.failed": "Email failed", "contact.suppressed": "Email stopped",
              "tag.removed": "Tag removed", "sms.unsubscribed": "Texts stopped (STOP)", "sms.resubscribed": "Texts restarted"}
    return labels.get(etype, etype)


# ------------------------------------------------------------------ contacts
@route("GET", "/contacts")
def contacts_page(ctx):
    crm = ctx.crm
    q = (ctx.query.get("q") or "").strip()
    tag = (ctx.query.get("tag") or "").strip()
    status = ctx.query.get("status") or ""
    try:
        offset = max(0, int(ctx.query.get("offset", 0)))
    except ValueError:
        offset = 0
    where, args = [], []
    if q:
        where.append("(c.email LIKE ? OR c.first_name LIKE ? OR c.last_name LIKE ? OR c.phone LIKE ?)")
        args += [f"%{q}%"] * 4
    if tag:
        where.append("EXISTS (SELECT 1 FROM tags t WHERE t.contact_id = c.id AND t.tag = ?)")
        args.append(tag)
    if status == "unsubscribed":
        where.append("c.unsubscribed_at IS NOT NULL")
    elif status == "suppressed":
        where.append("c.suppressed_at IS NOT NULL")
    elif status in ("express", "implied", "none"):
        where.append("c.consent = ? AND c.unsubscribed_at IS NULL AND c.suppressed_at IS NULL")
        args.append(status)
    sql_where = (" WHERE " + " AND ".join(where)) if where else ""
    total = crm.db.execute(f"SELECT COUNT(*) FROM contacts c{sql_where}", args).fetchone()[0]
    rows = crm.db.execute(f"SELECT c.* FROM contacts c{sql_where} ORDER BY c.id DESC LIMIT ? OFFSET ?",
                          args + [PAGE_SIZE, offset]).fetchall()
    tag_map = {}
    if rows:
        ids = [r["id"] for r in rows]
        for t in crm.db.execute(f"SELECT contact_id, tag FROM tags WHERE contact_id IN ({','.join('?' * len(ids))})", ids):
            tag_map.setdefault(t["contact_id"], []).append(t["tag"])
    table_rows = [[f"<a href='/contacts/{r['id']}'>{esc(r['email'])}</a>",
                   esc(" ".join(filter(None, [r["first_name"], r["last_name"]]))), _status_pill(r),
                   " ".join(_pill(t) for t in sorted(tag_map.get(r["id"], []))), esc(_when(crm, r["created_at"], True))]
                  for r in rows]
    all_tags = [r[0] for r in crm.db.execute("SELECT DISTINCT tag FROM tags ORDER BY tag")]
    filters = (f"<form method='get' class='filters' role='search'><input name='q' value='{esc(q)}' "
               f"placeholder='Search email, name or phone' aria-label='Search contacts'>"
               f"<select name='tag' aria-label='Tag'><option value=''>Any tag</option>{_options(all_tags, tag)}</select>"
               f"<select name='status' aria-label='Consent'>{_options([('', 'Any status'), ('express', 'Express consent'), ('implied', 'Implied consent'), ('none', 'No consent'), ('unsubscribed', 'Unsubscribed'), ('suppressed', 'Suppressed')], status)}</select>"
               f"<button>Filter</button></form>")
    pager = ""
    if total > PAGE_SIZE:
        base = {k: v for k, v in (("q", q), ("tag", tag), ("status", status)) if v}
        prev = f"<a href='/contacts?{urllib.parse.urlencode({**base, 'offset': max(0, offset - PAGE_SIZE)})}'>&larr; Newer</a>" if offset else ""
        nxt = f"<a href='/contacts?{urllib.parse.urlencode({**base, 'offset': offset + PAGE_SIZE})}'>Older &rarr;</a>" \
            if offset + PAGE_SIZE < total else ""
        pager = f"<nav class='pager'>{prev}<span>{offset + 1}-{min(total, offset + PAGE_SIZE)} of {total}</span>{nxt}</nav>"
    actions = ""
    if auth.can(ctx.user, "write"):
        actions = "<a class='button' href='/contacts/import'>Import CSV</a><a class='button primary' href='/contacts/new'>Add contact</a>"
    body = (_head("Contacts", f"{total:,} contact{'s' if total != 1 else ''}", actions) + filters +
            f"<section class='card flush'>{_table(['Email', 'Name', 'Status', 'Tags', 'Added'], table_rows, 'No contacts match.')}</section>{pager}")
    return _page(ctx, "Contacts", body, active="/contacts")


@route("GET", "/contacts/new")
def contact_new_page(ctx):
    ctx.need("write")
    body = (_head("Add contact") +
            f"<section class='card narrow'><form method='post' action='/contacts/new' class='stack'>{_csrf(ctx)}"
            f"<label>Email<input name='email' type='email' required></label>"
            f"<div class='row'><label>First name<input name='first_name'></label><label>Last name<input name='last_name'></label></div>"
            f"<label>Phone<input name='phone' type='tel'></label>"
            f"<label>Tags <span class='hint'>comma separated</span><input name='tags'></label>"
            f"<fieldset><legend>Marketing consent</legend><label class='check'><input type='checkbox' name='express' value='1'> "
            f"This person explicitly agreed to get marketing messages</label>"
            f"<label>How and when they agreed <span class='hint'>required with the box ticked (CASL proof)</span>"
            f"<input name='consent_source' placeholder='e.g. signed the sign-up sheet at the Oct 20 event'></label></fieldset>"
            f"<button class='primary'>Add contact</button></form></section>")
    return _page(ctx, "Add contact", body, active="/contacts")


@route("POST", "/contacts/new")
def contact_new_post(ctx):
    form = ctx.post_form()
    crm = ctx.crm
    try:
        if crm.find_contact(form.get("email")):
            raise _back("/contacts/new", err="A contact with that email already exists.")
        cid = crm.upsert_contact(form.get("email"), first_name=form.get("first_name"),
                                 last_name=form.get("last_name"), phone=form.get("phone"))
    except ValueError as exc:
        raise _back("/contacts/new", err=str(exc))
    for tag in _split_tags(form.get("tags")):
        crm.add_tag(cid, tag)
    if form.get("express"):
        source = (form.get("consent_source") or "").strip()
        if not source:
            raise _back(f"/contacts/{cid}", err="Contact added, but consent was NOT recorded: say how they agreed.")
        crm.grant_consent(cid, "express", source=f"manual ({ctx.user['email']}): {source}")
    ctx.audit("contact.created", str(cid))
    crm.run_due()
    raise _back(f"/contacts/{cid}", ok="Contact added.")


def _split_tags(text):
    return [t for t in dict.fromkeys(t.strip().lower() for t in (text or "").split(",")) if t]


@route("GET", r"/contacts/(\d+)")
def contact_page(ctx, cid):
    crm, cid = ctx.crm, int(cid)
    try:
        c = crm.get_contact(cid)
    except KeyError:
        raise NotFound()
    can_write = auth.can(ctx.user, "write")
    allowed, reason = crm.can_email(c, "marketing")
    facts = [("Email", esc(c["email"])), ("Phone", esc(c["phone"] or "")),
             ("Consent", f"{_status_pill(c)} <span class='hint'>{esc(c['consent_source'] or '')}</span>"),
             ("Marketing email", ("yes" if allowed else "no") + f" <span class='hint'>({esc(reason)})</span>"),
             ("Implied consent until", esc(_when(crm, c["implied_expires_at"]))),
             ("Added", esc(_when(crm, c["created_at"])))]
    fact_html = "".join(f"<dt>{k}</dt><dd>{v}</dd>" for k, v in facts if v)
    def show(k, v):
        if k.endswith("_at") and conditions.to_timestamp(v):  # dates stored as Unix time or ISO text
            return _when(crm, conditions.to_timestamp(v))
        return json.dumps(v) if isinstance(v, (dict, list)) else str(v)
    fields = "".join(f"<dt>{esc(k)}</dt><dd>{esc(show(k, v))}</dd>"
                     for k, v in sorted(c["fields"].items()) if v is not None) or "<dd class='hint'>No custom fields.</dd>"
    tags = " ".join(_pill(t) for t in c["tags"]) or "<span class='hint'>No tags.</span>"
    deals = crm.db.execute("SELECT * FROM deals WHERE contact_id = ? ORDER BY updated_at DESC", (cid,)).fetchall()
    deal_rows = [[esc(d["pipeline"]), _pill(d["stage"]), esc(_when(crm, d["updated_at"], True))] for d in deals]
    enrollments = crm.db.execute("SELECT * FROM enrollments WHERE contact_id = ? ORDER BY id DESC LIMIT 20", (cid,)).fetchall()
    enr_rows = [[f"<a href='/automations/{esc(e['automation_key'])}'>{esc(e['automation_key'])}</a>",
                 _pill(e["status"], {"active": "good", "error": "bad"}.get(e["status"], "")),
                 esc(_when(crm, e["next_run_at"]) if e["status"] == "active" else ""), esc(e["error"] or "")]
                for e in enrollments]
    timeline = "".join(_timeline_item(crm, e) for e in crm.timeline(cid, limit=100)) or "<li class='hint'>Nothing yet.</li>"
    side = ""
    if can_write:
        autos = automations.load(crm, active_only=True)
        templates = crm.db.execute("SELECT key, kind, subject FROM templates WHERE kind != 'internal' ORDER BY key").fetchall()
        pipelines = crm.settings.get("pipelines") or {}
        stage_opts = "".join(f"<optgroup label='{esc(p)}'>" + "".join(
            f"<option value='{esc(p)}|{esc(s)}'>{esc(s)}</option>" for s in stages) + "</optgroup>"
            for p, stages in pipelines.items())
        unsub = "" if c["unsubscribed_at"] else (
            f"<form method='post' action='/contacts/{cid}/unsubscribe' class='inline' data-confirm='Stop all "
            f"marketing to this contact?'>{_csrf(ctx)}<button class='danger'>Unsubscribe</button></form>")
        side = (
            f"<section class='card'><h2>Edit</h2><form method='post' action='/contacts/{cid}/edit' class='stack'>{_csrf(ctx)}"
            f"<div class='row'><label>First name<input name='first_name' value='{esc(c['first_name'] or '')}'></label>"
            f"<label>Last name<input name='last_name' value='{esc(c['last_name'] or '')}'></label></div>"
            f"<label>Phone<input name='phone' type='tel' value='{esc(c['phone'] or '')}'></label>"
            f"<label>Tags <span class='hint'>comma separated</span><input name='tags' value='{esc(', '.join(c['tags']))}'></label>"
            f"<button class='primary'>Save</button></form></section>"
            f"<section class='card'><h2>Add a note</h2><form method='post' action='/contacts/{cid}/note' class='stack'>{_csrf(ctx)}"
            f"<textarea name='note' rows='3' required maxlength='2000' aria-label='Note'></textarea><button>Add note</button></form></section>"
            f"<section class='card'><h2>Set a field</h2><form method='post' action='/contacts/{cid}/field' class='row'>{_csrf(ctx)}"
            f"<input name='key' placeholder='field name' required pattern='[A-Za-z0-9_]+' aria-label='Field name'>"
            f"<input name='value' placeholder='value (empty clears it)' aria-label='Value'><button>Set</button></form></section>"
            + (f"<section class='card'><h2>Deal stage</h2><form method='post' action='/contacts/{cid}/stage' class='row'>{_csrf(ctx)}"
               f"<select name='stage' aria-label='Pipeline stage'>{stage_opts}</select><button>Move</button></form></section>"
               if pipelines else "") +
            f"<section class='card'><h2>Start an automation</h2><form method='post' action='/contacts/{cid}/enroll' class='row'>{_csrf(ctx)}"
            f"<select name='automation' aria-label='Automation'>{_options([(a['key'], a['name']) for a in autos])}</select>"
            f"<button>Start</button></form><p class='hint'>Re-entry rules still apply.</p></section>"
            f"<section class='card'><h2>Send an email now</h2><form method='post' action='/contacts/{cid}/send' class='row'>{_csrf(ctx)}"
            f"<input type='hidden' name='nonce' value='{secrets.token_urlsafe(9)}'>"
            f"<select name='template' aria-label='Template'>{_options([(t['key'], f'{t[2]} ({t[1]})') for t in templates])}</select>"
            f"<button>Send</button></form><p class='hint'>Consent is checked first. "
            f"{'Sending is disabled in OpenTin OS.' if not crm.execution_enabled else 'Real email.' if crm.provider.live else 'Dry run: nothing leaves this computer.'}</p></section>"
            f"<section class='card'><h2>Consent</h2><form method='post' action='/contacts/{cid}/consent' class='stack'>{_csrf(ctx)}"
            f"<label>How and when they explicitly agreed<input name='source' required placeholder='e.g. replied YES to our email on Oct 20'></label>"
            f"<button>Record express consent</button></form>{unsub}</section>")
    name = " ".join(filter(None, [c["first_name"], c["last_name"]]))
    body = (f"<p class='crumb'><a href='/contacts'>&larr; Contacts</a></p>" + _head(name or c["email"], esc(c["email"]) if name else "") +
            f"<div class='split'><div class='main-col'><section class='card'><dl class='facts'>{fact_html}</dl>"
            f"<h3>Tags</h3><p>{tags}</p><h3>Fields</h3><dl class='facts'>{fields}</dl></section>"
            f"<section class='card'><h2>Deals</h2>{_table(['Pipeline', 'Stage', 'Updated'], deal_rows, 'No deals.')}</section>"
            f"<section class='card'><h2>Automations</h2>{_table(['Automation', 'Status', 'Next step', 'Error'], enr_rows, 'Not in any automation.')}</section>"
            f"<section class='card'><h2>Timeline</h2><ol class='timeline'>{timeline}</ol></section></div>"
            f"<aside class='side-col'>{side}</aside></div>")
    return _page(ctx, c["email"], body, active="/contacts")


def _timeline_item(crm, e):
    data = e["data"] or {}
    detail = ""
    if e["type"] == "note.added":
        detail = esc(data.get("note", ""))
    elif e["type"] == "contact.created":
        detail = ""
    elif e["type"] == "cart.updated":
        detail = esc(f"{data.get('items_summary') or 'empty cart'} · {data.get('total') or ''} {data.get('currency') or ''}")
    elif e["type"] == "consent.granted":
        detail = esc(f"{data.get('kind')}: {data.get('source')}")
    elif e["type"] in ("order.paid", "order.completed", "order.created", "order.refunded"):
        detail = esc(f"order {data.get('order_id') or data.get('number') or ''} · {data.get('total') or ''}".strip(" ·"))
    elif data.get("template"):
        detail = esc(f"{data.get('template')} {('· ' + data['reason']) if data.get('reason') else ''}")
    elif data.get("tag"):
        detail = esc(data["tag"])
    elif e["type"] == "deal.stage_changed":
        detail = esc(f"{data.get('pipeline')}: {data.get('from') or 'new'} → {data.get('to')}")
    elif data.get("automation"):
        detail = esc(data["automation"])
    elif data:
        detail = f"<code>{esc(json.dumps(data)[:240])}</code>"
    return (f"<li><span class='when'>{esc(_when(crm, e['created_at']))}</span><strong>{esc(_event_label(e['type']))}</strong>"
            f"<span class='src'>{esc(e['source'])}</span><div>{detail}</div></li>")


def _contact_or_404(crm, cid):
    try:
        return crm.get_contact(int(cid))
    except KeyError:
        raise NotFound()


@route("POST", r"/contacts/(\d+)/edit")
def contact_edit(ctx, cid):
    form = ctx.post_form()
    crm = ctx.crm
    c = _contact_or_404(crm, cid)
    cid = c["id"]
    crm.db.execute("UPDATE contacts SET first_name = ?, last_name = ?, updated_at = ? WHERE id = ?",
                   ((form.get("first_name") or "").strip() or None, (form.get("last_name") or "").strip() or None,
                    crm.now(), cid))
    from .core import normalize_phone
    crm.db.execute("UPDATE contacts SET phone = ? WHERE id = ?", (normalize_phone(form.get("phone")), cid))
    wanted = set(_split_tags(form.get("tags")))
    for tag in set(c["tags"]) - wanted:
        crm.remove_tag(cid, tag)
    for tag in sorted(wanted - set(c["tags"])):
        crm.add_tag(cid, tag)
    ctx.audit("contact.edited", str(cid))
    crm.run_due()
    raise _back(f"/contacts/{cid}", ok="Saved.")


@route("POST", r"/contacts/(\d+)/note")
def contact_note(ctx, cid):
    form = ctx.post_form()
    c = _contact_or_404(ctx.crm, cid)
    note = (form.get("note") or "").strip()[:2000]
    if note:
        ctx.crm._log(c["id"], "note.added", {"note": note, "by": ctx.user["email"]})
    raise _back(f"/contacts/{c['id']}", ok="Note added.")


@route("POST", r"/contacts/(\d+)/field")
def contact_field(ctx, cid):
    form = ctx.post_form()
    c = _contact_or_404(ctx.crm, cid)
    key = (form.get("key") or "").strip()
    if not re.fullmatch(r"[A-Za-z0-9_]{1,64}", key):
        raise _back(f"/contacts/{c['id']}", err="Field names use letters, numbers and _ only.")
    raw = form.get("value", "")
    value = None if raw == "" else _typed(raw)
    ctx.crm.set_fields(c["id"], {key: value})
    ctx.audit("contact.field", f"{c['id']}:{key}")
    raise _back(f"/contacts/{c['id']}", ok=f"Field {key} {'cleared' if value is None else 'set'}.")


def _typed(raw):
    """Numbers become numbers, true/false become booleans, everything else stays text."""
    text = raw.strip()
    if re.fullmatch(r"-?\d+", text):
        return int(text)
    if re.fullmatch(r"-?\d+\.\d+", text):
        return float(text)
    if text in ("true", "false"):
        return text == "true"
    return raw


@route("POST", r"/contacts/(\d+)/stage")
def contact_stage(ctx, cid):
    form = ctx.post_form()
    c = _contact_or_404(ctx.crm, cid)
    pipeline, _, stage = (form.get("stage") or "").partition("|")
    try:
        ctx.crm.set_stage(c["id"], pipeline, stage)
    except ConfigError as exc:
        raise _back(f"/contacts/{c['id']}", err=str(exc))
    ctx.crm.run_due()
    raise _back(f"/contacts/{c['id']}", ok=f"Moved to {stage}.")


@route("POST", r"/contacts/(\d+)/enroll")
def contact_enroll(ctx, cid):
    form = ctx.post_form()
    c = _contact_or_404(ctx.crm, cid)
    auto = automations.get(ctx.crm, form.get("automation", ""))
    if auto is None or not auto["active"]:
        raise _back(f"/contacts/{c['id']}", err="Pick an automation that is switched on.")
    enrollment = automations.enroll(ctx.crm, auto, c["id"], {"manual": ctx.user["email"]})
    if enrollment is None:
        raise _back(f"/contacts/{c['id']}", err="Not started: the automation's re-entry rule blocks it right now.")
    ctx.audit("contact.enrolled", f"{c['id']}:{auto['key']}")
    ctx.crm.run_due()
    raise _back(f"/contacts/{c['id']}", ok=f"Started {auto['name']}.")


@route("POST", r"/contacts/(\d+)/send")
def contact_send(ctx, cid):
    form = ctx.post_form()
    c = _contact_or_404(ctx.crm, cid)
    key = form.get("template", "")
    nonce = re.sub(r"[^A-Za-z0-9_-]", "", form.get("nonce") or "")[:32]
    if not nonce:
        raise _back(f"/contacts/{c['id']}", err="Reload the page and try again.")
    try:  # the form's one-time nonce makes a double click a duplicate, never a second email
        _, status = ctx.crm.send_template(c["id"], key, f"manual:{c['id']}:{key}:{nonce}")
    except ConfigError as exc:
        raise _back(f"/contacts/{c['id']}", err=str(exc))
    ctx.audit("email.manual", f"{c['id']}:{key}:{status}")
    if status == "duplicate":
        raise _back(f"/contacts/{c['id']}", err="Already sent from this form (double click?). Reload to send again.")
    if status == "skipped":
        reason = ctx.crm.can_email(ctx.crm.get_contact(c["id"]), "marketing")[1]
        raise _back(f"/contacts/{c['id']}", err=f"Email skipped: {reason}.")
    raise _back(f"/contacts/{c['id']}", **{"ok" if status == "sent" else "err": f"Email {status}."})


@route("POST", r"/contacts/(\d+)/consent")
def contact_consent(ctx, cid):
    form = ctx.post_form()
    c = _contact_or_404(ctx.crm, cid)
    source = (form.get("source") or "").strip()
    if not source:
        raise _back(f"/contacts/{c['id']}", err="Say how and when they agreed.")
    ctx.crm.grant_consent(c["id"], "express", source=f"manual ({ctx.user['email']}): {source}"[:500])
    ctx.audit("consent.recorded", str(c["id"]))
    raise _back(f"/contacts/{c['id']}", ok="Express consent recorded.")


@route("POST", r"/contacts/(\d+)/unsubscribe")
def contact_unsubscribe(ctx, cid):
    ctx.post_form()
    c = _contact_or_404(ctx.crm, cid)
    ctx.crm.unsubscribe(c["id"], source=f"staff ({ctx.user['email']})")
    ctx.audit("contact.unsubscribed", str(c["id"]))
    ctx.crm.run_due()
    raise _back(f"/contacts/{c['id']}", ok="Unsubscribed from marketing.")


@route("GET", "/contacts/import")
def import_page(ctx, result=None):
    ctx.need("write")
    res = ""
    if result:
        res = (f"<div class='flash ok'>Imported: {result['created']} new, {result['updated']} updated, "
               f"{result['invalid']} invalid rows, {result['with_consent']} with recorded express consent.</div>")
    body = (_head("Import contacts", "From a CSV export of another tool") + res +
            f"<section class='card narrow'><form method='post' action='/contacts/import' class='stack' id='import-form'>"
            f"{_csrf(ctx)}<label>List name <span class='hint'>kept with any consent, as proof</span>"
            f"<input name='list_name' required placeholder='e.g. mailchimp-export-2026-10'></label>"
            f"<label>CSV file<input type='file' accept='.csv,text/csv' data-fills='csv'></label>"
            f"<label>or paste CSV<textarea name='csv' id='csv' rows='8' required></textarea></label>"
            f"<button class='primary'>Import</button></form>"
            f"<p class='hint'>Columns: email (required), first_name, last_name, phone, tags (separated by ;), "
            f"consent, consent_date, consent_source. Express consent is kept ONLY when a row has consent=express "
            f"plus a date and a source; everyone else comes in with no consent.</p></section>")
    return _page(ctx, "Import", body, active="/contacts")


@route("POST", "/contacts/import")
def import_post(ctx):
    form = ctx.post_form()
    text = form.get("csv") or ""
    list_name = (form.get("list_name") or "import").strip()[:80]
    rows = csv.DictReader(io.StringIO(text.lstrip("﻿")))
    if not rows.fieldnames or "email" not in [f.strip().lower() for f in rows.fieldnames]:
        raise _back("/contacts/import", err="The CSV needs an 'email' column.")
    clean = ({(k or "").strip().lower(): (v or "").strip() for k, v in row.items()} for row in rows)
    result = ingest.import_rows(ctx.crm, clean, list_name)
    ctx.audit("contacts.imported", json.dumps(result))
    ctx.crm.run_due()
    return import_page(ctx, result)


# ------------------------------------------------------------------ pipeline board
@route("GET", "/pipeline")
def pipeline_page(ctx):
    crm = ctx.crm
    pipelines = crm.settings.get("pipelines") or {}
    if not pipelines:
        body = _head("Pipeline") + "<section class='card'><p class='empty'>No pipelines yet. Add one in Settings.</p></section>"
        return _page(ctx, "Pipeline", body, active="/pipeline")
    name = ctx.query.get("p") if ctx.query.get("p") in pipelines else next(iter(pipelines))
    deals = crm.db.execute("SELECT d.*, c.email, c.first_name, c.last_name FROM deals d JOIN contacts c ON c.id = d.contact_id "
                           "WHERE d.pipeline = ? ORDER BY d.updated_at DESC", (name,)).fetchall()
    by_stage = {s: [] for s in pipelines[name]}
    for d in deals:
        by_stage.setdefault(d["stage"], []).append(d)
    can_write = auth.can(ctx.user, "write")
    cols = []
    for stage, items in by_stage.items():
        cards = "".join(
            f"<li class='deal' {'draggable=true' if can_write else ''} data-deal='{d['id']}'><a href='/contacts/{d['contact_id']}'>"
            f"{esc(' '.join(filter(None, [d['first_name'], d['last_name']])) or d['email'])}</a>"
            f"<span class='hint'>{esc(d['email'])}</span><span class='hint'>{esc(_when(crm, d['updated_at'], True))}</span></li>"
            for d in items)
        cols.append(f"<section class='col' data-stage='{esc(stage)}'><h2>{esc(stage)} <span class='count'>{len(items)}</span></h2>"
                    f"<ul class='cards' aria-label='{esc(stage)}'>{cards}</ul></section>")
    tabs = "".join(f"<a href='/pipeline?p={urllib.parse.quote(p)}' class='{'on' if p == name else ''}'>{esc(p)}</a>" for p in pipelines)
    hint = "Drag a card to another column to move the deal (this can start automations)." if can_write else ""
    body = (_head("Pipeline", hint) + f"<nav class='tabs'>{tabs}</nav>"
            f"<div class='board' data-pipeline='{esc(name)}' data-can-write='{1 if can_write else 0}'>{''.join(cols)}</div>")
    return _page(ctx, "Pipeline", body, active="/pipeline", wide=True)


@route("POST", "/pipeline/move")
def pipeline_move(ctx):
    data = ctx.post_json()
    crm = ctx.crm
    deal = crm.db.execute("SELECT * FROM deals WHERE id = ?", (int(data.get("deal_id") or 0),)).fetchone()
    if deal is None:
        return _json_out({"error": "no such deal"}, "404 Not Found")
    try:
        crm.set_stage(deal["contact_id"], deal["pipeline"], str(data.get("stage") or ""))
    except ConfigError as exc:
        return _json_out({"error": str(exc)}, "400 Bad Request")
    ctx.audit("deal.moved", f"{deal['id']}:{data.get('stage')}")
    crm.run_due()
    return _json_out({"ok": True})


# ------------------------------------------------------------------ automations
@route("GET", "/automations")
def automations_page(ctx):
    crm = ctx.crm
    per_auto = {}
    for row in crm.db.execute("SELECT automation_key, status, COUNT(*) n FROM enrollments GROUP BY 1, 2"):
        per_auto.setdefault(row["automation_key"], {})[row["status"]] = row["n"]
    can_write = auth.can(ctx.user, "write")
    rows = []
    for a in automations.load(crm, active_only=False):
        counts = per_auto.get(a["key"], {})
        toggle = (f"<form method='post' action='/automations/{esc(a['key'])}/toggle' class='inline'>{_csrf(ctx)}"
                  f"<button class='switch {'on' if a['active'] else ''}' aria-pressed='{str(a['active']).lower()}'>"
                  f"{'On' if a['active'] else 'Off'}</button></form>") if can_write else (_pill('on', 'good') if a['active'] else _pill('off'))
        rows.append([f"<a href='/automations/{esc(a['key'])}'><strong>{esc(a['name'])}</strong></a>"
                     f"<div class='hint'>{esc(_trigger_text(a['trigger']))}</div>", toggle,
                     esc(str(_count_steps(a['steps']))), esc(str(counts.get("active", 0))),
                     esc(str(counts.get("completed", 0))),
                     _pill(str(counts["error"]), "bad") if counts.get("error") else ""])
    actions = "<a class='button primary' href='/automations/new'>New automation</a>" if can_write else ""
    body = (_head("Automations", "Drag-and-drop flows: a trigger starts them, steps run on their own.", actions) +
            f"<section class='card flush'>{_table(['Automation', 'Status', 'Steps', 'In now', 'Finished', 'Errors'], rows)}</section>")
    return _page(ctx, "Automations", body, active="/automations")


def _trigger_text(trigger):
    if trigger.get("segment"):
        return f"When a contact enters the segment “{trigger['segment']}”"
    event = trigger.get("event")
    names = ", ".join(event) if isinstance(event, list) else str(event)
    return f"When {names}" + (" (with conditions)" if trigger.get("where") else "")


def _count_steps(steps):
    total = 0
    for s in steps or []:
        total += 1
        if s.get("action") == "if_else":
            total += _count_steps(s.get("then")) + _count_steps(s.get("else"))
    return total


def _catalog(crm):
    """Everything the builder's dropdowns need."""
    templates = [{"key": r["key"], "kind": r["kind"], "subject": r["subject"]}
                 for r in crm.db.execute("SELECT key, kind, subject FROM templates ORDER BY key")]
    sms = []
    if _has_table(crm, "sms_templates"):
        sms = [{"key": r["key"], "kind": r["kind"], "body": r["body"]}
               for r in crm.db.execute("SELECT key, kind, body FROM sms_templates ORDER BY key")]
    segments = [{"key": r["key"], "name": r["name"]} for r in crm.db.execute("SELECT key, name FROM segments ORDER BY key")]
    seen_events = [r[0] for r in crm.db.execute("SELECT DISTINCT type FROM events WHERE source != 'crm' ORDER BY type")]
    fields = set()
    for (raw,) in crm.db.execute("SELECT fields FROM contacts ORDER BY id DESC LIMIT 500"):
        fields.update(json.loads(raw).keys())
    return {"templates": templates, "sms_templates": sms, "segments": segments,
            "pipelines": crm.settings.get("pipelines") or {},
            "tags": [r[0] for r in crm.db.execute("SELECT DISTINCT tag FROM tags ORDER BY tag")],
            "events": sorted(set(KNOWN_EVENTS) | set(seen_events)),
            "fields": ["fields." + f for f in sorted(fields)] + ["consent", "email", "phone", "first_name", "created_at"],
            "actions": automations.ACTIONS, "team_email": bool(crm.settings.get("team_email")),
            "team_phone": bool(crm.settings.get("team_phone"))}


@route("GET", "/automations/new")
def automation_new(ctx):
    ctx.need("write")
    blank = {"key": "", "name": "New automation", "active": False, "trigger": {"event": "form.submitted"},
             "reentry": "never", "steps": []}
    return _builder(ctx, blank, is_new=True)


@route("GET", r"/automations/([a-z0-9_]+)")
def automation_edit(ctx, key):
    auto = automations.get(ctx.crm, key)
    if auto is None:
        raise NotFound()
    return _builder(ctx, auto, is_new=False)


def _builder(ctx, auto, is_new):
    data = {"automation": auto, "catalog": _catalog(ctx.crm), "is_new": is_new,
            "can_write": auth.can(ctx.user, "write"),"execution_enabled":ctx.crm.execution_enabled}
    title = "New automation" if is_new else auto["name"]
    body = (f"<p class='crumb'><a href='/automations'>&larr; Automations</a></p>"
            + (_head(title,'Design an inactive automation draft.') if ctx.environ.get('opentin.os_user') else '') +
            f"<div id='builder' class='builder' aria-live='polite'><p class='hint'>Loading the builder…</p></div>"
            f"<script type='application/json' id='builder-data'>{_embed(data)}</script>"
            f"<noscript><p>The builder needs JavaScript. The automation as JSON:</p>"
            f"<pre>{esc(json.dumps(auto, indent=2))}</pre></noscript>")
    return _page(ctx, title, body, active="/automations", scripts=("builder.js",), wide=True)


@route("POST", r"/automations/([a-z0-9_]*)/save")
def automation_save(ctx, key):
    data = ctx.post_json()
    crm = ctx.crm
    auto = data.get("automation")
    if not isinstance(auto, dict):
        return _json_out({"errors": ["automation is missing"]}, "400 Bad Request")
    name = str(auto.get("name") or "").strip()[:120]
    if not name:
        return _json_out({"errors": ["give the automation a name"]}, "400 Bad Request")
    existing = automations.get(crm, key) if key else None
    if key and existing is None:
        return _json_out({"errors": ["that automation no longer exists"]}, "404 Not Found")
    if not key:
        key = _new_key(crm, name)
    clean = {"key": key, "name": name, "trigger": auto.get("trigger") or {}, "steps": auto.get("steps") or [],
             "reentry": auto.get("reentry", "never"), "active": bool(auto.get("active"))}
    if not crm.execution_enabled and clean['active']:
        return _json_out({'errors':['Automation execution is disabled. Save an inactive draft.']},'423 Locked')
    errors = snapshot.validate_automation(clean, snapshot.catalog_from_db(crm))
    if errors:
        return _json_out({"errors": errors}, "422 Unprocessable Entity")
    snapshot.upsert_automation(crm, clean)
    ctx.audit("automation.saved", key)
    return _json_out({"ok": True, "key": key, "url": f"/automations/{key}"})


def _new_key(crm, name):
    base = re.sub(r"[^a-z0-9]+", "_", name.lower()).strip("_")[:40] or "automation"
    if not base[0].isalnum():
        base = "a_" + base
    key, n = base, 2
    while automations.get(crm, key):
        key, n = f"{base}_{n}", n + 1
    return key


@route("POST", r"/automations/([a-z0-9_]+)/toggle")
def automation_toggle(ctx, key):
    ctx.post_form()
    auto = automations.get(ctx.crm, key)
    if auto is None:
        raise NotFound()
    if not auto["active"]:  # switching on: it must be valid right now (templates may have changed since)
        errors = snapshot.validate_automation({**auto, "active": True}, snapshot.catalog_from_db(ctx.crm))
        if errors:
            raise _back("/automations", err=f"{auto['name']} can't be switched on: " + "; ".join(errors[:3]))
    ctx.crm.db.execute("UPDATE automations SET active = ? WHERE key = ?", (0 if auto["active"] else 1, key))
    ctx.audit("automation.toggled", f"{key}:{'off' if auto['active'] else 'on'}")
    raise _back("/automations", ok=f"{auto['name']} is {'off' if auto['active'] else 'on'}.")


@route("POST", r"/automations/([a-z0-9_]+)/delete")
def automation_delete(ctx, key):
    ctx.post_form()
    auto = automations.get(ctx.crm, key)
    if auto is None:
        raise NotFound()
    ctx.crm.db.execute("DELETE FROM automations WHERE key = ?", (key,))
    ctx.audit("automation.deleted", key)
    raise _back("/automations", ok=f"Deleted {auto['name']}. Contacts in it stop at their next step.")


# ------------------------------------------------------------------ templates
@route("GET", "/templates")
def templates_page(ctx):
    crm = ctx.crm
    used = _templates_in_use(crm)
    emails = [[f"<a href='/templates/email/{esc(r['key'])}'><strong>{esc(r['subject'])}</strong></a>"
               f"<div class='hint'>{esc(r['key'])}</div>", _pill(r["kind"]), esc(", ".join(used.get(('email', r['key']), [])))]
              for r in crm.db.execute("SELECT * FROM templates ORDER BY kind, key")]
    sms_rows = []
    if _has_table(crm, "sms_templates"):
        sms_rows = [[f"<a href='/templates/sms/{esc(r['key'])}'><strong>{esc(r['key'])}</strong></a>"
                     f"<div class='hint'>{esc(r['body'][:90])}</div>", _pill(r["kind"]),
                     esc(", ".join(used.get(('sms', r['key']), [])))]
                    for r in crm.db.execute("SELECT * FROM sms_templates ORDER BY kind, key")]
    can_write = auth.can(ctx.user, "write")
    actions = ("<a class='button' href='/templates/sms/new'>New SMS</a><a class='button primary' href='/templates/email/new'>"
               "New email</a>") if can_write else ""
    body = (_head("Templates", "Merge fields like {{first_name|there}} fill in per contact.", actions) +
            f"<section class='card flush'><h2 class='pad'>Email</h2>{_table(['Template', 'Kind', 'Used by'], emails)}</section>"
            f"<section class='card flush'><h2 class='pad'>SMS</h2>{_table(['Template', 'Kind', 'Used by'], sms_rows, 'No SMS templates yet.')}</section>")
    return _page(ctx, "Templates", body, active="/templates")


def _walk_steps(steps):
    for s in steps or []:
        yield s
        if s.get("action") == "if_else":
            yield from _walk_steps(s.get("then"))
            yield from _walk_steps(s.get("else"))


def _templates_in_use(crm):
    used = {}
    for a in automations.load(crm, active_only=False):
        for s in _walk_steps(a["steps"]):
            if s.get("action") in ("send_email", "notify_team"):
                used.setdefault(("email", s.get("template")), []).append(a["name"])
            elif s.get("action") == "send_sms":
                used.setdefault(("sms", s.get("template")), []).append(a["name"])
    return {k: sorted(set(v)) for k, v in used.items()}


@route("GET", r"/templates/(email|sms)/([a-z0-9_]+)")
def template_page(ctx, channel, key, draft=None, errors=None):
    crm = ctx.crm
    is_new = key == "new"
    if channel == "sms" and not _has_table(crm, "sms_templates"):
        raise NotFound()
    table = "templates" if channel == "email" else "sms_templates"
    row = None if is_new else crm.db.execute(f"SELECT * FROM {table} WHERE key = ?", (key,)).fetchone()
    if not is_new and row is None:
        raise NotFound()
    t = draft or (dict(row) if row else {"key": "", "kind": "marketing", "subject": "", "html": "", "text": "", "body": ""})
    can_write = auth.can(ctx.user, "write")
    dis = "" if can_write else " disabled"
    err = "".join(f"<li>{esc(e)}</li>" for e in errors or [])
    key_input = (f"<label>Key <span class='hint'>lowercase letters, numbers, _ (can't change later)</span>"
                 f"<input name='key' required pattern='[a-z0-9][a-z0-9_]*' value='{esc(t.get('key') or '')}'></label>"
                 if is_new else f"<input type='hidden' name='key' value='{esc(key)}'>")
    kinds = [("marketing", "Marketing (needs consent)"), ("transactional", "Transactional (order/booking info)"),
             ("internal", "Internal (to staff)")]
    if channel == "email":
        fields = (f"<label>Subject<input name='subject' required value='{esc(t.get('subject') or '')}' data-preview{dis}></label>"
                  f"<label>HTML body<textarea name='html' rows='16' required class='code' data-preview{dis}>{esc(t.get('html') or '')}</textarea></label>"
                  f"<label>Plain-text version <span class='hint'>optional: made from the HTML if empty</span>"
                  f"<textarea name='text' rows='4' class='code'{dis}>{esc(t.get('text') or '')}</textarea></label>")
        preview = ("<section class='card preview'><h2>Preview <span class='hint'>with a sample contact; the footer is "
                   "added to every non-internal email</span></h2><p class='subject' id='pv-subject'></p>"
                   "<iframe id='pv-frame' title='Email preview' sandbox=''></iframe></section>")
    else:
        fields = (f"<label>Message<textarea name='body' rows='5' required maxlength='640' data-preview data-count{dis}>"
                  f"{esc(t.get('body') or '')}</textarea></label><p class='hint' id='sms-count'></p>")
        preview = ("<section class='card preview'><h2>Preview <span class='hint'>with a sample contact; the sender name "
                   "and 'Reply STOP' line are added to non-internal SMS</span></h2><div class='sms-bubble' id='pv-sms'></div></section>")
    delete = ""
    if can_write and not is_new:
        delete = (f"<form method='post' action='/templates/{channel}/{esc(key)}/delete' class='inline' "
                  f"data-confirm='Delete this template?'>{_csrf(ctx)}<button class='danger'>Delete</button></form>")
    title = ("New " + ("email" if channel == "email" else "SMS") + " template") if is_new else key
    body = (f"<p class='crumb'><a href='/templates'>&larr; Templates</a></p>" + _head(title, "", delete) +
            (f"<div class='flash err' role='alert'><ul>{err}</ul></div>" if err else "") +
            f"<div class='split'><section class='card main-col'><form method='post' action='/templates/{channel}/{'new' if is_new else esc(key)}' "
            f"class='stack' id='template-form' data-channel='{channel}'>{_csrf(ctx)}{key_input}"
            f"<label>Kind<select name='kind'{dis}>{_options(kinds, t.get('kind'))}</select></label>{fields}"
            + ("<button class='primary'>Save template</button>" if can_write else "") +
            f"</form><details class='hint'><summary>Merge fields</summary><p>{{{{first_name}}}}, {{{{last_name}}}}, "
            f"{{{{email}}}}, {{{{fields.city}}}}, {{{{business.name}}}}, {{{{business.website}}}}, "
            f"{{{{event.data.items_summary}}}}, {{{{event.data.checkout_url}}}}; add a fallback with |, e.g. "
            f"{{{{first_name|there}}}}.</p></details></section><div class='side-col'>{preview}</div></div>")
    return _page(ctx, title, body, active="/templates", wide=True)


@route("POST", r"/templates/(email|sms)/([a-z0-9_]+)")
def template_save(ctx, channel, key):
    form = ctx.post_form()
    crm = ctx.crm
    is_new = key == "new"
    key = (form.get("key") or "").strip() if is_new else key
    settings = crm.settings
    if channel == "email":
        tpl = {"kind": form.get("kind"), "subject": (form.get("subject") or "").strip(), "html": form.get("html") or "",
               "text": form.get("text") or None}
        errors = [] if KEY_RE.match(key) else ["key: lowercase letters, numbers and _ only"]
        errors += snapshot.validate_template(key, tpl, settings)
        table = "templates"
    else:
        tpl = {"kind": form.get("kind"), "body": (form.get("body") or "").strip()}
        errors = [] if KEY_RE.match(key) else ["key: lowercase letters, numbers and _ only"]
        errors += snapshot.validate_sms_template(key, tpl, settings)
        table = "sms_templates"
    if is_new and KEY_RE.match(key) and crm.db.execute(f"SELECT 1 FROM {table} WHERE key = ?", (key,)).fetchone():
        errors.append(f"a template called {key} already exists")
    if not is_new:  # changing the kind can't silently break automations that use it
        used_by = _templates_in_use(crm).get((channel, key), [])
        old = crm.db.execute(f"SELECT kind FROM {table} WHERE key = ?", (key,)).fetchone()
        if used_by and old and (old["kind"] == "internal") != (tpl["kind"] == "internal"):
            errors.append(f"used by {', '.join(used_by)}: can't switch between internal and customer-facing")
    if errors:
        return "422 Unprocessable Entity", "text/html; charset=utf-8", template_page(
            ctx, channel, "new" if is_new else key, draft={**tpl, "key": key}, errors=errors), []
    if channel == "email":
        crm.db.execute("INSERT INTO templates(key, kind, subject, html, text) VALUES (?, ?, ?, ?, ?) ON CONFLICT(key) DO "
                       "UPDATE SET kind = excluded.kind, subject = excluded.subject, html = excluded.html, text = excluded.text",
                       (key, tpl["kind"], tpl["subject"], tpl["html"], tpl["text"]))
    else:
        crm.db.execute("INSERT INTO sms_templates(key, kind, body) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET "
                       "kind = excluded.kind, body = excluded.body", (key, tpl["kind"], tpl["body"]))
    ctx.audit("template.saved", f"{channel}:{key}")
    raise _back(f"/templates/{channel}/{key}", ok="Template saved.")


@route("POST", r"/templates/(email|sms)/([a-z0-9_]+)/delete")
def template_delete(ctx, channel, key):
    ctx.post_form()
    used_by = _templates_in_use(ctx.crm).get((channel, key), [])
    if used_by:
        raise _back(f"/templates/{channel}/{key}", err=f"Used by {', '.join(used_by)}: remove it from those first.")
    ctx.crm.db.execute(f"DELETE FROM {'templates' if channel == 'email' else 'sms_templates'} WHERE key = ?", (key,))
    ctx.audit("template.deleted", f"{channel}:{key}")
    raise _back("/templates", ok=f"Deleted {key}.")


SAMPLE_CONTACT = {"first_name": "Sam", "last_name": "Sample", "email": "sam@example.com", "phone": "+14035550100",
                  "fields": {"city": "Calgary", "order_count": 2, "total_spent": 84.5}, "tags": ["customer"]}
SAMPLE_EVENT = {"type": "cart.updated", "data": {"items_summary": "2 x Mint Pouches, 1 x Cola Pouches",
                                                 "checkout_url": "https://shop.example/checkout", "total": "42.00",
                                                 "number": "1001", "start": "2026-11-02T15:00:00"}}


@route("POST", "/templates/preview")
def template_preview(ctx):
    data = ctx.post_json("read")
    settings = ctx.crm.settings
    sample = {**SAMPLE_CONTACT}
    ctx_vals = rendering.build_context(sample, settings, SAMPLE_EVENT, "#unsubscribe-link-preview")
    kind = data.get("kind")
    if data.get("channel") == "sms":
        text = rendering.render(str(data.get("body") or ""), ctx_vals)
        if kind != "internal":
            text += f"\n{settings.get('business_name') or 'Business'}: Reply STOP to opt out."
        return _json_out({"text": text, "chars": len(text), "segments": 1 + (len(text) - 1) // 153 if len(text) > 160 else 1})
    subject = rendering.render(str(data.get("subject") or ""), ctx_vals)
    html = rendering.render(str(data.get("html") or ""), ctx_vals, html=True)
    if kind != "internal":
        try:
            html += rendering.footer_html(settings, "#unsubscribe-link-preview")
        except (ConfigError, KeyError, TypeError):
            html += "<p style='color:#b00'>Footer can't be built yet: fill in the business details in Settings.</p>"
    return _json_out({"subject": subject, "html": html})


# ------------------------------------------------------------------ segments
@route("GET", "/segments")
def segments_page(ctx):
    crm = ctx.crm
    rows = []
    for r in crm.db.execute("SELECT * FROM segments ORDER BY name"):
        try:
            members = len(crm.segment_members(r["key"]))
        except Exception:  # a broken rule shows as such instead of breaking the page
            members = "error"
        rows.append([f"<a href='/segments/{esc(r['key'])}'><strong>{esc(r['name'])}</strong></a>"
                     f"<div class='hint'>{esc(r['key'])}</div>", esc(str(members))])
    actions = "<a class='button primary' href='/segments/new'>New segment</a>" if auth.can(ctx.user, "write") else ""
    body = (_head("Segments", "Live groups of contacts: used by automations and campaigns.", actions) +
            f"<section class='card flush'>{_table(['Segment', 'Contacts now'], rows)}</section>")
    return _page(ctx, "Segments", body, active="/segments")


@route("GET", r"/segments/([a-z0-9_]+)")
def segment_page(ctx, key, draft=None, errors=None):
    crm = ctx.crm
    is_new = key == "new"
    row = None if is_new else crm.db.execute("SELECT * FROM segments WHERE key = ?", (key,)).fetchone()
    if not is_new and row is None:
        raise NotFound()
    seg = draft or ({"key": row["key"], "name": row["name"], "rules": json.loads(row["rules"])} if row
                    else {"key": "", "name": "", "rules": {"has_tag": "customer"}})
    members = []
    if not errors:
        try:
            now = crm.now()
            members = [cid for cid in crm.contact_ids() if conditions.evaluate(seg["rules"], crm.get_contact(cid), now)]
        except Exception as exc:
            errors = [f"rules: {exc}"]
    rows = []
    for cid in members[:25]:
        c = crm.get_contact(cid)
        rows.append([f"<a href='/contacts/{cid}'>{esc(c['email'])}</a>", _status_pill(c)])
    can_write = auth.can(ctx.user, "write")
    err = "".join(f"<li>{esc(e)}</li>" for e in errors or [])
    key_input = (f"<label>Key <span class='hint'>lowercase, numbers, _</span><input name='key' required "
                 f"pattern='[a-z0-9][a-z0-9_]*' value='{esc(seg['key'])}'></label>" if is_new
                 else f"<input type='hidden' name='key' value='{esc(key)}'>")
    data = {"rules": seg["rules"], "catalog": _catalog(crm), "context": "contact"}
    body = (f"<p class='crumb'><a href='/segments'>&larr; Segments</a></p>" +
            _head(seg["name"] or "New segment", f"{len(members)} contact{'s' if len(members) != 1 else ''} match now") +
            (f"<div class='flash err' role='alert'><ul>{err}</ul></div>" if err else "") +
            f"<div class='split'><section class='card main-col'><form method='post' action='/segments/{'new' if is_new else esc(key)}' "
            f"class='stack' id='segment-form'>{_csrf(ctx)}{key_input}<label>Name<input name='name' required "
            f"value='{esc(seg['name'])}'{'' if can_write else ' disabled'}></label>"
            f"<div class='field'><span class='label'>Who's in it</span><div id='rules-editor' data-target='rules'></div></div>"
            f"<input type='hidden' name='rules' id='rules' value='{esc(json.dumps(seg['rules']))}'>"
            f"<script type='application/json' id='rules-data'>{_embed(data)}</script>"
            + ("<button class='primary'>Save segment</button>" if can_write else "") +
            f"</form></section><aside class='side-col'><section class='card'><h2>Matching now</h2>"
            f"{_table(['Contact', 'Status'], rows, 'Nobody matches yet.')}"
            f"{'<p class=hint>Showing 25.</p>' if len(members) > 25 else ''}</section></aside></div>")
    return _page(ctx, seg["name"] or "New segment", body, active="/segments", scripts=("builder.js",), wide=True)


@route("POST", r"/segments/([a-z0-9_]+)")
def segment_save(ctx, key):
    form = ctx.post_form()
    crm = ctx.crm
    is_new = key == "new"
    key = (form.get("key") or "").strip() if is_new else key
    name = (form.get("name") or "").strip()[:120]
    errors = [] if KEY_RE.match(key) else ["key: lowercase letters, numbers and _ only"]
    if not name:
        errors.append("give the segment a name")
    try:
        rules = json.loads(form.get("rules") or "null")
    except json.JSONDecodeError:
        rules, errors = None, errors + ["rules are not valid JSON"]
    if rules is None:
        errors.append("add at least one rule")
    else:
        errors += conditions.validate(rules, "rules")
    if is_new and KEY_RE.match(key) and crm.db.execute("SELECT 1 FROM segments WHERE key = ?", (key,)).fetchone():
        errors.append(f"a segment called {key} already exists")
    if errors:
        return "422 Unprocessable Entity", "text/html; charset=utf-8", segment_page(
            ctx, "new" if is_new else key, draft={"key": key, "name": name, "rules": rules or {}}, errors=errors), []
    crm.db.execute("INSERT INTO segments(key, name, rules) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET "
                   "name = excluded.name, rules = excluded.rules", (key, name, json.dumps(rules)))
    ctx.audit("segment.saved", key)
    raise _back(f"/segments/{key}", ok="Segment saved.")


# ------------------------------------------------------------------ messages
@route("GET", "/messages")
def messages_page(ctx):
    crm = ctx.crm
    status = ctx.query.get("status") or ""
    args, where = [], ""
    if status:
        where, args = " WHERE e.status = ?", [status]
    emails = crm.db.execute(f"SELECT e.* FROM emails e{where} ORDER BY e.id DESC LIMIT 100", args).fetchall()
    rows = [[esc(_when(crm, r["created_at"])), f"<a href='/contacts/{r['contact_id']}'>{esc(r['to_email'])}</a>"
             if r["contact_id"] else esc(r["to_email"]), esc(r["subject"] or r["template_key"] or ""),
             esc(r["automation_key"] or r["broadcast_id"] or "manual"),
             _pill(r["status"], {"sent": "good", "delivered": "good", "opened": "good", "clicked": "good",
                                 "skipped": "warn", "failed": "bad", "bounced": "bad", "complained": "bad"}.get(r["status"], "")),
             esc(r["error"] or "")] for r in emails]
    statuses = [r[0] for r in crm.db.execute("SELECT DISTINCT status FROM emails ORDER BY 1")]
    sms_html = ""
    if _has_table(crm, "sms"):
        sms = crm.db.execute("SELECT * FROM sms ORDER BY id DESC LIMIT 100").fetchall()
        sms_rows = [[esc(_when(crm, r["created_at"])), f"<a href='/contacts/{r['contact_id']}'>{esc(r['to_phone'] or '')}</a>"
                     if r["contact_id"] else esc(r["to_phone"] or ""), esc((r["body"] or r["template_key"] or "")[:80]),
                     esc(r["automation_key"] or "manual"), _pill(r["status"], {"sent": "good", "skipped": "warn", "failed": "bad"}.get(r["status"], "")),
                     esc(r["error"] or "")] for r in sms]
        sms_html = f"<section class='card flush'><h2 class='pad'>SMS</h2>{_table(['When', 'To', 'Message', 'From', 'Status', 'Note'], sms_rows, 'No SMS yet.')}</section>"
    filt = (f"<form method='get' class='filters'><select name='status' aria-label='Status'><option value=''>Any status</option>"
            f"{_options(statuses, status)}</select><button>Filter</button></form>")
    mode = ("Sending for real through Resend." if crm.provider.live else
            "Dry run: messages are recorded here but nothing leaves this computer.")
    body = (_head("Messages", mode) + filt +
            f"<section class='card flush'><h2 class='pad'>Email</h2>{_table(['When', 'To', 'Subject', 'From', 'Status', 'Note'], rows, 'No email yet.')}</section>{sms_html}")
    return _page(ctx, "Messages", body, active="/messages")


# ------------------------------------------------------------------ settings
@route("GET", "/settings")
def settings_page(ctx, errors=None, draft=None):
    ctx.need("admin")
    s = draft or ctx.crm.settings
    rows = "".join(f"<label>{esc(label)}{f' <span class=hint>{esc(hint)}</span>' if hint else ''}"
                   f"<input name='{key}' value='{esc(str(s.get(key) or ''))}'></label>" for key, label, hint in SETTING_FIELDS)
    pipelines = "\n".join(f"{name}: {', '.join(stages)}" for name, stages in (s.get("pipelines") or {}).items())
    err = "".join(f"<li>{esc(e)}</li>" for e in errors or [])
    body = (_head("Settings", "Business details used in every message. Required by CASL: name, mailing address and one contact method.") +
            (f"<div class='flash err' role='alert'><ul>{err}</ul></div>" if err else "") +
            f"<section class='card narrow'><form method='post' action='/settings' class='stack'>{_csrf(ctx)}{rows}"
            f"<label>Pipelines <span class='hint'>one per line: name: stage, stage, stage</span>"
            f"<textarea name='pipelines' rows='4' class='code'>{esc(pipelines)}</textarea></label>"
            f"<button class='primary'>Save settings</button></form></section>")
    return _page(ctx, "Settings", body, active="/settings")


@route("POST", "/settings")
def settings_save(ctx):
    form = ctx.post_form("admin")
    crm = ctx.crm
    values = {key: (form.get(key) or "").strip() for key, _, _ in SETTING_FIELDS}
    errors = [f"{label} is required" for key, label, _ in SETTING_FIELDS
              if key in snapshot.REQUIRED_SETTINGS and not values[key]]
    if not any(values.get(k) for k in rendering.CONTACT_METHODS):
        errors.append("add a contact email, phone or website")
    if values["base_url"] and not re.match(r"^https?://", values["base_url"]):
        errors.append("the CRM's public URL must start with https://")
    pipelines = {}
    for n, line in enumerate((form.get("pipelines") or "").splitlines(), 1):
        if not line.strip():
            continue
        name, sep, stages = line.partition(":")
        stage_list = [s.strip() for s in stages.split(",") if s.strip()]
        if not sep or not name.strip() or not stage_list:
            errors.append(f"pipelines line {n}: write it as name: stage, stage")
            continue
        pipelines[name.strip()] = stage_list
    used = {(s.get("pipeline"), s.get("stage")) for a in automations.load(crm, active_only=False)
            for s in _walk_steps(a["steps"]) if s.get("action") == "set_stage"}
    for p, st in used:
        if st not in pipelines.get(p, []):
            errors.append(f"an automation moves deals to {p}: {st}, so keep that stage")
    if errors:
        return "422 Unprocessable Entity", "text/html; charset=utf-8", settings_page(
            ctx, errors, {**crm.settings, **values, "pipelines": pipelines}), []
    for key, value in values.items():
        if value or key in crm.settings:
            crm.set_setting(key, value)
    crm.set_setting("pipelines", pipelines)
    ctx.audit("settings.saved")
    raise _back("/settings", ok="Settings saved.")


# ------------------------------------------------------------------ users
@route("GET", "/users")
def users_page(ctx):
    ctx.need("admin")
    rows = []
    for u in auth.list_users(ctx.crm.db):
        me = u["id"] == ctx.user["id"]
        controls = (f"<form method='post' action='/users/{u['id']}' class='inline row'>{_csrf(ctx)}"
                    f"<select name='role' aria-label='Role for {esc(u['email'])}'>{_options(auth.ROLES, u['role'])}</select>"
                    f"<button name='do' value='role'>Change role</button>"
                    f"<button name='do' value='{'enable' if u['disabled_at'] else 'disable'}' class='{'' if u['disabled_at'] else 'danger'}'>"
                    f"{'Enable' if u['disabled_at'] else 'Disable'}</button></form>") if not me else "<span class='hint'>you</span>"
        rows.append([esc(u["email"]), esc(u["name"] or ""), _pill(u["role"]),
                     _pill("disabled", "bad") if u["disabled_at"] else _pill("active", "good"),
                     esc(_when(ctx.crm, u["last_login_at"])), controls])
    body = (_head("Users", "Owner: everything. Staff: contacts, pipeline, templates, segments, automations. Viewer: read-only.") +
            f"<section class='card flush'>{_table(['Email', 'Name', 'Role', 'Status', 'Last sign-in', ''], rows)}</section>"
            f"<section class='card narrow'><h2>Add a user</h2><form method='post' action='/users' class='stack'>{_csrf(ctx)}"
            f"<label>Email<input name='email' type='email' required></label><label>Name<input name='name'></label>"
            f"<label>Role<select name='role'>{_options(auth.ROLES, 'staff')}</select></label>"
            f"<label>Temporary password (10+ characters) <span class='hint'>share it privately; they change it under their name</span>"
            f"<input name='password' type='password' required minlength='10' autocomplete='new-password'></label>"
            f"<button class='primary'>Add user</button></form></section>")
    return _page(ctx, "Users", body, active="/users")


@route("POST", "/users")
def users_add(ctx):
    form = ctx.post_form("admin")
    try:
        uid = auth.create_user(ctx.crm.db, form.get("email"), form.get("password"), form.get("role"), form.get("name"),
                               now=ctx.crm.now())
    except auth.AuthError as exc:
        raise _back("/users", err=str(exc))
    ctx.audit("user.created", str(uid))
    raise _back("/users", ok="User added.")


@route("POST", r"/users/(\d+)")
def users_update(ctx, uid):
    form = ctx.post_form("admin")
    uid = int(uid)
    if uid == ctx.user["id"]:
        raise _back("/users", err="You can't change your own role or disable yourself.")
    try:
        if form.get("do") == "role":
            auth.update_user(ctx.crm.db, uid, role=form.get("role"))
        elif form.get("do") in ("disable", "enable"):
            auth.update_user(ctx.crm.db, uid, disabled=form.get("do") == "disable", now=ctx.crm.now())
    except auth.AuthError as exc:
        raise _back("/users", err=str(exc))
    ctx.audit("user.updated", f"{uid}:{form.get('do')}")
    raise _back("/users", ok="User updated.")
