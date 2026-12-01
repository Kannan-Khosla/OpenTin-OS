"""Dormant authenticated native commerce attachment; no HTTP registration."""
from copy import deepcopy
from hashlib import sha256
import json
import re

from sqlalchemy import select
from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session

from app.models import Allocation, AllocationLine, InventoryAuditEvent, InventoryItem, InventoryItemLocation, InventoryLocation, Order, OrderItem, WooItemMapping
from app.models.checkout_commerce import ExternalSaleAttachment, ExternalSaleCommerceLine
from app.models.external_checkout import ExternalSale, ExternalStockAuthority
from app.schemas.checkout_commerce import AttachmentRequest, COMMERCE, StatusRequest
from app.schemas.external_checkout import canonical_uuid
from app.services.external_checkout import StockComposition
from app.services.location_inventory import lock_stock_mutation_scope
from app.services.private_service import ServiceContext
from app.services.stock_mutation_guard import IdempotencyConflict, begin_stock_mutation, complete_stock_mutation
from app.services.woocommerce_orders import acquire_order_import_transaction_lock


def _json(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False)


def canonical_commerce(body):
    data = COMMERCE.validate_python(body, strict=True).model_dump(mode='json', by_alias=True)
    data['lines'].sort(key=lambda line: line['saleLineId'])
    for key in ['taxLines', 'shippingLines', 'feeLines', 'couponLines']:
        data[key].sort(key=lambda line: int(line['wooOrderItemId']))
    for line in [*data['lines'], *data['shippingLines'], *data['feeLines']]:
        for rates in line['taxes'].values():
            rates.sort(key=lambda rate: int(rate['rateId']))
    text = _json(data)
    encoded = text.encode('utf-8')
    if len(encoded) > 65536:
        raise ValueError('Native commerce exceeds the 64KiB boundary.')
    return text, sha256(b'opentin.checkout-commerce:v2\n' + encoded).hexdigest()


def _origin(service, operation):
    path = '/_services/inventory/v1/' + ('attachments' if operation == 'stock.attach' else 'checkout-status')
    if (not isinstance(service, ServiceContext) or service.operation != operation or service.method != 'POST'
            or service.path != path or not re.fullmatch(r'[0-9a-f]{64}', service.body_sha256)):
        raise ValueError('A trusted exact commerce service context is required.')
    canonical_uuid(service.actor_id)
    pair = (service.service, service.purpose, service.actor_type)
    if pair == ('opentin-books-counter', 'stock.counter', 'human'):
        return 'counter'
    if pair == ('opentin-woocommerce-website', 'stock.website', 'service'):
        return 'website'
    raise ValueError('The service context cannot access this commerce attachment.')


def _composition(composition, commerce, environment):
    if (not isinstance(composition, StockComposition)
            or (composition.commerce_instance_id, composition.environment) != (commerce, environment)):
        raise ValueError('Commerce does not match the trusted server composition.')


def _read(db, model, *, lock=False, **fields):
    query = select(model).filter_by(**fields).execution_options(populate_existing=True)
    return db.scalar(query.with_for_update() if lock else query)


def _saved(sale):
    try:
        proof, bindings = sale.reservation_proof, sale.line_bindings
        manifest = json.loads(sale.stock_manifest_text)
        lines = [{key: value for key, value in line.items() if key != 'localOrderItemId'} for line in deepcopy(bindings)]
        for line in lines:
            for segment in line['segments']:
                del segment['allocationLineId']
        authority = {'system': 'opentin-fastapi', 'instanceId': sale.authority_instance_id, 'generation': sale.authority_generation}
        common = {'saleId': sale.external_sale_id, 'origin': sale.origin, 'authority': authority,
            'commerceInstanceId': sale.commerce_instance_id, 'environment': sale.environment}
        expected = {'contract': 'opentin.checkout-stock', 'version': 2, **common, 'lines': lines}
        digest = sha256(b'opentin.checkout-stock:v2\n' + sale.stock_manifest_text.encode('ascii')).hexdigest()
        valid = (manifest == expected and sale.stock_manifest_hash == digest and sale.state == 'reserved'
            and proof['contract'] == 'opentin.checkout-reservation' and type(proof['version']) is int and proof['version'] == 2
            and proof['proofId'] == f'checkout:{sale.external_sale_id}:reserve' and proof['operation'] == 'reserve'
            and proof['state'] == 'reserved' and proof['stockManifestHash'] == digest
            and all(proof[key] == value for key, value in common.items())
            and proof['localOrderId'] == str(sale.local_order_id) and proof['allocationId'] == str(sale.allocation_id)
            and proof['lines'] == bindings and proof['quantityReserved'] == sum(line['quantity'] for line in bindings)
            and proof['allocationLineIds'] == [segment['allocationLineId'] for line in bindings for segment in line['segments']])
        if not valid:
            raise ValueError
        return common, proof
    except (KeyError, TypeError, ValueError, AttributeError):
        raise ValueError('Saved v2 reservation requires reconciliation.') from None


