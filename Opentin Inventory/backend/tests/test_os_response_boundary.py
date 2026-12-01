"""Response privacy uses invented identities and disposable SQLite only."""
from dataclasses import replace
import json

from fastapi import APIRouter, BackgroundTasks, Depends, FastAPI, HTTPException, Request, Response
from fastapi.routing import APIRoute, iter_route_contexts
from fastapi.responses import JSONResponse, RedirectResponse, StreamingResponse
from fastapi.testclient import TestClient
import pytest
from pydantic import BaseModel, Field
from starlette.background import BackgroundTask

from app.core.config import Settings, get_settings
from app.main import create_app
from app.services.auth import require_authenticated_user
from app.services.route_policy import authorize_inventory_route
from tests.test_os_auth import assertion, inventory_capabilities, os_client


def signed(path, method="GET", **caps):
    return {"X-OpenTin-Identity": assertion(path, method, inventoryCapabilities=inventory_capabilities(**caps))}


def test_missing_restricted_mutation_contract_denies_before_endpoint(os_client, monkeypatch):
    from app.api.routes import items
    from app.services import route_policy
    key = ("POST", "/api/items")
    monkeypatch.setitem(route_policy.ROUTE_POLICIES, key, replace(route_policy.ROUTE_POLICIES[key], restricted_tree=None))
    calls = []
    original = items.apply_item_payload
    def entered(*args, **kwargs):
        calls.append(True)
        return original(*args, **kwargs)
    monkeypatch.setattr(items, "apply_item_payload", entered)
    response = os_client.post("/api/items", json={"SKU": "B1-RESTRICTED"}, headers=signed("/api/items", "POST", inventoryFinanceRead=False))
    assert response.status_code == 403, response.text
    assert calls == []


def test_known_policy_full_auth_chain_plain_route_cannot_skip_response_boundary(os_client):
    calls = []
    route = APIRoute("/api/items", lambda: calls.append(True) or {"Unit Cost": 9182.73},
                     dependencies=[Depends(authorize_inventory_route), Depends(require_authenticated_user)],
                     dependency_overrides_provider=os_client.app)
    os_client.app.router.routes.insert(0, route)
    response = os_client.get("/api/items", headers=signed("/api/items"))
    assert response.status_code == 403, response.text
    assert calls == []


def test_every_original_api_route_has_response_boundary():
    routes = [context.original_route for context in iter_route_contexts(create_app().routes)
              if isinstance(context.original_route, APIRoute)]
    assert routes
    assert all(type(route) is not APIRoute for route in routes)
    assert len({type(route) for route in routes}) == 1


def test_all_os_success_and_early_failure_responses_are_private(os_client):
    for path, headers in [("/api/auth/me", signed("/api/auth/me")), ("/api/items", {}),
                          ("/api/missing", signed("/api/missing"))]:
        response = os_client.get(path, headers=headers)
        assert response.headers.get("cache-control") == "private, no-store", response.text


def synthetic_boundary(monkeypatch, endpoint, *, tree=None, error_tree=None, response_model=None, methods=("GET",), dependency=None, profile=None, output_kind=None):
    from app.api.route import InventoryAPIRoute
    from app.services import route_policy as policy
    from app.services.response_contracts import AllowedFields, OutputKind
    settings = Settings(_env_file=None, app_env="test", opentin_os_mode=True, opentin_os_internal_secret="test-os-internal-secret-at-least-32-bytes")
    app = FastAPI(dependencies=[Depends(policy.authorize_inventory_route)] + ([Depends(dependency)] if dependency else []))
    app.state.inventory_route_class = InventoryAPIRoute
    app.state.inventory_os_mode = True
    app.dependency_overrides[get_settings] = lambda: settings
    router = APIRouter(route_class=InventoryAPIRoute)
    router.add_api_route("/items/{item_id}", endpoint, methods=list(methods), response_model=response_model)
    nested = APIRouter(); nested.include_router(router, prefix="/nested")
    policies = {}
    for prefix in ("/first", "/second"):
        app.include_router(nested, prefix=prefix)
        for method in methods:
            policies[(method, prefix + "/nested/items/{item_id}")] = policy.RoutePolicy(
                ("inventoryRead",), profile or policy.OutputProfile.CATALOG,
                output_kind=output_kind or OutputKind.JSON,
                restricted_tree=tree or AllowedFields({"public": float}), error_tree=error_tree)
    monkeypatch.setattr(policy, "ROUTE_POLICIES", policies)
    return TestClient(app)


