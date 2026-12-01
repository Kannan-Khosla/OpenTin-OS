from app.api.route import InventoryAPIRoute
from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy.orm import Session

from app.db.session import get_db
from app.schemas.dashboard import DashboardActivityItem, DashboardResponse, DashboardWarningGroup
from app.services.dashboard import build_dashboard
from app.services.route_policy import RoutePolicy

router = APIRouter(route_class=InventoryAPIRoute, prefix="/dashboard", tags=["dashboard"])


def include_dashboard_audit(request: Request) -> bool:
    context = getattr(request.state, "inventory_response_context", None)
    if context is None and not getattr(request.app.state, "inventory_os_mode", False):
        return True
    if (type(context) is not tuple or len(context) != 2
            or not isinstance(context[0], RoutePolicy) or type(context[1]) is not bool
            or context[0] is not getattr(request.state, "inventory_route_policy", None)):
        raise HTTPException(403, "Inventory response contract is not authorized.")
    return context[1]


@router.get("", response_model=DashboardResponse)
def dashboard(request: Request, limit: int = 25, db: Session = Depends(get_db)) -> DashboardResponse:
    return build_dashboard(db, activity_limit=limit, include_audit=include_dashboard_audit(request))


@router.get("/summary", response_model=DashboardResponse)
def dashboard_summary(request: Request, limit: int = 25, db: Session = Depends(get_db)) -> DashboardResponse:
    return build_dashboard(db, activity_limit=limit, include_audit=include_dashboard_audit(request))


@router.get("/activity", response_model=list[DashboardActivityItem])
def dashboard_activity(request: Request, limit: int = 25, db: Session = Depends(get_db)) -> list[DashboardActivityItem]:
    return build_dashboard(db, activity_limit=limit, include_audit=include_dashboard_audit(request)).activity


@router.get("/warnings", response_model=list[DashboardWarningGroup])
def dashboard_warnings(request: Request, db: Session = Depends(get_db)) -> list[DashboardWarningGroup]:
    return build_dashboard(db, activity_limit=1, include_audit=include_dashboard_audit(request)).warnings
