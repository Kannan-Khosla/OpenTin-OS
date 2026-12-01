"""Counter-only authenticated receipt -> canonical pick/fulfillment in one transaction."""
from copy import deepcopy
from datetime import datetime
from decimal import Decimal, ROUND_FLOOR
import json
import re

from sqlalchemy import select
from sqlalchemy.engine import Engine

from app.models import InventoryAuditEvent, InventoryItem, InventoryItemLocation, InventoryLocation, PickLine, StockMutationRequest, WooItemMapping
from app.models.external_checkout import ExternalSale, ExternalStockAuthority
from app.models.checkout_commerce import ExternalSaleAttachment
from app.schemas.checkout_commerce import COMMERCE
from app.schemas.checkout_handoff import HandoffRequest
from app.schemas.external_checkout import canonical_uuid
from app.schemas.picks import PickRequest
from app.schemas.fulfillments import FulfillmentRequest
from app.services.checkout_commerce import _live_bindings, _read, _saved, _proof, canonical_commerce
from app.services.external_checkout import StockComposition, _validate_expected_authority
from app.services.external_order_ownership import verified_checkout_scope
from app.services.private_service import ServiceContext, SERVICE_OPERATIONS
from app.services.stock_mutation_guard import begin_stock_mutation, complete_stock_mutation
from app.services.location_inventory import lock_stock_mutation_scope
from app.services.woocommerce_orders import acquire_order_import_transaction_lock
from app.services.picks import commit_pick
from app.services.fulfillments import commit_fulfillment
from app.services.order_workflow import complete_picked_order, sync_order_workflow_statuses


def service_origin(service, operation):
    if (not isinstance(service, ServiceContext) or service.operation != operation
            or SERVICE_OPERATIONS.get((service.method, service.path)) != operation
            or not isinstance(service.body_sha256, str) or not re.fullmatch('[0-9a-f]{64}', service.body_sha256)):
        raise ValueError('Exact authenticated checkout service context required.')
    canonical_uuid(service.actor_id)
    if (service.service, service.purpose, service.actor_type) == ('opentin-books-counter', 'stock.counter', 'human'):
        return 'counter'
    if (service.service, service.purpose, service.actor_type) == ('opentin-woocommerce-website', 'stock.website', 'service'):
        return 'website'
    raise ValueError('This service principal has no checkout stock authority.')


def _receipt(request, seal, *, test_payments, app_env, payment_account_id):
    p = request.payment
    if p.wooOrderId != seal.wooOrderId or p.amountCents != seal.totals.totalCents:
        raise ValueError('Receipt does not match the exact attached native order and amount.')
    try:
        paid_at = datetime.fromisoformat(p.paidAt.replace('Z', '+00:00'))
        if paid_at.tzinfo is None: raise ValueError
    except ValueError:
        raise ValueError('Receipt paidAt must have an explicit timezone.') from None
    if p.kind == 'local_test_capture':
        if test_payments is not True or request.environment != 'local_test' or app_env not in {'test', 'local'}:
            raise ValueError('Local test capture is unavailable outside the explicit local test composition.')
    elif p.kind == 'recorded_cash':
        if seal.tenderMethod != 'cash' or p.cashReceivedCents - p.changeCents != p.amountCents:
            raise ValueError('Recorded cash does not match the sealed tender and change.')
    elif p.kind == 'recorded_etransfer':
        if seal.tenderMethod != 'etransfer' or not p.reference.strip():
            raise ValueError('Recorded transfer does not match the sealed tender.')
    else:
        if (seal.tenderMethod != 'card' or seal.paymentMethod != 'woocommerce_payments'
                or not (p.intentId == p.transactionId == p.chargeIntentId)
                or p.requestedAmountCents != p.amountCents or p.capturedAmountCents != p.amountCents
                or not p.chargeCaptured or not p.chargePaid or p.initialRefunded
                or not p.modeContext.authenticated or not payment_account_id or p.modeContext.accountId != payment_account_id
                or p.modeContext.siteId != request.commerce_instance_id
                or not (p.modeContext.mode == p.frozenMode == p.observedMode == seal.paymentMode)
                or not (p.frozenEnvironment == p.currentEnvironment == request.environment == seal.environment)
                or p.frozenMode == 'prod' and (request.environment != 'production' or app_env != 'production')
                or p.frozenMode == 'test' and request.environment not in {'test', 'local_test', 'development', 'local', 'staging'}):
            raise ValueError('Independent WooPayments capture facts or configured mode/account do not match.')
    return paid_at


