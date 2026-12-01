"""Invented fixtures exercise the selected FastAPI route without external services."""
from fastapi import APIRouter, Depends, FastAPI, Request
from fastapi.routing import iter_route_contexts
from fastapi.testclient import TestClient
from starlette.routing import Mount

from app.core.config import Settings, get_settings
from app.api.route import InventoryAPIRoute
from app.main import create_app
from tests.test_os_auth import SECRET, assertion, inventory_capabilities, os_client


def policy_module():
    from app.services import route_policy
    return route_policy


def test_every_actual_route_method_has_explicit_policy_and_output_profile():
    policy = policy_module()
    actual = {(method, context.path) for context in iter_route_contexts(create_app().routes)
              for method in (context.methods or ())}
    assert actual == set(policy.ROUTE_POLICIES)
    assert len(actual) >= 292
    assert all(isinstance(context.original_route, InventoryAPIRoute)
               for context in iter_route_contexts(create_app().routes)
               if hasattr(context.original_route, 'get_route_handler'))
    for key, value in policy.ROUTE_POLICIES.items():
        assert value.output_profile in policy.OutputProfile
        assert set(value.required_capabilities) <= policy.INVENTORY_CAPABILITY_KEYS
        if key[1].startswith('/api/') and value.boundary == 'browser':
            assert value.required_capabilities
    for path in ['/api/insights/overview', '/api/insights/product-affinity', '/api/insights/{dashboard}/export',
                 '/api/integrations/woocommerce/writeback/{queue_id}/send']:
        assert any(key[1] == path for key in policy.ROUTE_POLICIES)
    assert ('HEAD', '/api/items') not in actual
    assert ('HEAD', '/docs') in actual


def test_new_route_coverage_fails_until_explicitly_declared():
    policy = policy_module()
    app = create_app()
    app.get('/api/future-financial-data')(lambda: {'secret': 37})
    assert policy.uncovered_routes(app) == {('GET', '/api/future-financial-data')}


def test_route_resolution_uses_selected_identity_for_nested_multiple_includes(monkeypatch):
    policy = policy_module()
    settings = Settings(_env_file=None, opentin_os_mode=True, opentin_os_internal_secret=SECRET)
    app = FastAPI(dependencies=[Depends(policy.authorize_inventory_route)])
    app.state.inventory_route_class = InventoryAPIRoute
    app.router.route_class = InventoryAPIRoute
    app.dependency_overrides[get_settings] = lambda: settings
    router = APIRouter(route_class=InventoryAPIRoute)

    @router.get('/items/{item_id}')
    def item(item_id: int, request: Request):
        selected = policy.matched_route_policy(request)
        return {'item': item_id, 'profile': selected.output_profile.value}

    nested = APIRouter(); nested.include_router(router, prefix='/{warehouse}/nested')
    app.include_router(nested, prefix='/catalog/{company}')
    app.include_router(nested, prefix='/stock/{company}')
    monkeypatch.setattr(policy, 'ROUTE_POLICIES', {
        ('GET', '/catalog/{company}/{warehouse}/nested/items/{item_id}'): policy.RoutePolicy(('inventoryCatalogWrite',), policy.OutputProfile.CATALOG),
        ('GET', '/stock/{company}/{warehouse}/nested/items/{item_id}'): policy.RoutePolicy(('inventoryStockWrite',), policy.OutputProfile.STOCK),
    })
    client = TestClient(app)
    caps = inventory_capabilities(inventoryCatalogWrite=False)
    stock = '/stock/invented/warehouse/nested/items/17'
    assert client.get(stock, headers={'X-OpenTin-Identity': assertion(stock, inventoryCapabilities=caps)}).json() == {'item': 17, 'profile': 'stock'}
    catalog = '/catalog/invented/warehouse/nested/items/17'
    assert client.get(catalog, headers={'X-OpenTin-Identity': assertion(catalog, inventoryCapabilities=caps)}).status_code == 403


def test_route_resolution_cannot_authorize_a_different_overlapping_route(monkeypatch):
    policy = policy_module()
    settings = Settings(_env_file=None, opentin_os_mode=True, opentin_os_internal_secret=SECRET)
    app = FastAPI(dependencies=[Depends(policy.authorize_inventory_route)])
    app.state.inventory_route_class = InventoryAPIRoute
    app.router.route_class = InventoryAPIRoute
    app.dependency_overrides[get_settings] = lambda: settings
    app.get('/items/{item_id}')(lambda item_id: {'selected': 'admin'})
    app.get('/items/search')(lambda: {'selected': 'read'})
    monkeypatch.setattr(policy, 'ROUTE_POLICIES', {
        ('GET', '/items/{item_id}'): policy.RoutePolicy(('inventoryAdmin',), policy.OutputProfile.ADMINISTRATION),
        ('GET', '/items/search'): policy.RoutePolicy(('inventoryRead',), policy.OutputProfile.CATALOG),
    })
    path = '/items/search'
    result = TestClient(app).get(path, headers={'X-OpenTin-Identity': assertion(path, inventoryCapabilities=inventory_capabilities(inventoryAdmin=False))})
    assert result.status_code == 403