def _live_bindings(db, sale, seal, *, attached=False):
    order = _read(db, Order, id=sale.local_order_id, lock=True)
    allocation = _read(db, Allocation, id=sale.allocation_id, lock=True)
    local = list(db.scalars(select(OrderItem).where(OrderItem.order_id == sale.local_order_id)
        .order_by(OrderItem.id).with_for_update().execution_options(populate_existing=True)))
    actual = {str(line.id): line for line in local}
    effects = {str(line.id): line for line in db.scalars(select(AllocationLine)
        .where(AllocationLine.allocation_id == sale.allocation_id).order_by(AllocationLine.id).with_for_update()
        .execution_options(populate_existing=True))}
    expected_effects = {segment['allocationLineId'] for line in sale.line_bindings for segment in line['segments']}
    if (order is None or order.woo_order_id != (int(seal.wooOrderId) if attached else None) or order.pick_status != 'not_ready'
            or allocation is None or allocation.status != 'posted' or allocation.order_id != sale.local_order_id
            or allocation.allocation_type != 'single_order' or allocation.allocation_source != 'external_checkout'
            or allocation.auto_allocated or allocation.posted_at is None or allocation.cancelled_at is not None
            or allocation.woo_order_id is not None
            or len(actual) != len(sale.line_bindings) or set(effects) != expected_effects
            or {line.saleLineId for line in seal.lines} != {line['saleLineId'] for line in sale.line_bindings}):
        raise ValueError('Local order or physical coverage changed before attachment.')
    native = {line.saleLineId: line for line in seal.lines}
    demand, item_demand = {}, {}
    for binding in sale.line_bindings:
        item_id = int(binding['inventoryItemId'])
        item_demand[item_id] = item_demand.get(item_id, 0) + binding['quantity']
        for segment in binding['segments']:
            row_id = int(segment['inventoryItemLocationId'])
            demand[row_id] = demand.get(row_id, 0) + segment['quantity']
    mappings = list(db.scalars(select(WooItemMapping).where(WooItemMapping.active.is_(True),
        WooItemMapping.item_id.in_([int(line['inventoryItemId']) for line in sale.line_bindings])
        | WooItemMapping.woo_product_id.in_([int(line['wooProductId']) for line in sale.line_bindings]))
        .order_by(WooItemMapping.id).with_for_update().execution_options(populate_existing=True)))
    for binding in sale.line_bindings:
        accepted, line = native[binding['saleLineId']], actual.get(binding['localOrderItemId'])
        if (line is None or any(getattr(accepted, key) != binding[key] for key in
                ['localOrderItemId', 'wooProductId', 'wooVariationId', 'wooStockOwnerId', 'quantity'])
                or line.inventory_item_id != int(binding['inventoryItemId'])
                or line.woo_order_item_id != (int(accepted.wooOrderItemId) if attached else None)
                or line.woo_product_id != int(binding['wooProductId']) or (line.woo_variation_id or None) != (int(binding['wooVariationId']) if binding['wooVariationId'] else None)
                or any(value != binding['quantity'] for value in [line.quantity_ordered, line.ordered_qty, line.quantity_allocated, line.allocated_qty])
                or any(value != 0 for value in [line.quantity_picked, line.quantity_fulfilled, line.quantity_stock_reduced, line.picked_qty, line.fulfilled_qty])):
            raise ValueError('Exact local/native line mapping or quantities changed.')
        item = _read(db, InventoryItem, id=line.inventory_item_id, lock=True)
        if (item is None or not item.active or item.non_inventory or item.woo_manage_stock is not True
                or item.allocated < item_demand[item.id]
                or item.woo_product_id != line.woo_product_id or (item.woo_variation_id or None) != (line.woo_variation_id or None)
                or item.woo_product_type != ('variation' if line.woo_variation_id else 'simple')
                or int(binding['wooStockOwnerId']) != (line.woo_variation_id or line.woo_product_id)):
            raise ValueError('Managed native stock owner changed.')
        by_item = [mapping for mapping in mappings if mapping.item_id == item.id]
        by_target = [mapping for mapping in mappings if mapping.woo_product_id == line.woo_product_id
            and (mapping.woo_variation_id or None) == (line.woo_variation_id or None)]
        if len(by_item) != 1 or len(by_target) != 1 or by_item[0].id != by_target[0].id:
            raise ValueError('Exact active native stock mapping changed.')
        allocated_prefix = 0
        for segment in binding['segments']:
            previous_prefix = allocated_prefix
            allocated_prefix += segment['quantity']
            effect = effects[segment['allocationLineId']]
            row = _read(db, InventoryItemLocation, id=int(segment['inventoryItemLocationId']), lock=True)
            location = _read(db, InventoryLocation, id=row.location_id, lock=True) if row else None
            if (effect.order_id != order.id or effect.order_line_id != line.id or effect.item_id != item.id
                    or effect.allocation_source != 'external_checkout' or effect.auto_allocated
                    or effect.status != ('allocated' if allocated_prefix == binding['quantity'] else 'partial')
                    or effect.quantity_ordered != binding['quantity'] or effect.quantity_previously_allocated != previous_prefix
                    or effect.quantity_allocated_after != allocated_prefix or effect.shortage_quantity != binding['quantity'] - allocated_prefix
                    or effect.inventory_item_location_id != int(segment['inventoryItemLocationId'])
                    or effect.quantity_to_allocate != segment['quantity'] or row is None or not row.active
                    or row.inventory_item_id != item.id or location is None or not location.active
                    or row.allocated < demand[row.id]):
                raise ValueError('Canonical physical allocation segment changed.')
    audits = [str(audit.id) for audit in db.scalars(select(InventoryAuditEvent).where(
        InventoryAuditEvent.reference_type == 'allocation', InventoryAuditEvent.reference_id == sale.allocation_id,
        InventoryAuditEvent.event_type == 'allocate').order_by(InventoryAuditEvent.id))]
    if audits != sale.reservation_proof['auditEventIds']:
        raise ValueError('Canonical reservation audit correspondence changed.')
    return order, actual