def test_lazy_nested_multiple_includes_project_serialized_aliases_once_and_keep_shared_values(monkeypatch):
    from app.api import route
    from app.services.response_contracts import AllowedFields, ListOf
    class Row(BaseModel):
        public: float = Field(serialization_alias="Sales Price")
        cost: float = Field(serialization_alias="Unit Cost")
        nested: list[dict]
    shared = {"public": 17.45, "cost": 9182.73, "nested": [{"quantity": 4, "cost": 8091.62}]}
    calls, backgrounds = [], []
    projections = []
    original_projection = route.project_tree
    def counted_projection(value, tree):
        projections.append(True)
        return original_projection(value, tree)
    monkeypatch.setattr(route, "project_tree", counted_projection)
    def endpoint(item_id: int, response: Response, background_tasks: BackgroundTasks):
        calls.append(item_id)
        response.status_code = 202
        response.headers.update({"X-Security-Proof": "kept", "ETag": "secret-body-validator", "Digest": "secret-body-digest"})
        background_tasks.add_task(lambda: backgrounds.append(True))
        return shared
    tree = AllowedFields({"Sales Price": float, "nested": ListOf(AllowedFields({"quantity": int}))})
    client = synthetic_boundary(monkeypatch, endpoint, tree=tree, response_model=Row)
    for prefix in ("first", "second"):
        path = f"/{prefix}/nested/items/17"
        result = client.get(path, headers=signed(path, inventoryFinanceRead=False))
        assert result.status_code == 202, result.text
        assert result.json() == {"Sales Price": 17.45, "nested": [{"quantity": 4}]}
        assert result.headers["x-security-proof"] == "kept"
        assert int(result.headers["content-length"]) == len(result.content)
        assert "etag" not in result.headers and "digest" not in result.headers
        assert result.headers["cache-control"] == "private, no-store"
    assert calls == [17, 17]
    assert backgrounds == [True, True]
    assert projections == [True, True]
    assert shared == {"public": 17.45, "cost": 9182.73, "nested": [{"quantity": 4, "cost": 8091.62}]}


def test_finance_buffered_bytes_headers_background_and_error_values_are_ordinary(monkeypatch):
    done = []
    raw = b'{ "public":17.45, "Unit Cost":9182.73, "nested":{"cost":8091.62} }'
    def endpoint(item_id: int):
        if item_id == 2:
            raise HTTPException(409, detail={"cost": 9182.73}, headers={"X-Security-Proof": "error-kept"})
        return Response(raw, status_code=202, media_type="application/json", headers={"ETag": "original", "X-Security-Proof": "kept"}, background=BackgroundTask(lambda: done.append(True)))
    client = synthetic_boundary(monkeypatch, endpoint)
    path = "/first/nested/items/1"
    result = client.get(path, headers=signed(path))
    assert result.content == raw
    assert result.status_code == 202 and result.headers["etag"] == "original"
    assert result.headers["cache-control"] == "private, no-store"
    assert done == [True]
    path = "/second/nested/items/2"
    result = client.get(path, headers=signed(path))
    assert result.json() == {"detail": {"cost": 9182.73}}
    assert result.status_code == 409 and result.headers["x-security-proof"] == "error-kept"
    assert result.headers["cache-control"] == "private, no-store"


