"""Future/direct routes must retain the real policy and active-user chain."""
from fastapi import APIRouter, Depends, Request
from fastapi.routing import APIRoute
import pytest
from sqlalchemy.orm import Session

from app.models import User
from app.api.route import InventoryAPIRoute
from app.services.auth import require_authenticated_user
from app.services.route_policy import authorize_inventory_route
from tests.test_os_auth import assertion, inventory_capabilities, os_client


def signed(path, method="GET", **claims):
    return {"X-OpenTin-Identity": assertion(path, method, **claims)}


def direct_route(os_client, path, handler, *, methods=None, dependencies=(), provider=True, route_class=InventoryAPIRoute):
    return route_class(path, handler, methods=methods or ["GET"], dependencies=list(dependencies), dependency_overrides_provider=os_client.app if provider else None)


def protected_route(os_client, path, handler, *, methods=None):
    return direct_route(os_client, path, handler, methods=methods, dependencies=[Depends(authorize_inventory_route), Depends(require_authenticated_user)], route_class=InventoryAPIRoute)


def insert_last_route_first(app):
    app.router.routes.insert(0, app.router.routes.pop())
    return app.router.routes[0]


def test_direct_unlisted_route_denies_owner_before_handler(os_client):
    path = "/api/future-direct-unlisted"
    calls = []
    inserted = direct_route(os_client, path, lambda: calls.append(True) or {"exposed": True})
    os_client.app.router.routes.insert(0, inserted)
    response = os_client.get(path, headers=signed(path))
    assert response.status_code == 403, response.text
    assert calls == []


@pytest.mark.parametrize("admin", [False, True])
def test_direct_known_admin_template_without_chain_denies_before_handler(os_client, admin):
    path = "/api/items/17001/woocommerce-draft"
    calls = []
    inserted = direct_route(os_client, "/api/items/{item_id}/woocommerce-draft", lambda item_id: calls.append(item_id) or {"exposed": True}, methods=["POST"])
    os_client.app.router.routes.insert(0, inserted)
    response = os_client.post(path, headers=signed(path, "POST", role="owner" if admin else "staff", inventoryCapabilities=inventory_capabilities(inventoryAdmin=admin)))
    assert response.status_code == 403, response.text
    assert calls == []


@pytest.mark.parametrize("disabled", [False, True])
def test_policy_only_domain_route_cannot_omit_active_identity_guard(os_client, disabled):
    if disabled:
        me = os_client.get("/api/auth/me", headers=signed("/api/auth/me"))
        assert me.status_code == 200
        with Session(os_client.test_engine) as db:
            db.get(User, me.json()["user"]["id"]).active = False
            db.commit()
    calls = []
    inserted = direct_route(os_client, "/api/items", lambda: calls.append(True) or {"exposed": True}, dependencies=[Depends(authorize_inventory_route)])
    os_client.app.router.routes.insert(0, inserted)
    response = os_client.get("/api/items", headers=signed("/api/items"))
    assert response.status_code == 403, response.text
    assert calls == []


def test_user_dependency_alone_cannot_omit_policy_guard(os_client):
    calls = []
    inserted = direct_route(os_client, "/api/items", lambda: calls.append(True) or {"exposed": True}, dependencies=[Depends(require_authenticated_user)])
    os_client.app.router.routes.insert(0, inserted)
    response = os_client.get("/api/items", headers=signed("/api/items"))
    assert response.status_code == 403, response.text
    assert calls == []


@pytest.mark.parametrize("unprotected_first", [False, True])
def test_guard_checks_actual_selected_normal_or_direct_overlap(os_client, unprotected_first):
    calls = []
    path = "/api/items"

    @os_client.app.get(path, dependencies=[Depends(require_authenticated_user)])
    def guarded(request: Request):
        calls.append("guarded")
        return {"selected_guarded": request.scope["route"] is normal}

    normal = insert_last_route_first(os_client.app)
    raw = direct_route(os_client, path, lambda: calls.append("raw") or {"exposed": True})
    os_client.app.router.routes.insert(0 if unprotected_first else 1, raw)
    response = os_client.get(path, headers=signed(path))
    if unprotected_first:
        assert response.status_code == 403, response.text
        assert calls == []
    else:
        assert response.status_code == 200, response.text
        assert response.json() == {"selected_guarded": True}
        assert calls == ["guarded"]