def test_multiple_full_contexts_for_same_selected_route_fail_closed(monkeypatch):
    policy = policy_module()
    settings = Settings(_env_file=None, opentin_os_mode=True, opentin_os_internal_secret=SECRET)
    app = FastAPI(dependencies=[Depends(policy.authorize_inventory_route)])
    app.state.inventory_route_class = InventoryAPIRoute
    app.router.route_class = InventoryAPIRoute
    app.dependency_overrides[get_settings] = lambda: settings
    router = APIRouter(route_class=InventoryAPIRoute); router.get('/{first}/{second}')(lambda first, second: {'exposed': True})
    app.include_router(router, prefix='/a'); app.include_router(router, prefix='/a')
    monkeypatch.setattr(policy, 'ROUTE_POLICIES', {('GET', '/a/{first}/{second}'): policy.RoutePolicy(('inventoryRead',), policy.OutputProfile.CATALOG)})
    path = '/a/b/c'
    assert TestClient(app).get(path, headers={'X-OpenTin-Identity': assertion(path)}).status_code == 403


def test_future_auth_route_and_private_counter_path_have_no_browser_bypass(os_client):
    app = os_client.app
    for path in ['/api/auth/future', '/internal/counter/sale']:
        app.get(path)(lambda: {'exposed': True})
        app.router.routes.insert(0, app.router.routes.pop())
        assert os_client.get(path, headers={'X-OpenTin-Identity': assertion(path)}).status_code == 403


def test_staff_cannot_administer_but_preserves_catalog_stock_export_finance(os_client):
    policy = policy_module()
    caps = inventory_capabilities(inventoryAdmin=False)
    request = lambda path, method='GET', **kwargs: os_client.request(method, path, headers={'X-OpenTin-Identity': assertion(path, method, role='staff', inventoryCapabilities=caps)}, **kwargs)
    assert request('/api/items', 'POST', json={'SKU': 'INVENTED-STOCK'}).status_code == 201
    assert request('/api/items').status_code == 200
    assert request('/api/items/export').status_code == 200
    for path in ['/api/integrations/woocommerce/configuration', '/api/integrations/woocommerce/access-mode', '/api/reports/google-sheets/configuration']:
        assert request(path, 'POST', json={}).status_code == 403
    for key in [('POST', '/api/receipts/direct/commit'), ('GET', '/api/insights/overview')]:
        assert all(caps[capability] for capability in policy.ROUTE_POLICIES[key].required_capabilities)


def test_actual_head_unknown_methods_and_exact_boundaries(os_client):
    # StaticFiles wins over partial API matches when the optional bundle exists.
    unsupported = 404 if any(isinstance(route, Mount) for route in os_client.app.routes) else 405
    assert os_client.head('/api/items', headers={'X-OpenTin-Identity': assertion('/api/items', 'HEAD')}).status_code == unsupported
    assert os_client.get('/api/unlisted', headers={'X-OpenTin-Identity': assertion('/api/unlisted')}).status_code == 403
    assert os_client.delete('/health', headers={'X-OpenTin-Identity': assertion('/health', 'DELETE')}).status_code == 405
    assert os_client.get('/health').status_code == 200
    assert os_client.get('/ready/details').status_code == 401
    assert os_client.get('/docs').status_code == 401
    assert os_client.head('/docs', headers={'X-OpenTin-Identity': assertion('/docs', 'HEAD')}).status_code == 200
    assert os_client.get('/ready/details', headers={'X-OpenTin-Identity': assertion('/ready/details', inventoryCapabilities=inventory_capabilities(inventoryAdmin=False))}).status_code == 403


def test_every_export_surface_requires_explicit_export_capability():
    policy = policy_module()
    paths = ['/api/items/export', '/api/items/enrichment/export', '/api/inventory/export/by-location',
             '/api/items/import/templates/{outcome}', '/api/receipts/{receipt_id}/pdf',
             '/api/import-jobs/{job_id}/source-file', '/api/reports/runs/{run_id}/csv',
             '/api/insights/{dashboard}/export']
    for path in paths:
        assert 'inventoryExport' in policy.ROUTE_POLICIES[('GET', path)].required_capabilities, path