@pytest.mark.parametrize("origin", ["endpoint", "application-dependency", "returned-error"])
def test_restricted_structured_errors_use_exact_typed_tree(monkeypatch, origin):
    from app.services.response_contracts import AllowedFields, ListOf
    preview = {"can_commit": False, "lines": [{"quantity": 4, "unit_cost": 9182.73}], "private": 8091.62}
    def dependency():
        if origin == "application-dependency":
            raise HTTPException(409, detail=preview, headers={"X-Security-Proof": "kept"})
    def endpoint(item_id: int):
        if origin == "returned-error":
            return JSONResponse({"detail": preview}, status_code=409, headers={"X-Security-Proof": "kept"})
        raise HTTPException(409, detail=preview, headers={"X-Security-Proof": "kept"})
    tree = AllowedFields({"detail": AllowedFields({"can_commit": bool, "lines": ListOf(AllowedFields({"quantity": int}))})})
    client = synthetic_boundary(monkeypatch, endpoint, dependency=dependency, error_tree=tree)
    path = "/first/nested/items/1"
    result = client.get(path, headers=signed(path, inventoryFinanceRead=False))
    assert result.status_code == 409
    assert result.json() == {"detail": {"can_commit": False, "lines": [{"quantity": 4}]}}
    assert result.headers["x-security-proof"] == "kept"
    assert result.headers["cache-control"] == "private, no-store"
    assert preview["lines"][0]["unit_cost"] == 9182.73


def test_unknown_errors_and_validation_never_copy_input_context_or_financial_prose(monkeypatch):
    def endpoint(item_id: int):
        raise HTTPException(409, detail={"unexpected": {"cost": 9182.73}, "message": "old cost 8091.62"})
    client = synthetic_boundary(monkeypatch, endpoint)
    for suffix, status in [("1", 409), ("private-9182.73", 422)]:
        path = "/first/nested/items/" + suffix
        result = client.get(path, headers=signed(path, inventoryFinanceRead=False))
        assert result.status_code == status
        assert "9182.73" not in result.text and "8091.62" not in result.text
        assert "input" not in result.text and "ctx" not in result.text
        assert result.headers["cache-control"] == "private, no-store"


@pytest.mark.parametrize("kind", ["stream", "file", "redirect", "text", "missing-buffer", "bad-nested-type", "bad-json"])
def test_declared_json_rejects_nonbuffered_or_wrong_shapes_without_consuming_iterators(monkeypatch, tmp_path, kind):
    from fastapi.responses import FileResponse
    advanced = []
    def chunks():
        advanced.append(True)
        yield b'{"public":17.45,"cost":9182.73}'
    def endpoint(item_id: int):
        if kind == "stream": return StreamingResponse(chunks(), media_type="application/json")
        if kind == "file":
            path = tmp_path / "fixture.json"; path.write_text('{"cost":9182.73}')
            return FileResponse(path, media_type="application/json")
        if kind == "redirect": return RedirectResponse("/secret-9182.73")
        if kind == "text": return Response("9182.73", media_type="text/plain")
        if kind == "missing-buffer":
            result = Response(media_type="application/json"); del result.body; return result
        if kind == "bad-nested-type": return {"public": {"cost": 9182.73}}
        return Response("invalid 9182.73", media_type="application/json")
    client = synthetic_boundary(monkeypatch, endpoint)
    path = "/first/nested/items/1"
    result = client.get(path, headers=signed(path, inventoryFinanceRead=False), follow_redirects=False)
    assert result.status_code == 500
    assert "9182.73" not in result.text and "location" not in result.headers
    assert advanced == []