def test_earlier_partial_match_cannot_displace_selected_guarded_route(os_client):
    calls = []
    path = "/api/items"

    @os_client.app.get(path, dependencies=[Depends(require_authenticated_user)])
    def guarded(request: Request):
        calls.append("guarded")
        return {"selected_guarded": request.scope["route"] is normal}

    normal = insert_last_route_first(os_client.app)
    partial = direct_route(os_client, path, lambda: calls.append("partial") or {"exposed": True}, methods=["POST"])
    os_client.app.router.routes.insert(0, partial)
    response = os_client.get(path, headers=signed(path))
    assert response.status_code == 200, response.text
    assert response.json() == {"selected_guarded": True}
    assert calls == ["guarded"]


def test_explicit_direct_chain_keeps_capabilities_and_disabled_user_checks(os_client):
    calls = []

    def guarded(request: Request):
        calls.append(True)
        return {"selected_direct": request.scope["route"] is inserted, "user_id": request.state.user.id}

    inserted = protected_route(os_client, "/api/items", guarded)
    os_client.app.router.routes.insert(0, inserted)
    response = os_client.get("/api/items", headers=signed("/api/items"))
    assert response.status_code == 200, response.text
    assert response.json()["selected_direct"] is True
    with Session(os_client.test_engine) as db:
        db.get(User, response.json()["user_id"]).active = False
        db.commit()
    assert os_client.get("/api/items", headers=signed("/api/items")).status_code == 403
    assert calls == [True]


def test_direct_full_chain_still_requires_known_policy_and_capabilities(os_client):
    calls = []
    for template, path, method in [
        ("/api/future-guarded-unlisted", "/api/future-guarded-unlisted", "GET"),
        ("/api/items/{item_id}/woocommerce-draft", "/api/items/17001/woocommerce-draft", "POST"),
    ]:
        inserted = protected_route(os_client, template, lambda: calls.append(True) or {"exposed": True}, methods=[method])
        os_client.app.router.routes.insert(0, inserted)
        response = os_client.request(method, path, headers=signed(path, method, inventoryCapabilities=inventory_capabilities(inventoryAdmin=False)))
        assert response.status_code == 403, response.text
    assert calls == []


def test_effective_chain_supports_nested_multiple_dynamic_includes(os_client, monkeypatch):
    from app.services import route_policy
    calls = []
    router = APIRouter(route_class=InventoryAPIRoute)

    @router.get("/items/{item_id}")
    def guarded(item_id: int, request: Request):
        calls.append(item_id)
        return {"template": request.state.inventory_route_template, "user_id": request.state.user.id}

    nested = APIRouter()
    nested.include_router(router, prefix="/{warehouse}/nested", dependencies=[Depends(require_authenticated_user)])
    policies = dict(route_policy.ROUTE_POLICIES)
    for prefix, capability in [("catalog", "inventoryCatalogWrite"), ("stock", "inventoryStockWrite")]:
        os_client.app.include_router(nested, prefix=f"/{prefix}/{{company}}")
        insert_last_route_first(os_client.app)
        policies[("GET", f"/{prefix}/{{company}}/{{warehouse}}/nested/items/{{item_id}}")] = route_policy.RoutePolicy((capability,), route_policy.OutputProfile.CATALOG)
    monkeypatch.setattr(route_policy, "ROUTE_POLICIES", policies)
    for prefix, expected in [("catalog", 403), ("stock", 200)]:
        path = f"/{prefix}/invented/warehouse/nested/items/17"
        response = os_client.get(path, headers=signed(path, inventoryCapabilities=inventory_capabilities(inventoryCatalogWrite=False)))
        assert response.status_code == expected, response.text
        if expected == 200:
            assert response.json()["template"] == f"/{prefix}/{{company}}/{{warehouse}}/nested/items/{{item_id}}"
    assert calls == [17]


