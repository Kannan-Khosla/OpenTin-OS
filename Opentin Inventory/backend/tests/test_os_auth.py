import base64
from hashlib import sha256
import hmac
import json
import time
from uuid import uuid4

from fastapi.testclient import TestClient
import pytest
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool

from app.core.config import Settings, get_settings
from app.api.route import InventoryAPIRoute
from app.db.session import get_db
from app.main import create_app
from app.models import Base, OSIdentity, User
from app.services.auth import authenticated_actor, create_session, require_authenticated_user

SECRET = "test-os-internal-secret-at-least-32-bytes"
SUBJECT = str(uuid4())


def inventory_capabilities(**overrides):
    return {**dict.fromkeys(["inventoryRead", "inventoryCatalogWrite", "inventoryStockWrite", "inventoryExport", "inventoryAdmin", "inventoryFinanceRead"], True), **overrides}


def assertion(path="/api/auth/me", method="GET", omit=(), **overrides):
    now = int(time.time())
    claims = {"inventoryCapabilitiesVersion": 1, "inventoryCapabilities": inventory_capabilities(), "sub": SUBJECT, "username": "admin@opentin.ca", "name": "OpenTin Owner", "role": "owner", "iat": now, "exp": now + 15, "aud": "opentin-inventory", "method": method, "path": path}
    claims.update({key: value(now) if callable(value) else value for key, value in overrides.items()})
    for key in omit:
        claims.pop(key)
    payload = base64.urlsafe_b64encode(json.dumps(claims).encode()).rstrip(b"=").decode()
    return payload + "." + hmac.new(SECRET.encode(), payload.encode(), sha256).hexdigest()


@pytest.fixture
def os_client(monkeypatch):
    settings = Settings(_env_file=None, app_env="test", auth_required=False, opentin_os_mode=True, opentin_os_internal_secret=SECRET)
    monkeypatch.setattr("app.main.get_settings", lambda: settings)
    app = create_app()
    app.router.route_class = InventoryAPIRoute
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    factory = sessionmaker(engine)

    def db_override():
        with factory() as db:
            yield db

    app.dependency_overrides[get_db] = db_override
    app.dependency_overrides[get_settings] = lambda: settings
    from fastapi import Depends

    @app.get("/api/test-actor", dependencies=[Depends(require_authenticated_user)])
    def actor(value=Depends(authenticated_actor)):
        return {"actor": value}

    app.router.routes.insert(0, app.router.routes.pop())
    from app.services import route_policy
    monkeypatch.setattr(route_policy, "ROUTE_POLICIES", {
        **route_policy.ROUTE_POLICIES,
        ("GET", "/api/test-actor"): route_policy.RoutePolicy(("inventoryRead",), route_policy.OutputProfile.AUTHENTICATION),
    })

    with TestClient(app) as client:
        client.test_engine = engine
        client.test_settings = settings
        yield client
    engine.dispose()


def test_shared_identity_maps_durably_without_merging_local_email(os_client):
    with Session(os_client.test_engine) as db:
        local = User(email="admin@opentin.ca", display_name="Local Owner", password_hash="local-only")
        db.add(local)
        db.commit()
        local_id = local.id
    first = os_client.get("/api/auth/me", headers={"X-OpenTin-Identity": assertion()})
    assert first.status_code == 200
    assert first.json()["user"]["id"] != local_id
    assert first.json()["user"]["email"] == f"os-user-{SUBJECT}@opentin.ca"
    assert first.headers["cache-control"] == "private, no-store"
    assert "set-cookie" not in first.headers
    second = os_client.get("/api/auth/me", headers={"X-OpenTin-Identity": assertion(name="Updated Name", username="renamed@opentin.ca")})
    assert second.json()["user"]["id"] == first.json()["user"]["id"]
    assert second.json()["user"]["display_name"] == "Updated Name"
    with Session(os_client.test_engine) as db:
        assert db.scalar(select(func.count(OSIdentity.subject))) == 1
        assert db.scalar(select(func.count(User.id))) == 2
        assert db.get(User, local_id).display_name == "Local Owner"


