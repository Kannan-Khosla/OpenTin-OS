"""Dormant canonical reservation composition, deliberately absent from HTTP/startup."""
from copy import deepcopy
from dataclasses import dataclass
from datetime import datetime, timezone
from decimal import Decimal
from hashlib import sha256
import json
import re

from sqlalchemy import select
from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session

from app.models.external_checkout import ExternalSale, ExternalStockAuthority
from app.models.inventory import InventoryAuditEvent, InventoryItem, InventoryItemLocation, InventoryLocation
from app.models.orders import Order, OrderItem
from app.models.woocommerce import WooItemMapping
from app.schemas.external_checkout import ReservationLineV2, ReservationRequest, ReservationRequestV2, ReservationSegment, canonical_uuid
from app.services.location_inventory import lock_inventory_stock, lock_stock_mutation_scope, recalculate_item_location
from app.services.order_workflow import AllocationPlanEntry, apply_order_allocation_plan
from app.services.private_service import ServiceContext
from app.services.stock_mutation_guard import IdempotencyConflict, begin_stock_mutation, complete_stock_mutation


@dataclass(frozen=True)
class StockComposition:
    authority_instance_id: str
    generation: int
    commerce_instance_id: str
    environment: str


def _origin(service: ServiceContext) -> str:
    if (not isinstance(service, ServiceContext) or service.operation != 'stock.reserve'
            or service.method != 'POST' or service.path != '/_services/inventory/v1/reservations'
            or not re.fullmatch('[0-9a-f]{64}', service.body_sha256)):
        raise ValueError('A trusted reservation service context is required.')
    canonical_uuid(service.actor_id)
    pair = (service.service, service.purpose, service.actor_type)
    if pair == ('opentin-books-counter', 'stock.counter', 'human'):
        return 'counter'
    if pair == ('opentin-woocommerce-website', 'stock.website', 'service'):
        return 'website'
    raise ValueError('The service context cannot reserve checkout stock.')


def _validate_expected_authority(db: Session, request: ReservationRequest, composition: StockComposition) -> None:
    authority = db.scalar(select(ExternalStockAuthority).where(ExternalStockAuthority.id == 1)
        .with_for_update().execution_options(populate_existing=True))
    expected = (request.expected_authority.instance_id, request.expected_authority.generation,
        request.commerce_instance_id, request.environment)
    if (not isinstance(composition, StockComposition) or authority is None or not authority.active
            or expected != (composition.authority_instance_id, composition.generation,
                composition.commerce_instance_id, composition.environment)
            or expected != (authority.instance_id, authority.generation, authority.commerce_instance_id, authority.environment)):
        raise ValueError('Expected checkout authority does not match the active trusted composition.')


def _segments(line):
    if isinstance(line, ReservationLineV2):
        return line.segments
    return [ReservationSegment(inventoryItemLocationId=line.inventory_item_location_id, quantity=line.quantity)]