def handoff_external_sale(db, body, *, service, composition, test_payments=False, app_env='production', payment_account_id=''):
    if not isinstance(db.get_bind(), Engine) or db.in_transaction() or db.new or db.dirty or db.deleted:
        raise ValueError('Handoff requires a clean Engine-bound Session.')
    request = HandoffRequest.model_validate(body)
    if service_origin(service, 'stock.handoff') != 'counter':
        raise ValueError('Website fulfillment is not part of counter handoff.')
    identity = {'request': request.model_dump(mode='json', by_alias=True), **vars(service)}
    with db.begin():
        acquire_order_import_transaction_lock(db)
        lock_stock_mutation_scope(db)
        mutation, replay = begin_stock_mutation(db, 'checkout_handoff', f'checkout:{request.sale_id}:handoff', identity)
        if replay is not None:
            return deepcopy(replay['proof'])
        _validate_expected_authority(db, request, composition)
        sale = _read(db, ExternalSale, external_sale_id=request.sale_id, lock=True)
        attachment = _read(db, ExternalSaleAttachment, sale_id=request.sale_id, lock=True)
        if sale is None or attachment is None or sale.origin != 'counter':
            raise ValueError('An exact attached counter reservation is required.')
        common, reserved = _saved(sale)
        seal = COMMERCE.validate_python(json.loads(attachment.commerce_manifest_text), strict=True)
        text, digest = canonical_commerce(seal.model_dump(by_alias=True))
        if (digest != request.commerce_manifest_hash or digest != attachment.commerce_manifest_hash
                or text != attachment.commerce_manifest_text or attachment.attachment_proof != _proof(sale, seal)
                or seal.saleId != sale.external_sale_id or seal.stockManifestHash != sale.stock_manifest_hash
                or seal.authority.model_dump(by_alias=True) != common['authority']
                or seal.commerceInstanceId != request.commerce_instance_id or seal.environment != request.environment):
            raise ValueError('Immutable attachment and handoff identity disagree.')
        order, lines = _live_bindings(db, sale, seal, attached=True)
        paid_at = _receipt(request, seal, test_payments=test_payments, app_env=app_env, payment_account_id=payment_account_id)
        duplicate = db.scalar(select(StockMutationRequest.id).where(StockMutationRequest.operation == 'checkout_handoff',
            StockMutationRequest.status == 'completed', StockMutationRequest.response_payload['paymentReceipt']['receiptId'].as_string() == request.payment.receiptId))
        if duplicate is not None: raise ValueError('Receipt identity is already attached to another handoff.')
        with verified_checkout_scope(db, sale):
            order.woo_status = 'processing'
            order.local_status = 'open'
            order.completion_status = 'open'
            order.date_paid = paid_at
            sync_order_workflow_statuses(order)
            db.flush()
            picked = commit_pick(db, PickRequest(order_ids=[order.id], idempotency_key=f'checkout:{request.sale_id}:pick', created_by=service.actor_id), commit=False)
            if picked.status != 'posted': raise ValueError('Canonical pick refused: ' + '; '.join(picked.errors))
            fulfilled = commit_fulfillment(db, FulfillmentRequest(order_ids=[order.id], idempotency_key=f'checkout:{request.sale_id}:fulfillment', created_by=service.actor_id), commit=False)
            if fulfilled.status != 'posted': raise ValueError('Canonical fulfillment refused: ' + '; '.join(fulfilled.errors))
            complete_picked_order(db, order.id, created_by=service.actor_id, commit=False, run_fifo=False)
        movements = [str(value) for value in db.scalars(select(PickLine.stock_movement_id).where(PickLine.pick_id == picked.pick_id).order_by(PickLine.id))]
        audits = [str(value) for value in db.scalars(select(InventoryAuditEvent.id).where(
            ((InventoryAuditEvent.reference_type == 'pick') & (InventoryAuditEvent.reference_id == picked.pick_id))
            | ((InventoryAuditEvent.reference_type == 'fulfillment') & (InventoryAuditEvent.reference_id == fulfilled.fulfillment_id))).order_by(InventoryAuditEvent.id))]
        proof = {'contract':'opentin.checkout-handoff','version':1,'proofId':f'checkout:{request.sale_id}:handoff',
            'saleId':request.sale_id,'localOrderId':str(order.id),'wooOrderId':seal.wooOrderId,
            'commerceManifestHash':digest,'state':'completed','pickId':str(picked.pick_id),
            'fulfillmentId':str(fulfilled.fulfillment_id),'stockMovementIds':movements,'auditEventIds':audits,
            'paymentReceiptId':request.payment.receiptId}
        complete_stock_mutation(mutation, {'proof':proof,'paymentReceipt':request.payment.model_dump(mode='json')})
        db.flush()
        return deepcopy(proof)


