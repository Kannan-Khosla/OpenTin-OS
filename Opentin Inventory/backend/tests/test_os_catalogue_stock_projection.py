"""Catalogue/physical stock privacy through the real signed OS API, disposable data only."""
from copy import deepcopy
from decimal import Decimal
import json

from fastapi import Depends, HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session
import pytest

from app.api.route import InventoryAPIRoute, SAFE_ERROR
from app.db.session import get_db
from app.models import Base
from app.models.inventory import InventoryItem, InventoryItemLocation, InventoryAuditEvent
from app.services.auth import require_authenticated_user
from app.services.route_policy import authorize_inventory_route
from tests.test_os_auth import assertion, inventory_capabilities, os_client

COST = 9182.73
OLD_COST = 8091.62


def request(client, method, path, *, finance=False, role="owner", **kwargs):
    headers = {"Accept-Encoding": "identity", "X-OpenTin-Identity": assertion(path.split("?", 1)[0], method, role=role,
        inventoryCapabilities=inventory_capabilities(inventoryFinanceRead=finance))}
    return client.request(method, path, headers=headers, **kwargs)


def private(response, status=200):
    assert response.status_code == status, response.text
    assert response.headers["cache-control"] == "private, no-store"
    assert str(COST).encode() not in response.content
    assert str(OLD_COST).encode() not in response.content
    assert int(response.headers["content-length"]) == len(response.content)
    return response.json()


def persisted(client):
    # Include saved replay proof and all underlying stock/cost/audit rows.
    with client.test_engine.connect() as db:
        tables = [t for t in Base.metadata.sorted_tables if t.name not in {"users", "os_identities", "user_sessions"}]
        return {t.name: [tuple(str(v) for v in row) for row in db.execute(select(t).order_by(*t.primary_key.columns))] for t in tables}


@pytest.fixture
def catalogue(os_client):
    items = []
    for sku, price, rrp, cost, quantity in [("B2-A", 17.45, 21.95, COST, 12), ("B2-ZERO", 0, 0, 0, 0)]:
        response = request(os_client, "POST", "/api/items", finance=True, json={
            "SKU": sku, "Description": "Invented product " + sku, "Brand": "Synthetic", "Category": "Fixture",
            "Unit Cost": cost, "Sales Price": price, "Recommended Retail Price": rrp,
            "Warehouse": "Fixture Warehouse", "Inventory Location": "A1", "Par Level": 2,
        })
        assert response.status_code == 201, response.text
        item_id = response.json()["id"]
        result = request(os_client, "POST", f"/api/items/{item_id}/opening-balance", finance=True, json={
            "In Stock": quantity, "Allocated": 0, "Warehouse": "Fixture Warehouse", "Inventory Location": "A1",
            "idempotencyKey": sku + "-opening",
        })
        assert result.status_code == 200, result.text
        items.append(item_id)
    with Session(os_client.test_engine) as db:
        item = db.get(InventoryItem, items[0])
        item.woo_variation_attributes = [{"id": 4, "name": "Size", "option": "Small", "upstream_private": OLD_COST}]
        item.woo_sync_error = f"opaque provider diagnostic with saved cost {OLD_COST}"
        for audit in db.scalars(select(InventoryAuditEvent).where(InventoryAuditEvent.item_id == items[0])):
            audit.notes = f"Unit cost changed from {OLD_COST} to {COST} during receiving."
        db.commit()
        location_id = db.scalar(select(InventoryItemLocation.id).where(InventoryItemLocation.inventory_item_id == items[0]))
    return os_client, items, location_id


def alias_item(full):
    result = deepcopy(full)
    result.pop("Unit Cost")
    result.pop("wooSyncError")  # Opaque upstream diagnostic, not catalogue metadata.
    if result["wooVariationAttributes"]:
        result["wooVariationAttributes"] = [{k: v for k, v in row.items() if k in {"id", "name", "option"}} for row in result["wooVariationAttributes"]]
    return result


def summary(full):
    return {key: value for key, value in full.items() if key != "unit_cost"}


