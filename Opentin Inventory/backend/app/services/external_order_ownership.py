"""Associated checkout orders have no public stock mutation owner in B1."""
from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session
from contextlib import contextmanager

from app.models.external_checkout import ExternalSale
from app.models.orders import Order, OrderItem

_CHECKOUT_SCOPE_MARKER = object()


def checkout_scope(db):
    scope = db.info.get('_verified_checkout_handoff')
    return scope if isinstance(scope, tuple) and len(scope) == 3 and scope[0] is _CHECKOUT_SCOPE_MARKER else None


@contextmanager
def verified_checkout_scope(db, sale):
    if checkout_scope(db) is not None or not db.in_transaction():
        raise ValueError('Checkout stock scope requires its verified owning transaction.')
    db.info['_verified_checkout_handoff'] = (_CHECKOUT_SCOPE_MARKER, sale.external_sale_id, sale.local_order_id)
    try:
        yield
    finally:
        db.info.pop('_verified_checkout_handoff', None)


def checkout_step_operation(db, operation, key, payload):
    scope = checkout_scope(db)
    step = operation.removeprefix('checkout_')
    data = payload.model_dump() if hasattr(payload, 'model_dump') else payload
    if (scope is None or key != f'checkout:{scope[1]}:{step}' or data.get('order_ids') != [scope[2]] or data.get('lines')):
        raise ValueError('Private checkout step identities require the verified exact order scope.')
    return 'checkout_' + step


def assert_public_order_mutation(db: Session, order_ids=(), *, line_ids=(), woo_order_ids=()) -> None:
    selected = set(order_ids)
    if line_ids:
        selected.update(db.scalars(select(OrderItem.order_id).where(OrderItem.id.in_(line_ids))).all())
    if woo_order_ids:
        selected.update(db.scalars(select(Order.id).where(Order.woo_order_id.in_(woo_order_ids))).all())
    scope = checkout_scope(db)
    if scope and selected == {scope[2]} and db.scalar(select(ExternalSale.external_sale_id)
            .where(ExternalSale.local_order_id == scope[2])) == scope[1]:
        return
    if selected and db.scalar(select(ExternalSale.external_sale_id)
            .where(ExternalSale.local_order_id.in_(selected)).limit(1)) is not None:
        raise HTTPException(status_code=409, detail={'code': 'external_checkout_owned',
            'message': 'This checkout order is owned by its private stock handoff workflow.'})