def _proof(sale, seal):
    return {'contract': 'opentin.checkout-attachment', 'version': 2, 'proofId': f'checkout:{sale.external_sale_id}:attach',
        'operation': 'attach', 'state': 'attached_reserved', **{key: getattr(seal, key) for key in
            ['saleId', 'origin', 'commerceInstanceId', 'environment', 'stockManifestHash', 'reservationProofId', 'localOrderId', 'wooOrderId']},
        'authority': seal.authority.model_dump(by_alias=True), 'commerceManifestHash': canonical_commerce(seal.model_dump(by_alias=True))[1],
        'lines': [{key: getattr(line, key) for key in ['saleLineId', 'localOrderItemId', 'wooOrderItemId']}
            for line in sorted(seal.lines, key=lambda line: line.saleLineId)],
        'paymentVerified': False, 'payableAdmission': False}


def attach_external_sale(db: Session, body: dict, *, service: ServiceContext, composition: StockComposition) -> dict:
    if not isinstance(db.get_bind(), Engine) or db.in_transaction() or db.new or db.dirty or db.deleted:
        raise ValueError('Attachment requires a clean Engine-bound Session with no caller transaction.')
    request = AttachmentRequest.model_validate(body)
    seal, origin = request.commerce, _origin(service, 'stock.attach')
    _composition(composition, seal.commerceInstanceId, seal.environment)
    if seal.origin != origin or len(_json(request.model_dump(mode='json', by_alias=True)).encode()) > 65536:
        raise ValueError('Attachment origin or command size is invalid.')
    text, digest = canonical_commerce(seal.model_dump(mode='json', by_alias=True))
    if digest != request.commerceManifestHash:
        raise ValueError('Native commerce manifest hash does not match.')
    identity = {'request': request.model_dump(mode='json', by_alias=True), **vars(service)}
    with db.begin():
        acquire_order_import_transaction_lock(db)
        lock_stock_mutation_scope(db)
        mutation, replay = begin_stock_mutation(db, 'checkout_attach', f'checkout:{seal.saleId}:attach', identity)
        if replay is not None:
            return deepcopy(replay)
        authority = _read(db, ExternalStockAuthority, id=1, lock=True)
        expected = (seal.authority.instance_id, seal.authority.generation, seal.commerceInstanceId, seal.environment)
        if (authority is None or not authority.active
                or expected != (composition.authority_instance_id, composition.generation, composition.commerce_instance_id, composition.environment)
                or expected != (authority.instance_id, authority.generation, authority.commerce_instance_id, authority.environment)):
            raise ValueError('Attachment requires the exact active trusted authority.')
        sale = _read(db, ExternalSale, external_sale_id=seal.saleId, lock=True)
        if sale is None:
            raise ValueError('No canonical reservation exists for this sale.')
        common, proof = _saved(sale)
        if (any(getattr(seal, key) != value for key, value in common.items() if key != 'authority')
                or seal.authority.model_dump(by_alias=True) != common['authority']
                or seal.localOrderId != proof['localOrderId'] or seal.stockManifestHash != sale.stock_manifest_hash):
            raise ValueError('Commerce is not bound to this exact reservation.')
        if _read(db, ExternalSaleAttachment, sale_id=sale.external_sale_id, lock=True):
            raise IdempotencyConflict('The sale is already attached without this exact command proof.')
        order, local = _live_bindings(db, sale, seal)
        woo_ids = [int(line.wooOrderItemId) for line in seal.lines]
        if (db.scalar(select(Order.id).where(Order.woo_order_id == int(seal.wooOrderId)).with_for_update()) is not None
                or db.scalar(select(OrderItem.id).where(OrderItem.woo_order_item_id.in_(woo_ids)).with_for_update()) is not None
                or db.scalar(select(ExternalSaleCommerceLine.local_order_item_id).where(ExternalSaleCommerceLine.woo_order_item_id.in_(woo_ids)).with_for_update()) is not None):
            raise ValueError('Native identities already exist locally; reconcile and retain both orders.')
        accepted = _proof(sale, seal)
        order.woo_order_id = int(seal.wooOrderId)
        for line in seal.lines:
            local[line.localOrderItemId].woo_order_item_id = int(line.wooOrderItemId)
        db.add(ExternalSaleAttachment(sale_id=sale.external_sale_id, woo_order_id=order.woo_order_id,
            commerce_manifest_text=text, commerce_manifest_hash=digest, attachment_proof=accepted))
        db.flush()
        db.add_all([ExternalSaleCommerceLine(local_order_item_id=int(line.localOrderItemId), sale_id=sale.external_sale_id,
            sale_line_id=line.saleLineId, woo_order_item_id=int(line.wooOrderItemId)) for line in seal.lines])
        complete_stock_mutation(mutation, accepted)
        db.flush()
        return deepcopy(accepted)


