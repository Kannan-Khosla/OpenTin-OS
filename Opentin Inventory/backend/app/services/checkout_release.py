"""Release a counter reservation only after the merchant closes a never-attempted payment."""
from copy import deepcopy
import json
from typing import Literal

from pydantic import Field
from sqlalchemy.engine import Engine

from app.models.external_checkout import ExternalSale
from app.models.checkout_commerce import ExternalSaleAttachment
from app.schemas.external_checkout import StrictContract,ExpectedAuthority,Environment
from app.schemas.checkout_commerce import UUID,Id,Hash,COMMERCE
from app.services.checkout_handoff import service_origin
from app.services.checkout_commerce import _read,_live_bindings,canonical_commerce
from app.services.external_checkout import _validate_expected_authority
from app.services.external_order_ownership import verified_checkout_scope
from app.services.location_inventory import lock_stock_mutation_scope
from app.services.woocommerce_orders import acquire_order_import_transaction_lock
from app.services.order_workflow import release_unpicked_allocations,sync_order_workflow_statuses
from app.services.stock_mutation_guard import begin_stock_mutation,complete_stock_mutation


class Cancellation(StrictContract):
    contract: Literal['opentin.checkout-cancellation']
    version: Literal[1]
    saleId: UUID
    wooOrderId: Id
    commerceManifestHash: Hash
    state: Literal['cancelled']
    unpaidVerified: Literal[True]
    providerAttempted: Literal[False]
    intentId: None
    transactionId: None


class ReleaseRequest(StrictContract):
    sale_id: UUID=Field(alias='saleId')
    expected_authority: ExpectedAuthority=Field(alias='expectedAuthority')
    commerce_instance_id: UUID=Field(alias='commerceInstanceId')
    environment: Environment
    commerce_manifest_hash: Hash=Field(alias='commerceManifestHash')
    cancellation: Cancellation


def release_counter_sale(db,body,*,service,composition):
    if not isinstance(db.get_bind(),Engine) or db.in_transaction() or db.new or db.dirty or db.deleted:
        raise ValueError('Checkout release requires a clean Engine-bound Session.')
    if service_origin(service,'stock.release')!='counter':raise ValueError('Only counter stock authority may release this sale.')
    request=ReleaseRequest.model_validate(body)
    with db.begin():
        acquire_order_import_transaction_lock(db);lock_stock_mutation_scope(db)
        mutation,replay=begin_stock_mutation(db,'checkout_release',f'checkout:{request.sale_id}:release',
            {'request':request.model_dump(mode='json',by_alias=True),**vars(service)})
        if replay is not None:return deepcopy(replay)
        _validate_expected_authority(db,request,composition)
        sale=_read(db,ExternalSale,external_sale_id=request.sale_id,lock=True)
        attachment=_read(db,ExternalSaleAttachment,sale_id=request.sale_id,lock=True)
        if sale is None or attachment is None or sale.origin!='counter' or sale.state!='reserved':
            raise ValueError('Release requires the exact attached, unfulfilled counter reservation.')
        seal=COMMERCE.validate_python(json.loads(attachment.commerce_manifest_text),strict=True)
        _,digest=canonical_commerce(seal.model_dump(by_alias=True))
        c=request.cancellation
        if (digest!=request.commerce_manifest_hash or digest!=attachment.commerce_manifest_hash or c.saleId!=sale.external_sale_id
            or c.wooOrderId!=seal.wooOrderId or c.commerceManifestHash!=digest or seal.tenderMethod!='card'):
            raise ValueError('The cancellation does not match the exact attached counter sale.')
        order,lines=_live_bindings(db,sale,seal,attached=True)
        if order.date_paid or any(line.quantity_picked or line.quantity_fulfilled or line.quantity_stock_reduced for line in order.items):
            raise ValueError('A paid or physically processed sale cannot be released as unpaid.')
        with verified_checkout_scope(db,sale):
            quantity=release_unpicked_allocations(db,order,'Verified native unpaid counter cancellation.','checkout_release',created_by=service.actor_id)
        if quantity!=sum(line.quantity for line in seal.lines):raise ValueError('The complete original reservation must be released atomically.')
        order.woo_status=order.local_status=order.completion_status='cancelled'
        sync_order_workflow_statuses(order);sale.state='cancelled'
        proof={'contract':'opentin.checkout-release','version':1,'proofId':f'checkout:{request.sale_id}:release',
            'state':'cancelled','saleId':request.sale_id,'localOrderId':str(order.id),'wooOrderId':seal.wooOrderId,
            'commerceManifestHash':digest,'quantityReleased':int(quantity)}
        complete_stock_mutation(mutation,proof);db.flush();return deepcopy(proof)