@pytest.mark.parametrize("overrides", [
    {"iat": 1, "exp": 16},
    {"exp": lambda now: now},
    {"iat": lambda now: now + 10, "exp": lambda now: now + 25},
    {"exp": lambda now: now + 100},
    {"exp": lambda now: now - 1},
    {"iat": True},
    {"iat": "now"},
    {"aud": "minute-book"},
    {"method": "POST"},
    {"path": "/api/items"},
    {"sub": "admin@opentin.ca"},
    {"role": "cashier"},
    {"role": "warehouse"},
    {"role": "bookkeeper"},
    {"role": ["owner"]},
    {"username": ""},
    {"name": ""},
])
def test_shared_identity_rejects_expired_forged_or_unbound_claims(os_client, overrides):
    response = os_client.get("/api/auth/me", headers={"X-OpenTin-Identity": assertion(**overrides)})
    assert response.status_code == 401
    with Session(os_client.test_engine) as db:
        assert db.scalar(select(func.count(OSIdentity.subject))) == 0


@pytest.mark.parametrize("header", ["", "not-a-token", "a.b", "e30." + "0" * 64, "a" * 5000])
def test_shared_identity_never_accepts_unsigned_headers(os_client, header):
    assert os_client.get("/api/items", headers={"X-OpenTin-Identity": header}).status_code == 401


def test_valid_local_cookie_and_auth_bypass_are_ignored_in_shared_mode(os_client):
    with Session(os_client.test_engine) as db:
        local = User(email="local@opentin.ca", display_name="Local", password_hash="local-only")
        db.add(local)
        db.flush()
        _, token = create_session(db, local, os_client.test_settings)
        db.commit()
    os_client.cookies.set(os_client.test_settings.auth_cookie_name, token)
    assert os_client.get("/api/auth/me").status_code == 401
    assert os_client.get("/api/items").status_code == 401
    assert os_client.post("/api/items", json={"SKU": "MUST-NOT-CREATE"}, headers={"Origin": "http://127.0.0.1:5173"}).status_code == 403


def test_shared_account_entrypoints_require_os_and_local_logout_cannot_claim_success(os_client):
    assert os_client.post("/api/auth/login", json={}).status_code == 409
    assert os_client.post("/api/auth/register", json={}).status_code == 409
    response = os_client.post("/api/auth/logout", headers={"X-OpenTin-Identity": assertion("/api/auth/logout", "POST")})
    assert response.status_code == 409
    assert "set-cookie" not in response.headers


def test_shared_mutation_requires_assertion_but_not_local_cookie_csrf(os_client):
    response = os_client.post("/api/items", json={"SKU": "OS-ITEM"}, headers={"X-OpenTin-Identity": assertion("/api/items", "POST")})
    assert response.status_code == 201, response.text
    assert os_client.get("/api/items", headers={"X-OpenTin-Identity": assertion("/api/items")}).json()["total"] == 1
    assert os_client.post("/api/items", json={"SKU": "OS-FORGED"}, headers={"X-OpenTin-Identity": assertion("/api/items", "GET")}).status_code == 403


def test_shared_actor_is_real_os_username_and_query_does_not_change_binding(os_client):
    response = os_client.get("/api/test-actor?page=1", headers={"X-OpenTin-Identity": assertion("/api/test-actor")})
    assert response.json() == {"actor": "admin@opentin.ca"}


def test_disabling_mapped_inventory_user_still_revokes_access(os_client):
    response = os_client.get("/api/auth/me", headers={"X-OpenTin-Identity": assertion()})
    with Session(os_client.test_engine) as db:
        db.get(User, response.json()["user"]["id"]).active = False
        db.commit()
    assert os_client.get("/api/auth/me", headers={"X-OpenTin-Identity": assertion()}).status_code == 403


def test_shared_mode_fails_startup_without_internal_secret(monkeypatch):
    monkeypatch.setattr("app.main.get_settings", lambda: Settings(_env_file=None, opentin_os_mode=True))
    with pytest.raises(RuntimeError, match="OPENTIN_OS_INTERNAL_SECRET"):
        create_app()


