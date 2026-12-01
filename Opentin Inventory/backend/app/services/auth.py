from __future__ import annotations

from datetime import datetime, timedelta, timezone
from hashlib import scrypt, sha256
import base64
import hmac
import json
import re
import secrets
import time
from uuid import UUID

from fastapi import Depends, HTTPException, Request
from sqlalchemy import func, select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.core.config import Settings, get_settings
from app.db.session import get_db
from app.models.auth import AuthThrottle, OSIdentity, User, UserSession

REGISTRATION_THROTTLE_KEY = "registration"
REGISTRATION_THROTTLE_LOCK_KEY = int.from_bytes(b"OPTNREG1", byteorder="big")
CSRF_HEADER_NAME = "X-CSRF-Token"
CSRF_EXEMPT_PATH = "/api/integrations/woocommerce/webhooks/orders"
SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}
_PROCESS_CSRF_SECRET = secrets.token_bytes(32)
OS_IDENTITY_HEADER = "X-OpenTin-Identity"
INVENTORY_CAPABILITIES_VERSION = 1
INVENTORY_CAPABILITY_KEYS = frozenset({
    "inventoryRead", "inventoryCatalogWrite", "inventoryStockWrite",
    "inventoryExport", "inventoryAdmin", "inventoryFinanceRead",
})


def is_order_webhook(request: Request) -> bool:
    return request.method == "POST" and request.url.path == CSRF_EXEMPT_PATH


def gateway_identity(request: Request, settings: Settings) -> dict:
    """Accept only short-lived, request-bound assertions from the local OS gateway."""
    cached = getattr(request.state, "os_identity", None)
    if cached is not None:
        return cached
    try:
        assertion = request.headers.get(OS_IDENTITY_HEADER, "")
        if len(settings.opentin_os_internal_secret.encode()) < 32 or len(assertion) > 4096:
            raise ValueError
        payload, signature = assertion.split(".")
        if not re.fullmatch(r"[A-Za-z0-9_-]+", payload) or not re.fullmatch(r"[0-9a-f]{64}", signature):
            raise ValueError
        expected = hmac.new(settings.opentin_os_internal_secret.encode(), payload.encode(), sha256).hexdigest()
        if not hmac.compare_digest(signature, expected):
            raise ValueError
        claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
        now = time.time()
        if (
            not isinstance(claims, dict)
            or type(claims.get("inventoryCapabilitiesVersion")) is not int
            or claims["inventoryCapabilitiesVersion"] != INVENTORY_CAPABILITIES_VERSION
            or type(claims.get("inventoryCapabilities")) is not dict
            or claims["inventoryCapabilities"].keys() != INVENTORY_CAPABILITY_KEYS
            or any(type(value) is not bool for value in claims["inventoryCapabilities"].values())
            or claims.get("aud") != "opentin-inventory"
            or claims.get("method") != request.method
            or claims.get("path") != request.url.path
            or type(claims.get("iat")) is not int
            or type(claims.get("exp")) is not int
            or not 0 < claims["exp"] - claims["iat"] <= 30
            or claims["iat"] > now + 5
            or claims["exp"] <= now
            or claims.get("role") not in {"owner", "staff"}
            or not isinstance(claims.get("sub"), str)
            or str(UUID(claims["sub"])) != claims["sub"]
            or not isinstance(claims.get("username"), str)
            or not 1 <= len(claims["username"].strip()) <= 320
            or not isinstance(claims.get("name"), str)
            or not 1 <= len(claims["name"].strip()) <= 160
        ):
            raise ValueError
    except (ValueError, TypeError, AttributeError, UnicodeError):
        raise HTTPException(status_code=401, detail="OpenTin OS sign-in required.") from None
    request.state.os_identity = claims
    return claims


def user_for_gateway_identity(db: Session, claims: dict) -> User:
    subject = claims["sub"]
    identity = db.get(OSIdentity, subject)
    if identity is None and db.get_bind().dialect.name == "postgresql":
        lock_key = int.from_bytes(sha256(f"opentin-os:{subject}".encode()).digest()[:8], "big", signed=True)
        db.execute(text("SELECT pg_advisory_xact_lock(:key)"), {"key": lock_key})
        identity = db.get(OSIdentity, subject)
    if identity is None:
        try:
            with db.begin_nested():
                # OS subjects never attach to an existing local account by matching email.
                user = User(email=f"os-user-{subject}@opentin.ca", display_name=claims["name"].strip(), password_hash="os-identity")
                db.add(user)
                db.flush()
                identity = OSIdentity(subject=subject, user_id=user.id)
                db.add(identity)
                db.flush()
        except IntegrityError:
            identity = db.get(OSIdentity, subject)
            if identity is None:
                raise HTTPException(status_code=409, detail="OpenTin OS identity requires administrator review.") from None
        db.commit()
    user = identity.user
    if not user.active:
        raise HTTPException(status_code=403, detail="This Inventory account is disabled.")
    if user.display_name != claims["name"].strip():
        user.display_name = claims["name"].strip()
        db.commit()
    return user