@pytest.mark.parametrize("field,value", [("output_profile", "unknown"), ("output_kind", "unknown"), ("restricted_tree", None), ("restricted_tree", dict)])
def test_unknown_contracts_deny_before_handler(monkeypatch, field, value):
    from app.services import route_policy
    calls = []
    client = synthetic_boundary(monkeypatch, lambda: calls.append(True) or {"public": 17.45})
    key = ("GET", "/first/nested/items/{item_id}")
    monkeypatch.setitem(route_policy.ROUTE_POLICIES, key, replace(route_policy.ROUTE_POLICIES[key], **{field: value}))
    path = "/first/nested/items/1"
    result = client.get(path, headers=signed(path, inventoryFinanceRead=False))
    assert result.status_code == 403
    assert calls == []


@pytest.mark.parametrize("method,status", [("HEAD", 200), ("GET", 204)])
def test_head_and_no_content_have_deliberate_empty_body(monkeypatch, method, status):
    def endpoint(item_id: int):
        return Response(b'{"public":17.45,"cost":9182.73}', status_code=status, media_type="application/json", headers={"ETag": "private-body", "Digest": "private-body"})
    client = synthetic_boundary(monkeypatch, endpoint, methods=(method,))
    path = "/first/nested/items/1"
    result = client.request(method, path, headers=signed(path, method, inventoryFinanceRead=False))
    assert result.status_code == status
    assert result.content == b""
    assert result.headers["cache-control"] == "private, no-store"
    assert "etag" not in result.headers and "digest" not in result.headers


def test_restricted_own_user_bootstrap_and_native_readiness_remain_available(os_client, monkeypatch):
    from app.schemas.health import ReadinessResponse
    monkeypatch.setattr("app.api.routes.health.readiness_details_response", lambda db: ReadinessResponse(status="ready", service="opentin-inventory", environment="test", checks=[]))
    for path in ("/api/auth/me", "/ready/details"):
        result = os_client.get(path, headers=signed(path, inventoryFinanceRead=False))
        assert result.status_code == 200, result.text
        assert result.headers["cache-control"] == "private, no-store"
        if path.endswith("/me"):
            assert result.json()["inventoryCapabilities"]["inventoryFinanceRead"] is False
            assert set(result.json()["user"]) == {"id", "email", "display_name"}


@pytest.mark.parametrize("guard", [authorize_inventory_route, require_authenticated_user])
def test_overriding_a_guard_cannot_bypass_the_real_app_boundary(os_client, guard):
    from app.api.route import InventoryAPIRoute
    calls = []
    route = InventoryAPIRoute("/api/items", lambda: calls.append(True) or {"safe": True},
        dependencies=[Depends(authorize_inventory_route), Depends(require_authenticated_user)], dependency_overrides_provider=os_client.app)
    os_client.app.router.routes.insert(0, route)
    os_client.app.dependency_overrides[guard] = lambda: None
    result = os_client.get("/api/items", headers=signed("/api/items"))
    assert result.status_code == 403
    assert calls == []