def _resolve_accepted_stock(db: Session, request: ReservationRequest | ReservationRequestV2):
    lock_inventory_stock(db, {int(line.inventory_item_id) for line in request.lines})
    rows = {row.id: row for row in db.scalars(select(InventoryItemLocation)
        .where(InventoryItemLocation.id.in_([int(segment.inventory_item_location_id)
            for line in request.lines for segment in _segments(line)]))
        .order_by(InventoryItemLocation.inventory_item_id, InventoryItemLocation.id)
        .with_for_update().execution_options(populate_existing=True)).all()}
    physical = {row.id: row for row in db.scalars(select(InventoryLocation)
        .where(InventoryLocation.id.in_({row.location_id for row in rows.values() if row.location_id is not None}))
        .order_by(InventoryLocation.id).with_for_update().execution_options(populate_existing=True)).all()}
    mappings = list(db.scalars(select(WooItemMapping).where(WooItemMapping.active.is_(True),
        (WooItemMapping.item_id.in_([int(line.inventory_item_id) for line in request.lines]))
        | (WooItemMapping.woo_product_id.in_([int(line.woo_product_id) for line in request.lines])))
        .order_by(WooItemMapping.id).with_for_update().execution_options(populate_existing=True)).all())
    resolved = []
    demand = {}
    for accepted in sorted(request.lines, key=lambda line: line.sale_line_id):
        item = db.get(InventoryItem, int(accepted.inventory_item_id))
        product, variation = int(accepted.woo_product_id), int(accepted.woo_variation_id) if accepted.woo_variation_id else None
        owner = int(accepted.woo_stock_owner_id)
        if (item is None or not item.active or item.non_inventory or item.woo_manage_stock is not True
                or item.woo_product_id != product or (item.woo_variation_id or None) != variation
                or item.woo_product_type != ('variation' if variation else 'simple')
                or owner != (variation or product)):
            raise ValueError('Unsupported, inactive or mismatched managed stock item.')
        item_mappings = [mapping for mapping in mappings if mapping.item_id == item.id]
        target_mappings = [mapping for mapping in mappings
            if mapping.woo_product_id == product and (mapping.woo_variation_id or None) == variation]
        if (len(item_mappings) != 1 or len(target_mappings) != 1
                or item_mappings[0].id != target_mappings[0].id):
            raise ValueError('Missing, ambiguous or shared active Woo stock mapping.')
        segments = sorted(_segments(accepted), key=lambda segment: int(segment.inventory_item_location_id))
        resolved_segments = []
        for segment in segments:
            row = rows.get(int(segment.inventory_item_location_id))
            location = physical.get(row.location_id) if row is not None else None
            if (row is None or row.inventory_item_id != item.id or not row.active
                    or location is None or not location.active):
                raise ValueError('An active explicit item row and physical inventory location are required.')
            recalculate_item_location(row, item)
            demand[row.id] = demand.get(row.id, Decimal('0')) + segment.quantity
            if demand[row.id] > row.sellable:
                raise ValueError('Insufficient stock at the accepted physical location.')
            resolved_segments.append((segment, row))
        if isinstance(accepted, ReservationLineV2):
            accepted = accepted.model_copy(update={'segments': segments})
        resolved.append((accepted, item, resolved_segments))
    return resolved