def normalize_email(value: str) -> str:
    return value.strip().casefold()


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    digest = scrypt(password.encode(), salt=salt, n=2**14, r=8, p=1, dklen=32)
    return f"scrypt$16384$8$1${salt.hex()}${digest.hex()}"


def verify_password(password: str, encoded: str) -> bool:
    try:
        algorithm, n, r, p, salt, expected = encoded.split("$", 5)
        if algorithm != "scrypt":
            return False
        actual = scrypt(password.encode(), salt=bytes.fromhex(salt), n=int(n), r=int(r), p=int(p), dklen=32)
        return hmac.compare_digest(actual.hex(), expected)
    except (TypeError, ValueError):
        return False


def create_session(db: Session, user: User, settings: Settings) -> tuple[UserSession, str]:
    token = secrets.token_urlsafe(32)
    now = datetime.now(timezone.utc)
    session = UserSession(
        user_id=user.id,
        token_hash=sha256(token.encode()).hexdigest(),
        expires_at=now + timedelta(hours=settings.auth_session_hours),
    )
    db.add(session)
    return session, token


def user_for_token(db: Session, token: str | None) -> User | None:
    if not token:
        return None
    now = datetime.now(timezone.utc)
    return db.scalar(
        select(User)
        .join(UserSession)
        .where(
            UserSession.token_hash == sha256(token.encode()).hexdigest(),
            UserSession.revoked_at.is_(None),
            UserSession.expires_at > now,
            User.active.is_(True),
        )
    )


def csrf_token_for_session(token: str, settings: Settings) -> str:
    secret = settings.auth_csrf_secret.encode() or _PROCESS_CSRF_SECRET
    return hmac.new(secret, token.encode(), sha256).hexdigest()


def browser_request_error(request: Request, settings: Settings) -> str | None:
    if settings.opentin_os_mode:
        if is_order_webhook(request):
            return None
        if request.method not in SAFE_METHODS:
            try:
                gateway_identity(request, settings)
            except HTTPException as error:
                return error.detail
        # The gateway verifies browser origin and CSRF before signing the request.
        return None
    if not settings.auth_required or request.method in SAFE_METHODS or request.url.path == CSRF_EXEMPT_PATH:
        return None
    origin = request.headers.get("origin")
    if not origin or origin == "null" or origin not in settings.cors_origins:
        return "This request did not come from the trusted Opentin interface."
    session_token = request.cookies.get(settings.auth_cookie_name)
    if session_token and not hmac.compare_digest(
        request.headers.get(CSRF_HEADER_NAME, ""),
        csrf_token_for_session(session_token, settings),
    ):
        return "The secure session request token is missing or invalid."
    return None


def require_authenticated_user(
    request: Request,
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> User | None:
    if is_order_webhook(request):
        return None
    if settings.opentin_os_mode:
        user = user_for_gateway_identity(db, gateway_identity(request, settings))
        request.state.user = user
        return user
    if not settings.auth_required:
        return None
    user = user_for_token(db, request.cookies.get(settings.auth_cookie_name))
    if user is None:
        raise HTTPException(status_code=401, detail="Authentication required.")
    request.state.user = user
    return user


def authenticated_actor(
    request: Request,
    user: User | None = Depends(require_authenticated_user),
) -> str:
    claims = getattr(request.state, "os_identity", None)
    if claims is not None:
        return claims["username"]
    user = user or getattr(request.state, "user", None)
    return user.email if user is not None else "system"


def registration_allowed(db: Session, settings: Settings, access_code: str | None) -> bool:
    if db.get_bind().dialect.name == "postgresql":
        db.execute(text("SELECT pg_advisory_xact_lock(:lock_key)"), {"lock_key": REGISTRATION_THROTTLE_LOCK_KEY})
    throttle = db.scalar(
        select(AuthThrottle)
        .where(AuthThrottle.throttle_key == REGISTRATION_THROTTLE_KEY)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if throttle is None:
        throttle = AuthThrottle(throttle_key=REGISTRATION_THROTTLE_KEY, failed_attempt_count=0)
        db.add(throttle)
        db.flush()
    now = datetime.now(timezone.utc)
    if throttle.locked_until:
        locked_until = throttle.locked_until if throttle.locked_until.tzinfo else throttle.locked_until.replace(tzinfo=timezone.utc)
        if locked_until > now:
            return False
        throttle.locked_until = None
        throttle.failed_attempt_count = 0
    configured = settings.registration_access_code
    if settings.is_hosted:
        allowed = bool(
            settings.registration_enabled
            and len(configured.encode()) >= 32
            and hmac.compare_digest(configured, access_code or "")
        )
    elif not db.scalar(select(func.count(User.id))):
        allowed = True
    elif not settings.registration_enabled:
        allowed = False
    elif not configured:
        allowed = True
    else:
        allowed = hmac.compare_digest(configured, access_code or "")
    if allowed:
        throttle.failed_attempt_count = 0
        throttle.locked_until = None
        return True
    if settings.registration_enabled and configured:
        throttle.failed_attempt_count += 1
        if throttle.failed_attempt_count >= settings.auth_max_failed_logins:
            throttle.failed_attempt_count = 0
            throttle.locked_until = now + timedelta(minutes=settings.auth_lockout_minutes)
    return False