@pytest.mark.parametrize("role", ["owner", "staff"])
def test_catalogue_aliases_prices_zero_counts_facets_and_finance_bytes(catalogue, role):
    client, items, _ = catalogue
    before = persisted(client)
    for path in ["/api/items", "/api/items?page=1&page_size=1", f"/api/items/{items[0]}", f"/api/items/{items[1]}"]:
        ordinary = request(client, "GET", path, finance=True)
        expected = ordinary.json()
        if "items" in expected:
            expected["items"] = [alias_item(row) for row in expected["items"]]
            assert expected["facets"] == {"categories": ["Fixture"], "brands": ["Synthetic"]}
            assert expected["total"] == 2
        else:
            expected = alias_item(expected)
        restricted = request(client, "GET", path, role=role)
        assert private(restricted) == expected
        assert restricted.content == json.dumps(expected, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()
        assert request(client, "GET", path, finance=True).content == ordinary.content
    zero = private(request(client, "GET", f"/api/items/{items[1]}"))
    assert zero["Sales Price"] == zero["Recommended Retail Price"] == zero["In Stock"] == zero["open_orders_count"] == 0
    assert persisted(client) == before


def test_search_detail_and_bulk_preview_errors_use_distinct_typed_summary_shapes(catalogue):
    client, items, _ = catalogue
    before = persisted(client)
    for path in ["/api/items/search?q=B2", f"/api/items/{items[0]}/detail"]:
        ordinary = request(client, "GET", path, finance=True)
        expected = ordinary.json()
        if "items" in expected:
            expected["items"] = [summary(row) for row in expected["items"]]
            assert expected["items"][0]["woo_mapping_summary"]["mapped"] is False
        else:
            expected["item"] = summary(expected["item"])
            expected.pop("recent_activity")
            expected["quick_stats"].pop("inventory_value")
            assert expected["quick_stats"]["total_locations"] == 1
        assert private(request(client, "GET", path)) == expected
        assert request(client, "GET", path, finance=True).content == ordinary.content
    for updates, status in [({"brand": "New"}, 200), ({"unit_cost": -1}, 400), ({"unknown": True}, 400)]:
        payload = {"item_ids": items, "updates": updates}
        preview = request(client, "POST", "/api/items/bulk/preview", finance=True, json=payload).json()
        preview["sample_items"] = [summary(row) for row in preview["sample_items"]]
        assert private(request(client, "POST", "/api/items/bulk/preview", json=payload)) == preview
        if status == 400:
            ordinary = request(client, "POST", "/api/items/bulk/commit", finance=True, json=payload)
            assert private(request(client, "POST", "/api/items/bulk/commit", json=payload), 400) == {"detail": preview}
            assert request(client, "POST", "/api/items/bulk/commit", finance=True, json=payload).content == ordinary.content
    assert persisted(client) == before


def test_catalogue_writes_bulk_counts_and_physical_location_mutations(catalogue):
    client, items, location_id = catalogue
    result = private(request(client, "POST", "/api/items", json={"SKU": "B2-RESTRICTED", "Unit Cost": COST, "Sales Price": 0, "Recommended Retail Price": 0}), 201)
    assert result["Sales Price"] == result["Recommended Retail Price"] == 0
    item_id = result["id"]
    assert private(request(client, "PATCH", f"/api/items/{item_id}", json={"Brand": "Changed", "Unit Cost": COST}))["Brand"] == "Changed"
    assert private(request(client, "POST", "/api/items/bulk/commit", json={"item_ids": items, "updates": {"unit_cost": COST, "sales_price": 0}})) == {
        "updated_count": 2, "fields_updated": ["sales_price", "unit_cost"], "warnings": []}
    with Session(client.test_engine) as db:
        assert all(db.get(InventoryItem, i).unit_cost == Decimal("9182.7300") for i in [*items, item_id])
        assert all(db.get(InventoryItem, i).sales_price == 0 for i in items)
    row = private(request(client, "POST", f"/api/items/{items[0]}/locations", json={"warehouse": "Fixture Warehouse", "inventory_location": "B2"}), 201)
    assert row["item_id"] == items[0] and row["in_stock"] == 0
    patched = private(request(client, "PATCH", f"/api/items/{items[0]}/locations/{row['id']}", json={"par_level": 3, "active": False}))
    assert patched["par_level"] == 3 and patched["active"] is False
    bad = request(client, "PATCH", f"/api/items/{items[0]}/locations/{location_id}", json={"active": False})
    assert private(bad, 409) == {"detail": "Transfer or adjust this location to zero before deactivating it."}


def test_location_stock_wrappers_and_logical_groups_omit_values_at_every_depth(catalogue):
    client, items, _ = catalogue
    # Physical split row differs from the logical item-level grouping.
    row = request(client, "POST", f"/api/items/{items[0]}/locations", finance=True,
        json={"warehouse": "Other Warehouse", "inventory_location": "B1"})
    assert row.status_code == 201
    before = persisted(client)
    for path, key in [(f"/api/items/{items[0]}/locations", "locations"), ("/api/inventory/locations?page_size=1", "rows"), ("/api/inventory/summary/by-location", "groups")]:
        ordinary = request(client, "GET", path, finance=True)
        expected = ordinary.json()
        if key == "groups":
            assert expected.pop("total_inventory_value") > COST
            for group in expected[key]: group.pop("total_inventory_value")
            assert expected["total_in_stock"] == 12
        else:
            expected[key] = [summary(row) for row in expected[key]]
        assert private(request(client, "GET", path)) == expected
        assert request(client, "GET", path, finance=True).content == ordinary.content
    assert persisted(client) == before


def test_adjustment_transfer_movement_and_current_actor_replays_preserve_persistence(catalogue):
    client, items, location_id = catalogue
    payloads = {
        "adjustments": {"idempotency_key": "b2-adjust", "adjustment_type": "found", "reason": "Invented count", "notes": "Shelf check", "lines": [
            {"item_id": items[0], "inventory_item_location_id": location_id, "quantity_change": 2, "notes": "Two units"}]},
        "transfers": {"idempotency_key": "b2-transfer", "notes": "Move stock", "lines": [
            {"item_id": items[0], "from_inventory_item_location_id": location_id, "to_warehouse": "Fixture Warehouse", "to_inventory_location": "B1", "quantity": 3, "notes": "Three units"}]},
    }
    for family, payload in payloads.items():
        path = "/api/inventory/" + family
        ordinary = request(client, "POST", path, finance=True, json=payload)
        assert ordinary.status_code == 201, ordinary.text
        expected = ordinary.json()
        if family == "adjustments": expected["lines"] = [summary(row) for row in expected["lines"]]
        before = persisted(client)
        assert private(request(client, "POST", path, json=payload), 201) == expected
        assert request(client, "POST", path, finance=True, json=payload).content == ordinary.content
        for target in [path, path + "/" + str(expected["id"])]:
            full = request(client, "GET", target, finance=True)
            projected = full.json()
            if "lines" in projected and family == "adjustments": projected["lines"] = [summary(row) for row in projected["lines"]]
            assert private(request(client, "GET", target)) == projected
            assert request(client, "GET", target, finance=True).content == full.content
        assert persisted(client) == before
    full = request(client, "GET", "/api/stock-movements", finance=True)
    expected = full.json(); expected["movements"] = [summary(row) for row in expected["movements"]]
    assert private(request(client, "GET", "/api/stock-movements")) == expected
    assert any(row["notes"] == "Two units" for row in expected["movements"])
    assert any(row["quantity_delta"] == -3 for row in expected["movements"])
    with Session(client.test_engine) as db:
        assert db.get(InventoryItem, items[0]).unit_cost == Decimal("9182.7300")
        assert db.get(InventoryItem, items[0]).in_stock == 14


@pytest.mark.parametrize("family", ["adjustments", "transfers"])
def test_restricted_stock_commit_keeps_actual_saved_cost_and_stock_mutations(catalogue, family):
    client, items, location_id = catalogue
    line = {"item_id": items[0]}
    payload = {"idempotency_key": "restricted-" + family, "notes": "Invented operational input"}
    if family == "adjustments":
        line.update(inventory_item_location_id=location_id, quantity_change=2)
        payload.update(adjustment_type="found", reason="Invented count")
    else:
        line.update(from_inventory_item_location_id=location_id, to_warehouse="Fixture Warehouse", to_inventory_location="C1", quantity=2)
    payload["lines"] = [line]
    path = "/api/inventory/" + family
    result = private(request(client, "POST", path, json=payload), 201)
    full = request(client, "GET", path + "/" + str(result["id"]), finance=True).json()
    if family == "adjustments":
        assert full["lines"][0]["unit_cost"] == COST
        full["lines"] = [summary(row) for row in full["lines"]]
    assert result == full
    with Session(client.test_engine) as db:
        assert db.get(InventoryItem, items[0]).in_stock == (14 if family == "adjustments" else 12)
        assert db.get(InventoryItem, items[0]).unit_cost == Decimal("9182.7300")


def test_standalone_item_body_matches_full_finance_serialization(catalogue):
    client, items, _ = catalogue
    path = f"/api/items/{items[0]}"
    ordinary = request(client, "GET", path, finance=True)
    client.test_settings.opentin_os_mode = False
    client.app.state.inventory_os_mode = False
    standalone = client.get(path, headers={"Accept-Encoding": "identity"})
    assert standalone.status_code == 200
    assert standalone.content == ordinary.content
    assert standalone.json()["Unit Cost"] == COST


def test_woo_draft_uses_item_contract_without_admitting_other_integration_objects(catalogue, monkeypatch):
    client, items, _ = catalogue
    from app.api.routes import items as routes
    settings = client.test_settings.model_copy(update={"woocommerce_allow_product_metadata_write": True})
    monkeypatch.setattr(routes, "effective_woocommerce_settings", lambda *args: settings)
    # Replace only the external provider boundary; route/model serialization is real.
    monkeypatch.setattr(routes, "create_or_link_woo_draft", lambda db, item, settings: item)
    path = f"/api/items/{items[0]}/woocommerce-draft"
    ordinary = request(client, "POST", path, finance=True)
    assert private(request(client, "POST", path)) == alias_item(ordinary.json())
    assert request(client, "POST", path, finance=True).content == ordinary.content


def test_exact_b2a_contract_coverage_and_independent_capabilities(catalogue):
    from fastapi.routing import iter_route_contexts
    from app.services import route_policy as policy
    from app.services.response_contracts import valid_tree
    client, items, _ = catalogue
    expected = {
        ("GET", "/api/items"), ("POST", "/api/items"), ("GET", "/api/items/{item_id}"), ("PATCH", "/api/items/{item_id}"),
        ("POST", "/api/items/{item_id}/woocommerce-draft"), ("GET", "/api/items/search"), ("GET", "/api/items/{item_id}/detail"),
        ("POST", "/api/items/bulk/preview"), ("POST", "/api/items/bulk/commit"), ("GET", "/api/items/facets"),
        ("GET", "/api/items/data-quality"), ("GET", "/api/items/import/schema"),
        ("GET", "/api/items/{item_id}/locations"), ("POST", "/api/items/{item_id}/locations"),
        ("PATCH", "/api/items/{item_id}/locations/{item_location_id}"), ("GET", "/api/inventory/locations"),
        ("GET", "/api/inventory/summary/by-location"), ("GET", "/api/stock-movements"),
        *{(method, "/api/inventory/" + family + suffix) for family, identifier in [("adjustments", "adjustment_id"), ("transfers", "transfer_id")]
          for method, suffix in [("POST", ""), ("GET", ""), ("GET", "/{" + identifier + "}")]},
        ("GET", "/api/locations"), ("POST", "/api/locations"), ("GET", "/api/locations/{location_id}"),
        ("PATCH", "/api/locations/{location_id}"), ("DELETE", "/api/locations/{location_id}"),
    }
    actual = {key for key, row in policy.ROUTE_POLICIES.items() if row.restricted_tree is not None}
    from app.services.catalogue_stock_contracts import CONTRACTS as CATALOGUE_CONTRACTS
    assert set(CATALOGUE_CONTRACTS) == expected
    assert expected <= actual
    assert all(policy.ROUTE_POLICIES[key].restricted_tree is tree for key, tree in CATALOGUE_CONTRACTS.items())
    registered = {(method, context.path) for context in iter_route_contexts(client.app.routes) for method in context.methods or ()}
    assert expected <= registered
    for key in expected:
        assert valid_tree(policy.ROUTE_POLICIES[key].restricted_tree)
        assert valid_tree(policy.ROUTE_POLICIES[key].error_tree)
    for path in ["/api/items/export", "/api/inventory/locations/export", "/api/inventory/export/by-location"]:
        row = policy.ROUTE_POLICIES[("GET", path)]
        assert {"inventoryExport", "inventoryFinanceRead"} <= set(row.required_capabilities)
    for role in ["warehouse", "bookkeeper", "cashier"]:
        assert request(client, "GET", f"/api/items/{items[0]}", role=role).status_code == 401
    caps = inventory_capabilities(inventoryFinanceRead=False, inventoryCatalogWrite=False)
    response = client.post("/api/items", json={"SKU": "Unauthorized"}, headers={"X-OpenTin-Identity": assertion("/api/items", "POST", inventoryCapabilities=caps)})
    assert response.status_code == 403


def test_private_cost_sort_denies_before_query_public_price_quantity_sort_and_saved_preferences(catalogue, monkeypatch):
    client, items, _ = catalogue
    from app.api.routes import items as routes
    calls = []
    original = routes.build_items_statement
    def observed(*args, **kwargs):
        calls.append(True)
        return original(*args, **kwargs)
    monkeypatch.setattr(routes, "build_items_statement", observed)
    for query in ["sort_by=unit_cost", "sort_by=sales_price&sort_by=unit_cost", "sort_by=unit_cost&sort_by=sku"]:
        result = request(client, "GET", "/api/items?" + query)
        assert private(result, 403) == {"detail": "Financial catalogue sorting requires finance access."}
    assert calls == []
    for key, expected in [("sales_price", items[::-1]), ("in_stock", items[::-1]), ("sellable", items[::-1])]:
        result = private(request(client, "GET", f"/api/items?sort_by={key}&sort_direction=asc"))
        assert [row["id"] for row in result["items"]] == expected
    assert len(calls) == 3
    assert request(client, "GET", "/api/items?sort_by=unit_cost", finance=True).status_code == 200
    view = request(client, "POST", "/api/ui/saved-views", finance=True, json={"name": "Private sort", "page": "items", "sort_json": {"key": "unit_cost", "direction": "asc"}})
    assert view.status_code == 201
    before = persisted(client)
    assert private(request(client, "GET", "/api/ui/saved-views"))["views"][0]["sort"] is None
    # The backend does not evaluate a stored view ID or sort_json query argument.
    default = private(request(client, "GET", f"/api/items?view_id={view.json()['id']}&sort_json=unit_cost"))
    assert [row["id"] for row in default["items"]] == items
    assert persisted(client) == before


def test_nondatabearing_schema_facets_quality_and_location_metadata(catalogue):
    client, _, _ = catalogue
    for path in ["/api/items/import/schema", "/api/items/facets", "/api/items/data-quality", "/api/locations"]:
        ordinary = request(client, "GET", path, finance=True)
        assert private(request(client, "GET", path)) == ordinary.json()
    location = private(request(client, "POST", "/api/locations", json={"warehouse": "Metadata", "code": "N1", "name": "Empty shelf", "isDefault": True}), 201)
    path = f"/api/locations/{location['id']}"
    assert private(request(client, "GET", path)) == location
    assert private(request(client, "PATCH", path, json={"zone": "North"}))["zone"] == "North"
    assert private(request(client, "DELETE", path))["isActive"] is False


def test_known_errors_preserve_status_unknown_error_and_validation_fail_safely(catalogue, monkeypatch):
    client, items, _ = catalogue
    assert private(request(client, "GET", "/api/items/999999"), 404) == {"detail": "Item not found"}
    assert private(request(client, "POST", "/api/inventory/adjustments", json={"idempotency_key": "bad", "adjustment_type": "found", "reason": "Test", "lines": []}), 400) == {"detail": "At least one adjustment line is required."}
    payload = {"item_ids": items, "updates": {"unit_cost": -1}}
    from app.api.routes import items as routes
    monkeypatch.setattr(routes, "commit_bulk_item_update", lambda *a, **kw: (_ for _ in ()).throw(HTTPException(409, {"unexpected": COST, "input": OLD_COST})))
    assert private(request(client, "POST", "/api/items/bulk/commit", json=payload), 409) == {"detail": SAFE_ERROR}
    assert private(request(client, "POST", "/api/items", json={"SKU": {"private": COST}}), 422) == {"detail": SAFE_ERROR}


@pytest.mark.parametrize("path", ["/api/items/{item_id}/detail", "/api/items/search", "/api/items/bulk/preview"])
def test_unknown_nested_fields_cannot_pass_declared_public_objects(catalogue, monkeypatch, path):
    client, items, _ = catalogue
    from app.api.routes import items as routes
    if path.endswith("detail"):
        original = routes.build_item_detail
        def result(*args):
            value = original(*args); value["quick_stats"]["extra"] = {"cost": COST}; value["item"]["extra"] = {"cost": COST}; return value
        monkeypatch.setattr(routes, "build_item_detail", result)
    elif path.endswith("search"):
        original = routes.search_items
        def result(*args, **kwargs):
            value = original(*args, **kwargs); value["items"][0]["woo_mapping_summary"]["extra"] = {"cost": COST}; return value
        monkeypatch.setattr(routes, "search_items", result)
    else:
        original = routes.preview_bulk_item_update
        def result(*args):
            value = original(*args); value["sample_items"][0]["extra"] = {"cost": COST}; return value
        monkeypatch.setattr(routes, "preview_bulk_item_update", result)
    path = path.replace("{item_id}", str(items[0]))
    response = request(client, "POST" if path.endswith("preview") else "GET", path,
        **({"json": {"item_ids": items, "updates": {"brand": "New"}}} if path.endswith("preview") else {}))
    assert "extra" not in json.dumps(private(response))


def test_wrong_declared_nested_type_fails_closed(catalogue, monkeypatch):
    client, items, _ = catalogue
    from app.api.routes import items as routes
    original = routes.build_item_detail
    def result(*args):
        value = original(*args); value["quick_stats"]["total_locations"] = {"cost": COST}; return value
    monkeypatch.setattr(routes, "build_item_detail", result)
    assert private(request(client, "GET", f"/api/items/{items[0]}/detail"), 500) == {"detail": SAFE_ERROR}


def test_unknown_variation_attribute_shape_fails_closed(catalogue):
    client, items, _ = catalogue
    with Session(client.test_engine) as db:
        db.get(InventoryItem, items[0]).woo_variation_attributes = [{"private": COST}]
        db.commit()
    assert private(request(client, "GET", f"/api/items/{items[0]}"), 500) == {"detail": SAFE_ERROR}


def test_pending_b3_generic_activity_and_integration_handlers_stay_closed(os_client):
    from app.services import route_policy
    pending = [("GET", "/api/items/{item_id}/stock-movements"), ("GET", "/api/items/{item_id}/history")]
    calls = []
    for method, template in pending:
        route = InventoryAPIRoute(template, lambda: calls.append(True) or {"unexpected": COST}, methods=[method],
            dependencies=[Depends(authorize_inventory_route), Depends(require_authenticated_user)], dependency_overrides_provider=os_client.app)
        os_client.app.router.routes.insert(0, route)
        response = request(os_client, method, template.replace("{item_id}", "1").replace("{view_id}", "1"))
        os_client.app.router.routes.remove(route)
        private(response, 403)
    assert calls == []


def test_declared_error_union_accepts_only_typed_previews_or_finite_safe_literals():
    from app.services.response_contracts import AllowedFields, ListOf, LiteralStrings, OneOf, project_tree, valid_tree
    tree = OneOf((LiteralStrings(frozenset({"Item not found"})), AllowedFields({"lines": ListOf(AllowedFields({"quantity": float}))})))
    assert valid_tree(tree)
    assert project_tree("Item not found", tree) == "Item not found"
    assert project_tree({"lines": [{"quantity": 0, "cost": COST}]}, tree) == {"lines": [{"quantity": 0}]}
    for value in ["private 9182.73", True, {"lines": [{"quantity": True}]}, {"unexpected": COST}]:
        with pytest.raises(ValueError): project_tree(value, tree)
    assert not valid_tree(OneOf(()))
    assert not valid_tree(OneOf((dict,)))
    assert not valid_tree(LiteralStrings(frozenset({4})))