def test_dependency_guard_keeps_same_original_ambiguity_fail_closed(os_client, monkeypatch):
    from app.services import route_policy
    calls = []
    router = APIRouter(route_class=InventoryAPIRoute, dependencies=[Depends(require_authenticated_user)])
    router.get("/items/{item_id}")(lambda: calls.append(True) or {"exposed": True})
    for _ in range(2):
        os_client.app.include_router(router, prefix="/ambiguous")
        insert_last_route_first(os_client.app)
    monkeypatch.setattr(route_policy, "ROUTE_POLICIES", {**route_policy.ROUTE_POLICIES, ("GET", "/ambiguous/items/{item_id}"): route_policy.RoutePolicy(("inventoryRead",), route_policy.OutputProfile.CATALOG)})
    path = "/ambiguous/items/17"
    assert os_client.get(path, headers=signed(path)).status_code == 403
    assert calls == []


def test_direct_me_template_cannot_borrow_native_manual_authentication(os_client):
    calls = []
    route = direct_route(os_client, "/api/auth/me", lambda: calls.append(True) or {"exposed": True}, dependencies=[Depends(authorize_inventory_route)])
    os_client.app.router.routes.insert(0, route)
    response = os_client.get("/api/auth/me", headers=signed("/api/auth/me"))
    assert response.status_code == 403, response.text
    assert calls == []


def test_direct_webhook_shadow_cannot_borrow_native_signature_exception(os_client):
    calls = []
    path = "/api/integrations/woocommerce/webhooks/orders"
    route = protected_route(os_client, path, lambda: calls.append(True) or {"exposed": True}, methods=["POST"])
    os_client.app.router.routes.insert(0, route)
    response = os_client.post(path, json={})
    assert response.status_code == 403, response.text
    assert calls == []


@pytest.mark.parametrize("path", ["/health", "/ready"])
def test_direct_public_boundary_shadow_cannot_borrow_native_exception(os_client, path):
    calls = []
    route = direct_route(os_client, path, lambda: calls.append(True) or {"exposed": True}, dependencies=[Depends(authorize_inventory_route)])
    os_client.app.router.routes.insert(0, route)
    response = os_client.get(path)
    assert response.status_code == 403, response.text
    assert calls == []


def test_native_boundary_binding_rejects_duplicate_registered_keys(os_client):
    from app.services.route_policy import bind_inventory_native_boundaries
    os_client.app.router.routes.insert(0, protected_route(os_client, "/health", lambda: {"duplicate": True}))
    with pytest.raises(RuntimeError, match="Duplicate Inventory native boundary"):
        bind_inventory_native_boundaries(os_client.app)


def test_native_me_uses_one_identity_lookup_and_preserves_deactivation(os_client, monkeypatch):
    from app.services import auth
    original = auth.user_for_gateway_identity
    calls = []

    def counted_lookup(db, claims):
        calls.append(claims["sub"])
        return original(db, claims)

    monkeypatch.setattr(auth, "user_for_gateway_identity", counted_lookup)
    response = os_client.get("/api/auth/me", headers=signed("/api/auth/me"))
    assert response.status_code == 200, response.text
    assert len(calls) == 1
    with Session(os_client.test_engine) as db:
        db.get(User, response.json()["user"]["id"]).active = False
        db.commit()
    assert os_client.get("/api/auth/me", headers=signed("/api/auth/me")).status_code == 403
    assert len(calls) == 2


@pytest.mark.parametrize("path", ["/api/items", "/api/future-partial-then-full"])
def test_earlier_partial_match_never_excuses_missing_full_route_chain(os_client, path):
    calls = []
    unguarded = direct_route(os_client, path, lambda: calls.append("full") or {"exposed": True})
    partial = direct_route(os_client, path, lambda: calls.append("partial") or {"exposed": True}, methods=["POST"])
    os_client.app.router.routes.insert(0, unguarded)
    os_client.app.router.routes.insert(0, partial)
    response = os_client.get(path, headers=signed(path))
    assert response.status_code == 403, response.text
    assert calls == []