def sensitive_keys(policy):
    finance = {key for key in policy.ROUTE_POLICIES if key[1].startswith(("/api/reports", "/api/business-dashboard", "/api/insights", "/api/import-jobs"))}
    finance |= {("GET", f"/api/items/{{item_id}}/{suffix}") for suffix in (
        "activity", "history", "receipts", "cycle-counts", "adjustments", "transfers",
        "allocations", "picks", "fulfillments", "orders", "stock-movements")}
    finance |= {key for key in policy.ROUTE_POLICIES if key[1].startswith("/api/items/import/") and key[1] != "/api/items/import/schema"}
    finance |= {("POST", f"/api/items/{family}/{action}") for family in ("import", "enrichment") for action in ("preview", "commit")}
    finance |= {("POST", f"/api/receipts/invoice/{{receipt_id}}/reversal/{action}") for action in ("preview", "commit")}
    artifacts = {("GET", path) for path in (
        "/api/items/export", "/api/items/enrichment/export", "/api/items/import/templates/{outcome}",
        "/api/inventory/locations/export", "/api/inventory/export/by-location", "/api/cycle-counts/{cycle_count_id}/export",
        "/api/receipts/{receipt_id}/pdf", "/api/receipts/{receipt_id}/export", "/api/orders/open/export",
        "/api/orders/completed/export", "/api/routes/{route_id}/export", "/api/import-jobs", "/api/import-jobs/{job_id}",
        "/api/import-jobs/{job_id}/source-file", "/api/import-jobs/{job_id}/failed-rows", "/api/import-jobs/{job_id}/changes",
        "/api/reports/jobs/{job_id}", "/api/reports/runs/{run_id}", "/api/reports/runs/{run_id}/csv", "/api/reports/runs/{run_id}/pdf",
        "/api/insights/{dashboard}/export")}
    artifacts |= {("POST", path) for path in ("/api/reports/runs/{report_key}", "/api/reports/jobs/{report_key}",
        "/api/reports/jobs/latest/{report_key}", "/api/reports/runs/{run_id}/google-sheets", "/api/reports/runs/{run_id}/email")}
    stored_woo_suffixes = ("/status", "/orders/fetch-jobs", "/webhooks/events", "/sync-runs", "/sync-runs/{sync_run_id}",
        "/writeback/stock/jobs", "/writeback/stock/jobs/{job_id}", "/writeback/queue", "/writeback/status",
        "/writeback/logs", "/writeback/queue/{queue_id}")
    artifacts |= {("GET", "/api/integrations/woocommerce" + suffix) for suffix in stored_woo_suffixes}
    artifacts |= {("POST", "/api/integrations/woocommerce" + suffix) for suffix in ("/orders/fetch-now", "/orders/history-import", "/writeback/stock/sync")}
    artifacts |= {key for key in policy.ROUTE_POLICIES if key[0] == "POST" and key[1].startswith("/api/integrations/woocommerce/writeback/")
                  and ("/queue" in key[1] or "/stock/jobs/" in key[1] or key[1].startswith("/api/integrations/woocommerce/writeback/{queue_id}"))}
    return finance | artifacts, artifacts


@pytest.mark.parametrize("missing", ["inventoryFinanceRead", "inventoryExport"])
def test_sensitive_capabilities_are_independent_and_deny_before_handler(os_client, monkeypatch, missing):
    import re
    from app.api.route import InventoryAPIRoute
    from app.services import route_policy as policy
    from app.services.response_contracts import AllowedFields
    finance, artifacts = sensitive_keys(policy)
    keys = finance if missing == "inventoryFinanceRead" else artifacts
    assert len([key for key in finance if key[1].startswith("/api/reports")]) == 48
    for method, template in sorted(keys):
        selected = policy.ROUTE_POLICIES[(method, template)]
        assert missing in selected.required_capabilities, (method, template)
        # Make a valid restricted tree available so denial proves the capability,
        # independently of B1's unimplemented-operational-tree safeguard.
        monkeypatch.setitem(policy.ROUTE_POLICIES, (method, template), replace(selected, restricted_tree=AllowedFields({"safe": bool})))
        calls = []
        route = InventoryAPIRoute(template, lambda: calls.append(True) or {"safe": True}, methods=[method],
            dependencies=[Depends(authorize_inventory_route), Depends(require_authenticated_user)], dependency_overrides_provider=os_client.app)
        os_client.app.router.routes.insert(0, route)
        path = re.sub(r"\{[^}]+\}", "1", template)
        result = os_client.request(method, path, headers=signed(path, method, **{missing: False}))
        os_client.app.router.routes.remove(route)
        assert result.status_code == 403, (method, path, result.text)
        assert result.headers["cache-control"] == "private, no-store"
        assert calls == [], (method, template)


