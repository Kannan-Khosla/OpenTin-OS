"""Admit native website orders before payment, using the ordinary Woo order workflow."""
from copy import deepcopy
from dataclasses import replace
from decimal import Decimal
from uuid import UUID, uuid5

from pydantic import Field, field_validator, model_validator
from sqlalchemy import select
from sqlalchemy.engine import Engine

from app.models import Order, OrderItem
from app.schemas.external_checkout import StrictContract, ExpectedAuthority, Environment, ReservationLineV2, ReservationRequestV2, canonical_uuid
from app.schemas.checkout_commerce import Id
from app.services.checkout_handoff import checkout_catalogue, service_origin
from app.services.external_checkout import _validate_expected_authority, _resolve_accepted_stock
from app.services.location_inventory import lock_stock_mutation_scope
from app.services.order_workflow import AllocationPlanEntry, apply_order_allocation_plan, sync_order_workflow_statuses
from app.services.stock_mutation_guard import begin_stock_mutation, complete_stock_mutation
from app.services.woocommerce_orders import acquire_order_import_transaction_lock, is_checkout_echo


class WebsiteLine(StrictContract):
    wooOrderItemId: Id
    wooProductId: Id
    wooVariationId: Id | None
    wooStockOwnerId: Id
    quantity: int = Field(ge=1, le=1000)


class WebsiteReservation(StrictContract):
    expected_authority: ExpectedAuthority = Field(alias='expectedAuthority')
    commerce_instance_id: str = Field(alias='commerceInstanceId')
    environment: Environment
    wooOrderId: Id
    lines: list[WebsiteLine] = Field(min_length=1, max_length=100)

    _uuid = field_validator('commerce_instance_id')(canonical_uuid)

    @model_validator(mode='after')
    def unique_lines(self):
        if len({line.wooOrderItemId for line in self.lines}) != len(self.lines):
            raise ValueError('Website line identities must be unique.')
        return self


def reserve_website_order(db, body, *, service, composition):
    if not isinstance(db.get_bind(), Engine) or db.in_transaction() or db.new or db.dirty or db.deleted:
        raise ValueError('Website admission requires a clean Engine-bound Session.')
    if service_origin(service, 'stock.website.reserve') != 'website':
        raise ValueError('Only the authenticated website service may admit website orders.')
    request = WebsiteReservation.model_validate(body)
    key = f'website:{request.wooOrderId}:reserve'
    with db.begin():
        acquire_order_import_transaction_lock(db)
        lock_stock_mutation_scope(db)
        mutation, replay = begin_stock_mutation(db, 'website_reserve', key,
            {'request':request.model_dump(by_alias=True), **vars(service)})
        order = db.scalar(select(Order).where(Order.woo_order_id == int(request.wooOrderId)).with_for_update())
        if order is not None and (order.woo_status in {'cancelled','failed','refunded','completed'} or order.completion_status in {'completed','cancellation_pending'}):
            raise ValueError('A terminal website order cannot reactivate its reservation.')
        if replay is not None:
            return deepcopy(replay)
        _validate_expected_authority(db, request, composition)
        if order is not None and (is_checkout_echo(db, order.raw_payload or {'id':order.woo_order_id})
                or order.is_historical_snapshot or order.woo_status != 'pending'
                or any(line.quantity_allocated or line.quantity_picked or line.quantity_fulfilled for line in order.items)):
            raise ValueError('Existing website stock effects require reconciliation before admission.')
        # Catalogue and counter reservations use the same physical rows and stock mutex.
        catalogue = checkout_catalogue(db, service=replace(service,
            operation='stock.catalogue', path='/_services/inventory/v1/catalogue'), composition=composition)
        accepted, available = [], {}
        for line in request.lines:
            matches = [p for p in catalogue['products'] if (p['wooProductId'],p['wooVariationId'],p['wooStockOwnerId'])
                == (line.wooProductId,line.wooVariationId,line.wooStockOwnerId)]
            if len(matches) != 1:
                raise ValueError('Website product requires one active, self-managed Inventory mapping.')
            product, remaining, segments = matches[0], line.quantity, []
            for location in sorted(product['locations'], key=lambda row:int(row['id'])):
                free = available.setdefault(location['id'], location['available'])
                take = min(free, remaining)
                if take:
                    segments.append({'inventoryItemLocationId':location['id'],'quantity':take})
                    available[location['id']] -= take
                    remaining -= take
                if not remaining: break
            if remaining: raise ValueError('Insufficient website stock; payment has not been admitted.')
            accepted.append(ReservationLineV2(saleLineId='woo:'+line.wooOrderItemId,inventoryItemId=product['inventoryItemId'],
                wooProductId=line.wooProductId,wooVariationId=line.wooVariationId,wooStockOwnerId=line.wooStockOwnerId,
                quantity=line.quantity,segments=segments))
        stock_request = ReservationRequestV2(contract='opentin.checkout-stock',version=2,
            saleId=str(uuid5(UUID(request.commerce_instance_id),key)),expectedAuthority=request.expected_authority,
            commerceInstanceId=request.commerce_instance_id,environment=request.environment,lines=accepted)
        resolved = {value[0].sale_line_id:value for value in _resolve_accepted_stock(db, stock_request)}
        if order is None:
            order = Order(woo_order_id=int(request.wooOrderId),woo_status='pending',local_status='open',
                completion_status='pending',currency='CAD',is_historical_snapshot=False)
            db.add(order); db.flush()
        existing = {str(line.woo_order_item_id):line for line in order.items}
        if existing and set(existing) != {line.wooOrderItemId for line in request.lines}:
            raise ValueError('Website order lines changed before reservation.')
        plan = []
        for native in request.lines:
            accepted_line,item,segments = resolved['woo:'+native.wooOrderItemId]
            local = existing.get(native.wooOrderItemId)
            if local is None:
                local = OrderItem(order=order,woo_order_item_id=int(native.wooOrderItemId),inventory_item_id=item.id,
                    woo_product_id=item.woo_product_id,woo_variation_id=item.woo_variation_id,
                    quantity_ordered=native.quantity,ordered_qty=native.quantity,matched_status='matched',sku=item.sku,name=item.description)
                db.add(local);db.flush()
            if local.inventory_item_id != item.id or local.quantity_ordered != native.quantity:
                raise ValueError('Website order mapping or quantity changed before reservation.')
            plan.extend(AllocationPlanEntry(local.id,item.id,row.id,Decimal(segment.quantity)) for segment,row in segments)
        allocation, _, quantity, _ = apply_order_allocation_plan(db,order,plan,
            source='website-checkout',created_by=service.actor_id,allocation_source='website_checkout')
        sync_order_workflow_statuses(order)
        proof = {'state':'reserved','proofId':key,'wooOrderId':request.wooOrderId,'localOrderId':str(order.id),
            'allocationId':str(allocation.id),'quantityReserved':int(quantity),
            'authority':request.expected_authority.model_dump(by_alias=True),
            'commerceInstanceId':request.commerce_instance_id,'environment':request.environment}
        complete_stock_mutation(mutation,proof)
        db.flush()
        return deepcopy(proof)