def test_unlisted_partial_route_cannot_open_unknown_mount_handler(os_client):
    from fastapi.responses import JSONResponse
    from starlette.routing import Mount
    calls = []

    async def mounted(scope, receive, send):
        calls.append(True)
        await JSONResponse({"exposed": True})(scope, receive, send)

    path = "/future-mounted/exposed"
    os_client.app.router.routes.insert(0, Mount("/future-mounted", app=mounted))
    os_client.app.router.routes.insert(0, direct_route(os_client, path, lambda: {}, methods=["POST"]))
    response = os_client.get(path, headers=signed(path))
    assert response.status_code == 403, response.text
    assert calls == []


@pytest.mark.parametrize("path", ["/api/items", "/api/future-plain-route"])
@pytest.mark.parametrize("earlier_partial", [False, True])
def test_plain_route_cannot_borrow_api_policy_or_partial_fallback(os_client, path, earlier_partial):
    from fastapi.responses import JSONResponse
    from starlette.routing import Route
    calls = []

    async def plain(request):
        calls.append(True)
        return JSONResponse({"exposed": True})

    os_client.app.router.routes.insert(0, Route(path, endpoint=plain, methods=["GET"]))
    if earlier_partial:
        os_client.app.router.routes.insert(0, direct_route(os_client, path, lambda: {}, methods=["POST"]))
    response = os_client.get(path, headers=signed(path))
    assert response.status_code == 403, response.text
    assert calls == []


def test_foreign_dependency_provider_cannot_substitute_the_required_guards(os_client):
    from types import SimpleNamespace
    calls = []
    provider = SimpleNamespace(dependency_overrides={authorize_inventory_route: lambda: None, require_authenticated_user: lambda: None})
    route = InventoryAPIRoute("/api/items", lambda: calls.append(True) or {"exposed": True}, methods=["GET"], dependencies=[Depends(authorize_inventory_route), Depends(require_authenticated_user)], dependency_overrides_provider=provider)
    os_client.app.router.routes.insert(0, route)
    response = os_client.get("/api/items", headers=signed("/api/items"))
    assert response.status_code == 403, response.text
    assert calls == []


def test_direct_api_route_cannot_replace_native_documentation_handler(os_client):
    calls = []
    os_client.app.router.routes.insert(0, protected_route(os_client, "/docs", lambda: calls.append(True) or {"exposed": True}))
    response = os_client.get("/docs", headers=signed("/docs"))
    assert response.status_code == 403, response.text
    assert calls == []


@pytest.mark.parametrize("annotated", [False, True])
@pytest.mark.parametrize("outer_guards", [False, True])
def test_endpoint_injection_requires_explicit_outer_guards(os_client, annotated, outer_guards):
    from typing import Annotated
    calls = []

    def default_handler(request: Request, policy=Depends(authorize_inventory_route), user=Depends(require_authenticated_user)):
        calls.append(user.id)
        return {"user_id": user.id, "template": request.state.inventory_route_template}

    def annotated_handler(request: Request, policy: Annotated[None, Depends(authorize_inventory_route)], user: Annotated[User, Depends(require_authenticated_user)]):
        calls.append(user.id)
        return {"user_id": user.id, "template": request.state.inventory_route_template}

    dependencies = [Depends(authorize_inventory_route), Depends(require_authenticated_user)] if outer_guards else []
    route = direct_route(os_client, "/api/items", annotated_handler if annotated else default_handler, dependencies=dependencies)
    os_client.app.router.routes.insert(0, route)
    response = os_client.get("/api/items", headers=signed("/api/items"))
    assert response.status_code == (200 if outer_guards else 403), response.text
    if outer_guards:
        assert response.json()["template"] == "/api/items"
        assert calls == [response.json()["user_id"]]
    else:
        assert calls == []