def checkout_catalogue(db, *, service, composition):
    service_origin(service, 'stock.catalogue')
    authority = _read(db, ExternalStockAuthority, id=1)
    if (not isinstance(composition, StockComposition) or authority is None or not authority.active
            or (authority.instance_id,authority.generation,authority.commerce_instance_id,authority.environment)
                != (composition.authority_instance_id,composition.generation,composition.commerce_instance_id,composition.environment)):
        raise ValueError('Checkout catalogue requires the active configured authority.')
    mappings = list(db.scalars(select(WooItemMapping).where(WooItemMapping.active.is_(True))))
    products=[]
    for item in db.scalars(select(InventoryItem).where(InventoryItem.active.is_(True),InventoryItem.non_inventory.is_(False),InventoryItem.woo_manage_stock.is_(True)).order_by(InventoryItem.id)):
        matches=[m for m in mappings if m.item_id==item.id]
        targets=[m for m in mappings if m.woo_product_id==item.woo_product_id and (m.woo_variation_id or None)==(item.woo_variation_id or None)]
        if (not item.woo_product_id or len(matches)!=1 or len(targets)!=1 or matches[0].id!=targets[0].id
                or item.woo_product_type != ('variation' if item.woo_variation_id else 'simple')): continue
        locations=[]
        for row,physical in db.execute(select(InventoryItemLocation,InventoryLocation).join(InventoryLocation,InventoryLocation.id==InventoryItemLocation.location_id)
                .where(InventoryItemLocation.inventory_item_id==item.id,InventoryItemLocation.active.is_(True),InventoryLocation.active.is_(True)).order_by(InventoryItemLocation.id)):
            locations.append({'id':str(row.id),'name':row.inventory_location or physical.location_code,
                'available':int(max(Decimal(0),row.sellable).to_integral_value(rounding=ROUND_FLOOR))})
        if not locations: continue
        price=getattr(item,'current_selling_price',None)
        cents=int(price*100) if price is not None and price*100==int(price*100) and 0<=price*100<=100000000 else None
        products.append({'inventoryItemId':str(item.id),'productId':str(item.woo_variation_id or item.woo_product_id),
            'wooProductId':str(item.woo_product_id),'wooVariationId':str(item.woo_variation_id) if item.woo_variation_id else None,
            'wooStockOwnerId':str(item.woo_variation_id or item.woo_product_id),'name':item.description or item.sku or '',
            'sku':item.sku or '', 'locations':locations,'available':sum(row['available'] for row in locations),'currentPriceCents':cents})
    result={'protocolVersion':1,'authority':{'system':'opentin-fastapi','instanceId':composition.authority_instance_id,'generation':composition.generation},
        'commerceInstanceId':composition.commerce_instance_id,'environment':composition.environment,'products':products}
    if len(json.dumps(result,ensure_ascii=False).encode())>65536:raise ValueError('Checkout catalogue exceeds its bounded response size.')
    return result
