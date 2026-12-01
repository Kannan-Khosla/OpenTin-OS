import re
from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy.orm import Session
from pydantic import ValidationError

from app.api.route import InventoryAPIRoute
from app.services.private_service import READINESS_PATH, require_private_service
from app.core.config import get_settings
from app.db.session import get_db
from app.services.external_checkout import StockComposition, reserve_external_sale
from app.services.checkout_commerce import attach_external_sale, get_external_sale_status
from app.services.checkout_handoff import checkout_catalogue, handoff_external_sale
from app.services.website_checkout import reserve_website_order
from app.services.checkout_release import release_counter_sale
from app.schemas.external_checkout import ReservationRequestV2, canonical_uuid

router = APIRouter(route_class=InventoryAPIRoute, dependencies=[Depends(require_private_service)])


@router.get(READINESS_PATH, include_in_schema=False)
def readiness() -> dict:
    return {'protocolVersion': 1, 'stockCommandsImplemented': True}


def _composition(request, settings):
    trusted = getattr(request.app.state, 'checkout_composition', None)
    if isinstance(trusted, StockComposition):
        return trusted
    if settings.opentin_checkout_enabled:
        try:
            canonical_uuid(settings.opentin_checkout_authority_instance_id)
            canonical_uuid(settings.opentin_checkout_commerce_instance_id)
            if settings.opentin_checkout_generation < 1 or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]{0,39}', settings.opentin_checkout_environment): raise ValueError
            return StockComposition(settings.opentin_checkout_authority_instance_id,settings.opentin_checkout_generation,
                settings.opentin_checkout_commerce_instance_id,settings.opentin_checkout_environment)
        except ValueError:
            pass
    raise HTTPException(503, 'Checkout composition is disabled or unavailable.')


def _run(request, body, db, settings, operation):
    service = require_private_service(request)
    composition = _composition(request, settings)
    try:
        if operation == 'stock.catalogue':
            if body != {}: raise ValueError('Catalogue requires an empty object.')
            return checkout_catalogue(db, service=service, composition=composition)
        if operation == 'stock.reserve':
            ReservationRequestV2.model_validate(body)
            return reserve_external_sale(db,body,service=service,composition=composition)
        if operation == 'stock.website.reserve':
            return reserve_website_order(db,body,service=service,composition=composition)
        if operation == 'stock.release':
            return release_counter_sale(db,body,service=service,composition=composition)
        if operation == 'stock.attach': return attach_external_sale(db,body,service=service,composition=composition)
        if operation == 'stock.status': return get_external_sale_status(db,body,service=service,composition=composition)
        return handoff_external_sale(db,body,service=service,composition=composition,
            test_payments=getattr(request.app.state,'checkout_test_payments',False),app_env=settings.app_env,
            payment_account_id=settings.opentin_checkout_wcpay_account_id)
    except ValidationError as error:
        raise HTTPException(422, 'Invalid checkout command.') from error
    except ValueError as error:
        raise HTTPException(409, str(error)) from error


@router.post('/_services/inventory/v1/catalogue', include_in_schema=False)
def catalogue(request: Request, body: dict, db: Session = Depends(get_db), settings=Depends(get_settings)):
    return _run(request,body,db,settings,'stock.catalogue')


@router.post('/_services/inventory/v1/reservations', include_in_schema=False)
def reserve(request: Request, body: dict, db: Session = Depends(get_db), settings=Depends(get_settings)):
    return _run(request,body,db,settings,'stock.reserve')


@router.post('/_services/inventory/v1/attachments', include_in_schema=False)
def attach(request: Request, body: dict, db: Session = Depends(get_db), settings=Depends(get_settings)):
    return _run(request,body,db,settings,'stock.attach')


@router.post('/_services/inventory/v1/releases', include_in_schema=False)
def release(request: Request, body: dict, db: Session = Depends(get_db), settings=Depends(get_settings)):
    return _run(request,body,db,settings,'stock.release')


@router.post('/_services/inventory/v1/website-reservations', include_in_schema=False)
def reserve_website(request: Request, body: dict, db: Session = Depends(get_db), settings=Depends(get_settings)):
    return _run(request,body,db,settings,'stock.website.reserve')


@router.post('/_services/inventory/v1/checkout-status', include_in_schema=False)
def status(request: Request, body: dict, db: Session = Depends(get_db), settings=Depends(get_settings)):
    return _run(request,body,db,settings,'stock.status')


@router.post('/_services/inventory/v1/handoffs', include_in_schema=False)
def handoff(request: Request, body: dict, db: Session = Depends(get_db), settings=Depends(get_settings)):
    return _run(request,body,db,settings,'stock.handoff')