def test_native_binding_map_is_immutable_and_has_exact_native_keys(os_client):
    bindings = os_client.app.state.inventory_native_boundaries
    assert len(bindings) == 21
    assert {key for key in bindings if key[1].startswith('/_services/')} == {
        ('GET', '/_services/inventory/v1/readiness'),
        *{('POST', '/_services/inventory/v1/' + tail) for tail in (
            'catalogue', 'reservations', 'attachments', 'releases',
            'website-reservations', 'checkout-status', 'handoffs')},
    }
    assert ("GET", "/health") in bindings
    assert ("POST", "/api/integrations/woocommerce/webhooks/orders") in bindings
    assert ("HEAD", "/docs") in bindings
    with pytest.raises(TypeError):
        bindings[("GET", "/future")] = lambda: {}


def test_method_miss_cannot_select_an_untrusted_mount(os_client):
    from fastapi.responses import JSONResponse
    from starlette.routing import Mount
    calls = []

    async def mounted(scope, receive, send):
        calls.append(True)
        await JSONResponse({"exposed": True})(scope, receive, send)

    path = "/api/items"
    os_client.app.router.routes.insert(0, Mount("/api", app=mounted))
    os_client.app.router.routes.insert(0, protected_route(os_client, path, lambda: {}))
    response = os_client.head(path, headers=signed(path, "HEAD"))
    assert response.status_code == 403
    assert calls == []


@pytest.mark.parametrize("nested_guard", ["policy", "user"])
def test_nested_guard_is_not_an_explicit_outer_registration_guard(os_client, nested_guard):
    calls = []

    def policy_wrapper(value=Depends(authorize_inventory_route)):
        return value

    def user_wrapper(value=Depends(require_authenticated_user)):
        return value

    dependencies = [Depends(policy_wrapper if nested_guard == "policy" else authorize_inventory_route),
                    Depends(user_wrapper if nested_guard == "user" else require_authenticated_user)]
    route = direct_route(os_client, "/api/items", lambda: calls.append(True) or {"entered": True}, dependencies=dependencies)
    os_client.app.router.routes.insert(0, route)
    response = os_client.get("/api/items", headers=signed("/api/items"))
    assert response.status_code == 403, response.text
    assert calls == []


def test_every_current_api_context_explicitly_declares_its_required_outer_guards():
    from fastapi.routing import iter_route_contexts
    from app.main import create_app
    from app.services.route_policy import ROUTE_POLICIES
    contexts = [context for context in iter_route_contexts(create_app().routes) if isinstance(context.original_route, APIRoute)]
    assert len(contexts) == 300
    for context in contexts:
        for method in context.methods:
            policy = ROUTE_POLICIES[(method, context.path)]
            assert any(dependency.dependency is authorize_inventory_route for dependency in context.dependencies), context.path
            if policy.boundary in {"browser", "webhook"}:
                assert any(dependency.dependency is require_authenticated_user for dependency in context.dependencies), context.path


@pytest.mark.parametrize("path,method,expected", [
    ("/api/auth/me", "GET", 200),
    ("/api/auth/logout", "POST", 409),
    ("/ready/details", "GET", 200),
])
def test_native_outer_and_parameter_guards_share_one_lookup(os_client, monkeypatch, path, method, expected):
    from app.services import auth
    from app.schemas.health import ReadinessResponse
    original = auth.user_for_gateway_identity
    calls = []

    def counted_lookup(db, claims):
        calls.append(claims["sub"])
        return original(db, claims)

    monkeypatch.setattr(auth, "user_for_gateway_identity", counted_lookup)
    monkeypatch.setattr("app.api.routes.health.readiness_details_response", lambda db: ReadinessResponse(status="ready", service="opentin-inventory", environment="test", checks=[]))
    response = os_client.request(method, path, headers=signed(path, method))
    assert response.status_code == expected, response.text
    assert len(calls) == 1
    assert "set-cookie" not in response.headers
    if path == "/api/auth/me":
        assert response.headers["cache-control"] == "private, no-store"
        assert "x-csrf-token" not in response.headers
        user_id = response.json()["user"]["id"]
    else:
        with Session(os_client.test_engine) as db:
            user_id = db.query(User).one().id
    with Session(os_client.test_engine) as db:
        db.get(User, user_id).active = False
        db.commit()
    assert os_client.request(method, path, headers=signed(path, method)).status_code == 403
    assert len(calls) == 2