def test_quantity_only_files_require_export_and_remain_explicit_files():
    from app.services import route_policy as policy
    from app.services.response_contracts import OutputKind
    for path in ("/api/stock-movements/export", "/api/locations/export", "/api/allocations/exceptions/export",
                 "/api/allocations/{allocation_id}/export", "/api/picks/{pick_id}/export", "/api/fulfillments/{fulfillment_id}/export"):
        row = policy.ROUTE_POLICIES[("GET", path)]
        assert row.output_kind is OutputKind.FILE
        assert "inventoryExport" in row.required_capabilities
    assert "inventoryFinanceRead" not in policy.ROUTE_POLICIES[("GET", "/api/orders/history")].required_capabilities
    assert policy.ROUTE_POLICIES[("POST", "/api/integrations/woocommerce/webhooks/orders")].boundary == "webhook"


def test_quantity_file_contract_cannot_pass_unexpected_json(os_client):
    from app.api.route import InventoryAPIRoute
    path = "/api/stock-movements/export"
    real = os_client.get(path, headers=signed(path, inventoryFinanceRead=False))
    assert real.status_code == 200
    assert real.headers["content-type"].startswith("text/csv")
    assert real.headers["cache-control"] == "private, no-store"
    route = InventoryAPIRoute(path, lambda: {"Unit Cost": 9182.73},
        dependencies=[Depends(authorize_inventory_route), Depends(require_authenticated_user)], dependency_overrides_provider=os_client.app)
    os_client.app.router.routes.insert(0, route)
    result = os_client.get(path, headers=signed(path, inventoryFinanceRead=False))
    assert result.status_code == 500
    assert "9182.73" not in result.text


def test_projected_operational_read_does_not_rewrite_saved_cost_or_finance_bytes(os_client):
    from decimal import Decimal
    from sqlalchemy.orm import Session
    from app.models.inventory import InventoryItem
    with Session(os_client.test_engine) as db:
        item = InventoryItem(sku="B1-COST-PROOF", unit_cost=Decimal("9182.73"), sales_price=Decimal("17.45"), recommended_retail_price=Decimal("21.95"))
        db.add(item); db.commit(); item_id = item.id
    path = f"/api/items/{item_id}"
    before = os_client.get(path, headers=signed(path))
    assert before.status_code == 200 and before.json()["Unit Cost"] == 9182.73
    assert before.json()["Sales Price"] == 17.45 and before.json()["Recommended Retail Price"] == 21.95
    restricted = os_client.get(path, headers=signed(path, inventoryFinanceRead=False))
    assert restricted.status_code == 200 and "9182.73" not in restricted.text
    assert "Unit Cost" not in restricted.json()
    assert restricted.json()["Sales Price"] == 17.45 and restricted.json()["Recommended Retail Price"] == 21.95
    after = os_client.get(path, headers=signed(path))
    assert after.content == before.content
    with Session(os_client.test_engine) as db:
        assert db.get(InventoryItem, item_id).unit_cost == Decimal("9182.7300")


@pytest.mark.parametrize("finance", [False, True])
def test_unexpected_os_errors_keep_ordinary_generic_body_and_private_headers(os_client, monkeypatch, finance):
    from app.api.route import InventoryAPIRoute
    from app.services import route_policy
    from app.services.response_contracts import AllowedFields
    key = ("GET", "/api/items")
    monkeypatch.setitem(route_policy.ROUTE_POLICIES, key, replace(route_policy.ROUTE_POLICIES[key], restricted_tree=AllowedFields({"public": float})))
    def failed():
        raise RuntimeError("9182.73 private diagnostic")
    route = InventoryAPIRoute("/api/items", failed,
        dependencies=[Depends(authorize_inventory_route), Depends(require_authenticated_user)], dependency_overrides_provider=os_client.app)
    os_client.app.router.routes.insert(0, route)
    with TestClient(os_client.app, raise_server_exceptions=False) as client:
        result = client.get("/api/items", headers=signed("/api/items", inventoryFinanceRead=finance))
    assert result.status_code == 500
    assert result.content == b"Internal Server Error"
    assert result.headers["cache-control"] == "private, no-store"
    assert "x-request-id" in result.headers