def reserve_external_sale(
    db: Session, body: dict, *, service: ServiceContext, composition: StockComposition,
) -> dict:
    """Own one clean Engine-bound transaction; never join or roll back caller work."""
    if (not isinstance(db.get_bind(), Engine) or db.in_transaction() or db.new or db.dirty or db.deleted):
        raise ValueError('Reservation requires a clean Engine-bound Session with no caller transaction.')
    schema = ReservationRequestV2 if isinstance(body, dict) and 'version' in body else ReservationRequest
    request = schema.model_validate(body)
    version = 2 if isinstance(request, ReservationRequestV2) else 1
    origin = _origin(service)
    operation_key = f'checkout:{request.sale_id}:reserve'
    identity = {'request': request.model_dump(mode='json', by_alias=True), 'origin': origin,
        'service': service.service, 'purpose': service.purpose, 'actorType': service.actor_type,
        'actorId': service.actor_id, 'rawBodySha256': service.body_sha256}
    with db.begin():
        lock_stock_mutation_scope(db)
        mutation, replay = begin_stock_mutation(db, 'checkout_reserve', operation_key, identity)
        if replay is not None:
            return deepcopy(replay)
        _validate_expected_authority(db, request, composition)
        if db.scalar(select(ExternalSale).where(ExternalSale.external_sale_id == request.sale_id).with_for_update()) is not None:
            raise IdempotencyConflict('The sale already has a reservation without this command proof.')
        resolved = _resolve_accepted_stock(db, request)
        manifest = {'contract': 'opentin.checkout-stock', 'version': version, 'saleId': request.sale_id,
            'authority': request.expected_authority.model_dump(by_alias=True), 'origin': origin,
            'commerceInstanceId': request.commerce_instance_id, 'environment': request.environment,
            'lines': [accepted.model_dump(by_alias=True) for accepted, _, _ in resolved]}
        manifest_text = json.dumps(manifest, sort_keys=True, separators=(',', ':'), ensure_ascii=True)
        manifest_hash = sha256(f'opentin.checkout-stock:v{version}\n'.encode('ascii') + manifest_text.encode('ascii')).hexdigest()
        order = Order(woo_status='pending', local_status='pending', completion_status='pending',
            allocation_status='allocated', pick_status='not_ready', date_created=datetime.now(timezone.utc),
            is_historical_snapshot=False, completed_without_picking=False)
        db.add(order)
        db.flush()
        bindings, plan = [], []
        for position, (accepted, item, segments) in enumerate(resolved, 1):
            order_line = OrderItem(order=order, inventory_item_id=item.id, line_number=position,
                woo_product_id=item.woo_product_id, woo_variation_id=item.woo_variation_id,
                quantity_ordered=accepted.quantity, ordered_qty=accepted.quantity, matched_status='matched',
                sku=item.sku, barcode=item.barcode, name=item.description, description=item.description)
            db.add(order_line)
            db.flush()
            binding = {**accepted.model_dump(by_alias=True), 'localOrderItemId': str(order_line.id)}
            bindings.append(binding)
            for segment, row in segments:
                plan.append(AllocationPlanEntry(order_line.id, item.id, row.id, Decimal(segment.quantity)))
        allocation, audit_count, quantity, location_balances = apply_order_allocation_plan(db, order, plan,
            source='external-checkout', created_by=service.actor_id, allocation_source='external_checkout')
        if version == 2:
            effects = {(effect.order_line_id, effect.inventory_item_location_id): effect for effect in allocation.lines}
            if len(effects) != len(allocation.lines) or len(effects) != len(plan):
                raise ValueError('Canonical allocation segment correspondence is ambiguous.')
            for binding in bindings:
                for segment in binding['segments']:
                    effect = effects.get((int(binding['localOrderItemId']), int(segment['inventoryItemLocationId'])))
                    if (effect is None or effect.item_id != int(binding['inventoryItemId'])
                            or effect.quantity_to_allocate != segment['quantity']):
                        raise ValueError('Canonical allocation does not match the accepted segment.')
                    segment['allocationLineId'] = str(effect.id)
        audits = list(db.scalars(select(InventoryAuditEvent).where(InventoryAuditEvent.reference_type == 'allocation',
            InventoryAuditEvent.reference_id == allocation.id, InventoryAuditEvent.event_type == 'allocate')
            .order_by(InventoryAuditEvent.id)).all())
        proof = {'contract': 'opentin.checkout-reservation', 'version': version, 'proofId': operation_key,
            'operation': 'reserve', 'state': 'reserved', 'saleId': request.sale_id, 'origin': origin,
            'authority': manifest['authority'], 'commerceInstanceId': request.commerce_instance_id,
            'environment': request.environment, 'stockManifestHash': manifest_hash,
            'localOrderId': str(order.id), 'allocationId': str(allocation.id),
            'allocationLineIds': [str(line.id) for line in allocation.lines],
            'auditEventIds': [str(audit.id) for audit in audits], 'createdAuditEvents': audit_count,
            'quantityReserved': int(quantity), 'lines': bindings,
            'balances': [{'inventoryItemLocationId': str(balance['inventory_item_location_id']),
                'inStock': format(balance['in_stock'], '.3f'), 'allocatedBefore': format(balance['allocated_before'], '.3f'),
                'allocatedAfter': format(balance['allocated_after'], '.3f'), 'sellableAfter': format(balance['sellable_after'], '.3f')}
                for balance in location_balances]}
        db.add(ExternalSale(external_sale_id=request.sale_id, local_order_id=order.id,
            authority_instance_id=request.expected_authority.instance_id,
            authority_generation=request.expected_authority.generation,
            commerce_instance_id=request.commerce_instance_id, environment=request.environment, origin=origin,
            state='reserved', stock_manifest_text=manifest_text, stock_manifest_hash=manifest_hash,
            line_bindings=bindings, allocation_id=allocation.id, reservation_proof=proof))
        complete_stock_mutation(mutation, proof)
        db.flush()
        return deepcopy(proof)