def test_private_health_does_not_need_staff_assertion(os_client):
    assert os_client.get("/health").json() == {"status": "ok", "service": "opentin-inventory"}


def test_shared_oauth_url_includes_inventory_prefix_and_requires_os_session(os_client, monkeypatch):
    path = "/api/reports/google-sheets/configuration"
    monkeypatch.setattr("app.api.routes.reports.get_settings", lambda: os_client.test_settings)
    response = os_client.get(f"https://os.opentin.ca{path}", headers={"X-OpenTin-Identity": assertion(path)})
    assert response.status_code == 200
    assert response.json()["oauth_redirect_uri"] == "https://os.opentin.ca/inventory/api/reports/google-sheets/oauth/callback"
    callback = "/api/reports/google-sheets/oauth/callback"
    assert os_client.get(callback + "?code=fake&state=fake", follow_redirects=False).status_code == 401


def test_shared_order_webhook_retains_signature_auth_and_exact_route_exception(os_client, monkeypatch):
    from tests.test_woocommerce_webhook_api import signed_delivery, webhook_settings
    from tests.test_woocommerce_order_sync_api import woo_order

    path = "/api/integrations/woocommerce/webhooks/orders"
    settings = os_client.test_settings.model_copy(update={"woocommerce_webhook_enabled": False})
    monkeypatch.setattr("app.api.routes.woocommerce.get_settings", lambda: settings)
    assert os_client.post(path, json={}).status_code == 503
    settings = webhook_settings(opentin_os_mode=True, opentin_os_integrations_enabled=True)
    assert os_client.post(path, json={}).status_code == 401
    raw, headers = signed_delivery(woo_order(id=9051, number="9051"))
    bad = {**headers, "X-WC-Webhook-Signature": "invalid"}
    assert os_client.post(path, content=raw, headers=bad).status_code == 401
    assert os_client.get(path).status_code == 401
    assert os_client.post(path + "/", content=raw, headers=headers).status_code == 403
    assert os_client.post(path.replace("orders", "events"), content=raw, headers=headers).status_code == 403
    valid = os_client.post(path, content=raw, headers=headers)
    assert valid.status_code == 200, valid.text
    assert valid.json()["created_order"] is True

def test_shared_me_exposes_signed_inventory_capabilities(os_client):
    caps = inventory_capabilities(inventoryAdmin=False)
    response = os_client.get("/api/auth/me", headers={"X-OpenTin-Identity": assertion(role="staff", inventoryCapabilities=caps)})
    assert response.status_code == 200
    assert response.json()["inventoryCapabilitiesVersion"] == 1
    assert response.json()["inventoryCapabilities"] == caps


@pytest.mark.parametrize("overrides", [
    {"inventoryCapabilities": None},
    {"inventoryCapabilities": {}},
    {"inventoryCapabilities": {**inventory_capabilities(), "financeRead": True}},
    {"inventoryCapabilities": {key: value for key, value in inventory_capabilities().items() if key != "inventoryExport"}},
    *[{"inventoryCapabilities": inventory_capabilities(inventoryRead=value)} for value in [0, 1, "true", None, [], {}]],
    *[{"inventoryCapabilitiesVersion": version} for version in [None, 0, 2, True, "1", 1.0]],
])
def test_shared_identity_rejects_invalid_capability_vocabulary_types_and_versions(os_client, overrides):
    response = os_client.get("/api/auth/me", headers={"X-OpenTin-Identity": assertion(**overrides)})
    assert response.status_code == 401
    with Session(os_client.test_engine) as db:
        assert db.scalar(select(func.count(OSIdentity.subject))) == 0


@pytest.mark.parametrize("key", ["inventoryCapabilities", "inventoryCapabilitiesVersion"])
def test_shared_identity_requires_every_capability_claim(os_client, key):
    assert os_client.get("/api/auth/me", headers={"X-OpenTin-Identity": assertion(omit=(key,))}).status_code == 401