def get_external_sale_status(db: Session, body: dict, *, service: ServiceContext, composition: StockComposition) -> dict:
    if db.new or db.dirty or db.deleted:
        raise ValueError('Status requires no pending caller mutations.')
    request, origin = StatusRequest.model_validate(body), _origin(service, 'stock.status')
    _composition(composition, request.commerceInstanceId, request.environment)
    result = {'contract': 'opentin.checkout-status', 'version': 2, 'saleId': request.saleId, 'state': 'not_found',
        'attachmentSupported': False, 'origin': None, 'authority': request.expectedAuthority.model_dump(by_alias=True),
        'commerceInstanceId': request.commerceInstanceId, 'environment': request.environment, 'localOrderId': None,
        'stockManifestHash': None, 'reservationProofId': None, 'attachmentProof': None, 'reason': None,
        'paymentVerified': False, 'payableAdmission': False}
    with db.no_autoflush:
        sale = _read(db, ExternalSale, external_sale_id=request.saleId)
        if sale is None:
            return result
        if (sale.origin != origin or (sale.authority_instance_id, sale.authority_generation, sale.commerce_instance_id, sale.environment)
                != (request.expectedAuthority.instance_id, request.expectedAuthority.generation, request.commerceInstanceId, request.environment)):
            raise ValueError('Status requires the exact saved origin and authority tuple.')
        result.update(origin=origin, localOrderId=str(sale.local_order_id), stockManifestHash=sale.stock_manifest_hash,
            reservationProofId=f'checkout:{sale.external_sale_id}:reserve', state='reconcile', reason='inconsistent_saved_state')
        version = sale.reservation_proof.get('version') if isinstance(sale.reservation_proof, dict) else None
        if type(version) is not int or version not in (1, 2):
            return result
        if version == 1:
            result['reason'] = 'unsupported_v1'
            return result
        result.update(attachmentSupported=True, reason='inconsistent_saved_state')
        from app.models.stock_mutations import StockMutationRequest
        handoff = db.scalar(select(StockMutationRequest).where(StockMutationRequest.operation == 'checkout_handoff',
            StockMutationRequest.idempotency_key == f'checkout:{sale.external_sale_id}:handoff', StockMutationRequest.status == 'completed'))
        if handoff is not None and isinstance(handoff.response_payload, dict) and 'proof' in handoff.response_payload:
            result.update(state='completed', handoffProof=deepcopy(handoff.response_payload['proof']), paymentVerified=True, reason=None)
            return result
        released = db.scalar(select(StockMutationRequest).where(StockMutationRequest.operation == 'checkout_release',
            StockMutationRequest.idempotency_key == f'checkout:{sale.external_sale_id}:release', StockMutationRequest.status == 'completed'))
        if sale.state == 'cancelled' and released is not None and isinstance(released.response_payload,dict):
            result.update(state='cancelled',releaseProof=deepcopy(released.response_payload),reason=None)
            return result
        try:
            common, reservation = _saved(sale)
            attachment = _read(db, ExternalSaleAttachment, sale_id=sale.external_sale_id)
            order = _read(db, Order, id=sale.local_order_id)
            local = {str(line.id): line.woo_order_item_id for line in db.scalars(select(OrderItem).where(OrderItem.order_id == sale.local_order_id))}
            if order is None:
                return result
            if attachment is None:
                if order.woo_order_id is None and set(local) == {line['localOrderItemId'] for line in sale.line_bindings} and all(value is None for value in local.values()):
                    result.update(state='reserved_unattached', reason=None)
                return result
            seal = COMMERCE.validate_python(json.loads(attachment.commerce_manifest_text), strict=True)
            text, digest = canonical_commerce(seal.model_dump(by_alias=True))
            expected = _proof(sale, seal)
            bindings = {(line.sale_line_id, str(line.local_order_item_id), str(line.woo_order_item_id)) for line in db.scalars(
                select(ExternalSaleCommerceLine).where(ExternalSaleCommerceLine.sale_id == sale.external_sale_id))}
            if (all(getattr(seal, key) == value for key, value in common.items() if key != 'authority')
                    and seal.authority.model_dump(by_alias=True) == common['authority']
                    and seal.stockManifestHash == sale.stock_manifest_hash and seal.localOrderId == reservation['localOrderId']
                    and {(line.saleLineId, line.localOrderItemId, line.quantity, line.wooProductId, line.wooVariationId, line.wooStockOwnerId) for line in seal.lines}
                        == {(line['saleLineId'], line['localOrderItemId'], line['quantity'], line['wooProductId'], line['wooVariationId'], line['wooStockOwnerId']) for line in sale.line_bindings}
                    and text == attachment.commerce_manifest_text and digest == attachment.commerce_manifest_hash
                    and attachment.attachment_proof == expected and order.woo_order_id == attachment.woo_order_id == int(seal.wooOrderId)
                    and local == {line.localOrderItemId: int(line.wooOrderItemId) for line in seal.lines}
                    and bindings == {(line.saleLineId, line.localOrderItemId, line.wooOrderItemId) for line in seal.lines}):
                result.update(state='attached_reserved', attachmentProof=deepcopy(attachment.attachment_proof), reason=None)
        except (ValueError, KeyError, TypeError, AttributeError):
            pass
        return result
