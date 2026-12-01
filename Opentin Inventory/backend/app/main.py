import json
import logging
from pathlib import Path
from time import perf_counter
from uuid import uuid4

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse, PlainTextResponse
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from starlette.middleware.gzip import GZipMiddleware

from app.api.routes import allocations, auth, business_dashboard, cycle_counts, dashboard, fulfillments, health, import_jobs, insights, inventory, item_imports, items, locations, orders, picks, receipts, reports, routes, scanner, stock_movements, ui, woocommerce
from app.api.route import InventoryAPIRoute
from app.api.routes import private_service
from app.core.config import get_settings
from app.services.auth import SAFE_METHODS, browser_request_error, gateway_identity, require_authenticated_user
from app.services.route_policy import authorize_inventory_route, bind_inventory_native_boundaries, protect_inventory_boundaries
from app.services.private_service import authenticate_private_service, is_private_service_request

logger = logging.getLogger("opentin.http")
logger.setLevel(logging.INFO)
if not logger.handlers:
    handler = logging.StreamHandler()
    handler.setFormatter(logging.Formatter("%(message)s"))
    logger.addHandler(handler)
logger.propagate = False


def create_app() -> FastAPI:
    settings = get_settings()
    if settings.opentin_os_mode and len(settings.opentin_os_internal_secret.encode()) < 32:
        raise RuntimeError("OPENTIN_OS_INTERNAL_SECRET must contain at least 32 bytes in OpenTin OS mode.")
    if settings.opentin_os_mode and settings.database_url.startswith(("postgres:", "postgresql:", "postgresql+psycopg:")) and not settings.opentin_inventory_schema:
        raise RuntimeError("OpenTin OS requires a dedicated OPENTIN_INVENTORY_SCHEMA for PostgreSQL.")
    if settings.is_hosted and not settings.opentin_os_mode and len(settings.auth_csrf_secret.encode()) < 32:
        raise RuntimeError("AUTH_CSRF_SECRET must contain at least 32 bytes in staging and production.")
    app = FastAPI(title=f"{settings.app_name} API", description=f"Inventory and operations API for {settings.company_name}.", version="0.1.0", root_path="/inventory" if settings.opentin_os_mode else "", dependencies=[Depends(authorize_inventory_route)])
    app.state.inventory_route_class = InventoryAPIRoute
    app.state.inventory_os_mode = settings.opentin_os_mode
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origins,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
        expose_headers=["X-CSRF-Token"],
    )
    app.add_middleware(GZipMiddleware, minimum_size=1_000, compresslevel=5)

    @app.middleware("http")
    async def protect_browser_mutations(request: Request, call_next):
        if is_private_service_request(request):
            try:
                protect_inventory_boundaries(request, settings)
                await authenticate_private_service(request, settings)
            except HTTPException as error:
                return JSONResponse(status_code=error.status_code, content={"detail": error.detail}, headers={"Cache-Control": "private, no-store"})
            return await call_next(request)
        if settings.opentin_os_mode and request.method == "POST" and request.url.path in {"/api/auth/register", "/api/auth/login"}:
            return JSONResponse(status_code=409, content={"detail": "Use OpenTin OS sign-in to manage your account."})
        if settings.opentin_os_mode and request.method in SAFE_METHODS and request.url.path.startswith("/api/"):
            try:
                gateway_identity(request, settings)
            except HTTPException as error:
                return JSONResponse(status_code=error.status_code, content={"detail": error.detail})
        error = browser_request_error(request, settings)
        if error:
            return JSONResponse(status_code=403, content={"detail": error})
        if settings.opentin_os_mode:
            try:
                protect_inventory_boundaries(request, settings)
            except HTTPException as error:
                return JSONResponse(status_code=error.status_code, content={"detail": error.detail})
        return await call_next(request)

    @app.middleware("http")
    async def log_request(request: Request, call_next):
        request_id = request.headers.get("x-request-id") or str(uuid4())
        started = perf_counter()
        try:
            response = await call_next(request)
        except Exception:
            logger.exception(json.dumps({"event": "http_request", "request_id": request_id, "method": request.method, "path": request.url.path, "status": 500}))
            if settings.opentin_os_mode:
                return PlainTextResponse("Internal Server Error", status_code=500, headers={"Cache-Control": "private, no-store", "X-Request-ID": request_id})
            raise
        response.headers["X-Request-ID"] = request_id
        if settings.opentin_os_mode:
            response.headers["Cache-Control"] = "private, no-store"
        if request.url.path.startswith("/assets/") and response.status_code == 200:
            response.headers.setdefault("Cache-Control", "public, max-age=31536000, immutable")
        logger.info(json.dumps({"event": "http_request", "request_id": request_id, "method": request.method, "path": request.url.path, "status": response.status_code, "duration_ms": round((perf_counter() - started) * 1000, 2)}))
        return response

    protected = [Depends(require_authenticated_user)]
    app.include_router(health.router)
    app.include_router(private_service.router)
    app.include_router(auth.router, prefix="/api")
    app.include_router(dashboard.router, prefix="/api", dependencies=protected)
    app.include_router(business_dashboard.router, prefix="/api", dependencies=protected)
    app.include_router(insights.router, prefix="/api", dependencies=protected)
    app.include_router(item_imports.router, prefix="/api", dependencies=protected)
    app.include_router(items.router, prefix="/api", dependencies=protected)
    app.include_router(allocations.router, prefix="/api", dependencies=protected)
    app.include_router(picks.router, prefix="/api", dependencies=protected)
    app.include_router(fulfillments.router, prefix="/api", dependencies=protected)
    app.include_router(woocommerce.router, prefix="/api", dependencies=protected)
    app.include_router(inventory.router, prefix="/api", dependencies=protected)
    app.include_router(import_jobs.router, prefix="/api", dependencies=protected)
    app.include_router(locations.router, prefix="/api", dependencies=protected)
    app.include_router(cycle_counts.router, prefix="/api", dependencies=protected)
    app.include_router(receipts.router, prefix="/api", dependencies=protected)
    app.include_router(stock_movements.router, prefix="/api", dependencies=protected)
    app.include_router(orders.router, prefix="/api", dependencies=protected)
    app.include_router(reports.router, prefix="/api", dependencies=protected)
    app.include_router(routes.router, prefix="/api", dependencies=protected)
    app.include_router(scanner.router, prefix="/api", dependencies=protected)
    app.include_router(ui.router, prefix="/api", dependencies=protected)
    app.state.inventory_native_boundaries = bind_inventory_native_boundaries(app)
    frontend_dist = Path(__file__).resolve().parents[2] / "frontend" / "dist"
    if frontend_dist.is_dir():
        app.mount("/", StaticFiles(directory=frontend_dist, html=True), name="frontend")
        if settings.opentin_os_mode:
            app.state.inventory_method_miss_fallback = app.routes[-1]
    return app


app = create_app()
