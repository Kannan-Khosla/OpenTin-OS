from types import SimpleNamespace

from app.services.operations_alerts import send_operations_alert
from scripts.postgres_backup_restore import current_alembic_head
from tests.test_items_api import client, seed_item  # noqa: F401


def test_readiness_reports_real_database_and_data_blockers(client):
    seed_item(client, sku=" readiness-dup ", Barcode=" dup-bar ", **{"In Stock": 0, "Allocated": 0})
    seed_item(client, sku="READINESS-DUP", Barcode="DUP-BAR", **{"In Stock": 0, "Allocated": 0})

    public_response = client.get("/ready")

    assert public_response.status_code == 503
    assert public_response.json() == {"status": "not_ready", "service": "opentin-inventory"}

    response = client.get("/ready/details")

    assert response.status_code == 503
    checks = {check["name"]: check for check in response.json()["checks"]}
    assert checks["database"]["ready"] is True
    assert checks["migrations"]["ready"] is False
    assert f"expected {current_alembic_head()}" in checks["migrations"]["message"]
    assert checks["login"]["ready"] is True
    assert checks["duplicate_skus"]["count"] == 1
    assert checks["duplicate_barcodes"]["count"] == 1


def test_detailed_readiness_requires_authentication(client):
    client.cookies.clear()

    response = client.get("/ready/details")

    assert response.status_code == 401


def test_operations_alert_posts_structured_payload(monkeypatch):
    captured = {}

    class Response:
        status = 204

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return None

    def fake_urlopen(request, timeout):
        captured["body"] = request.data
        captured["timeout"] = timeout
        return Response()

    monkeypatch.setattr("app.services.operations_alerts.urlopen", fake_urlopen)
    settings = SimpleNamespace(operations_alert_webhook_url="https://alerts.example.invalid/hook")

    assert send_operations_alert(settings, "test_failure", "Something failed", count=3) is True
    assert b'"event": "test_failure"' in captured["body"]
    assert captured["timeout"] == 5
