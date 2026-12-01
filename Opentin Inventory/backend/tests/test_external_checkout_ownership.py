from datetime import datetime, timezone
from decimal import Decimal

from fastapi import HTTPException
import pytest
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.models import InventoryItem, InventoryItemLocation, Order, OrderItem
from app.schemas.allocations import AllocationLineRequest, AllocationRequest
from app.schemas.fulfillments import FulfillmentRequest
from app.schemas.orders import CompletedOrderPickRecoveryRequest, CompletedOrderRecordPickedRequest, OrderLineAddRequest, OrderLineRemoveRequest, OrderSubstitutionRequest, WooOrderReconcileRequest, WooOrderStatusActionRequest
from app.schemas.picks import PickLineRequest, PickRequest, PickScanRequest
from app.services import allocations, fulfillments, order_actions, order_workflow, picks
from tests.test_external_checkout_core import ACTOR, command, counts, reserve, seed_stock, stock_engine


class NoRemoteCalls:
    def __getattr__(self, name):
        raise AssertionError('Ownership guard must precede remote client access: ' + name)


@pytest.mark.parametrize('origin', ['counter', 'website'])
@pytest.mark.parametrize('family', ['allocation-order', 'allocation-line', 'pick-order', 'pick-line', 'unpick', 'fulfillment',
    'auto', 'complete-picked', 'complete-without', 'release-line', 'release-unpicked', 'apply-plan', 'substitute', 'add',
    'remove', 'prepare-recovery', 'record-picked', 'record-bulk', 'cancel-guard', 'complete-once', 'scan', 'live-status', 'reconcile'])
def test_shared_public_entry_families_cannot_mutate_associated_order_with_guessed_ids_or_flags(stock_engine, origin, family):
    proof = reserve(stock_engine, command(), origin=origin)
    order_id, line_id = int(proof['localOrderId']), int(proof['lines'][0]['localOrderItemId'])
    with Session(stock_engine) as db:
        order = db.get(Order, order_id)
        order.woo_order_id = 70001
        order.woo_status = 'processing'
        order.local_status = 'open'
        order.completion_status = 'open'
        row = db.get(OrderItem, line_id)
        row.quantity_ordered = row.ordered_qty = 3
        db.commit()
    with Session(stock_engine, autoflush=False) as db:
        before = counts(db)
        db.rollback()
        allocation = AllocationRequest(idempotency_key='B1-public-' + family, order_ids=[order_id], allow_partial=True,
            created_by=ACTOR).model_copy(update={'external_checkout': True, 'trusted': True, 'origin': 'website'})
        pick = PickRequest(idempotency_key='B1-public-' + family, order_ids=[order_id], allow_partial=True, created_by=ACTOR)
        remote = NoRemoteCalls()
        functions = {
            'allocation-order': lambda: allocations.commit_allocation(db, allocation),
            'allocation-line': lambda: allocations.commit_allocation(db, allocation.model_copy(update={'order_ids': [], 'lines':
                [AllocationLineRequest(order_line_id=line_id, quantity_to_allocate=1)]})),
            'pick-order': lambda: picks.commit_pick(db, pick),
            'pick-line': lambda: picks.commit_pick(db, pick.model_copy(update={'order_ids': [], 'lines':
                [PickLineRequest(order_line_id=line_id, quantity_to_pick=1)]})),
            'unpick': lambda: picks.unpick_orders(db, [order_id], idempotency_key='B1-public-unpick'),
            'fulfillment': lambda: fulfillments.commit_fulfillment(db, FulfillmentRequest(idempotency_key='B1-public-fulfill', order_ids=[order_id])),
            'auto': lambda: order_workflow.auto_allocate_order_if_possible(db, order_id),
            'complete-picked': lambda: order_workflow.complete_picked_order(db, order_id),
            'complete-without': lambda: order_workflow.complete_order_without_stock_reduction(db, order_id, 'synthetic'),
            'release-line': lambda: order_workflow.release_line_allocations(db, db.get(Order, order_id), db.get(OrderItem, line_id), Decimal(1), 'synthetic', 'synthetic'),
            'release-unpicked': lambda: order_workflow.release_unpicked_allocations(db, db.get(Order, order_id), 'synthetic', 'synthetic'),
            'apply-plan': lambda: order_workflow.apply_order_allocation_plan(db, db.get(Order, order_id),
                [order_workflow.AllocationPlanEntry(line_id, 1, 1, Decimal(1))], source='external-checkout'),
            'substitute': lambda: order_actions.substitute_order_line(db, order_id, line_id,
                OrderSubstitutionRequest(idempotency_key='B1-public-sub', replacement_inventory_item_id=1), actor=ACTOR),
            'add': lambda: order_actions.add_local_order_line(db, order_id,
                OrderLineAddRequest(idempotency_key='B1-public-add', inventory_item_id=1, quantity=1), actor=ACTOR),
            'remove': lambda: order_actions.remove_local_order_line(db, order_id, line_id,
                OrderLineRemoveRequest(idempotency_key='B1-public-remove'), actor=ACTOR),
            'prepare-recovery': lambda: order_actions.prepare_completed_order_for_picking(db, remote, order_id,
                CompletedOrderPickRecoveryRequest(idempotency_key='B1-public-prepare', reason='synthetic'), actor=ACTOR),
            'record-picked': lambda: order_actions.record_completed_order_picked(db, remote, order_id,
                reason='synthetic', idempotency_key='B1-public-record', actor=ACTOR),
            'record-bulk': lambda: order_actions.record_completed_orders_picked(db, Settings(_env_file=None), remote,
                CompletedOrderRecordPickedRequest(idempotency_key='B1-public-bulk', order_ids=[order_id], reason='synthetic'), actor=ACTOR),
            'cancel-guard': lambda: order_actions.begin_cancellation_guard(db, order_id,
                reason='synthetic', actor=ACTOR, idempotency_key='B1-public-cancel'),
            'complete-once': lambda: order_actions.complete_local_order_once(db, order_id, 'complete_without_picking', 'synthetic', ACTOR),
            'scan': lambda: picks.commit_scan(db, order_id, PickScanRequest(idempotency_key='B1-public-scan', sku_or_barcode='B1-1', quantity=1)),
            'live-status': lambda: order_actions.change_live_woo_order_status(db, Settings(_env_file=None), remote, 70001,
                WooOrderStatusActionRequest(idempotency_key='B1-public-status', target_status='cancelled', reason='synthetic'), actor=ACTOR),
            'reconcile': lambda: order_actions.reconcile_live_woo_order(db, remote, 70001,
                WooOrderReconcileRequest(idempotency_key='B1-public-reconcile'), actor=ACTOR),
        }
        try:
            result = functions[family]()
        except HTTPException as error:
            assert error.status_code == 409 and error.detail['code'] == 'external_checkout_owned'
        else:
            errors = result.get('errors', []) if isinstance(result, dict) else result.errors
            assert any('external_checkout_owned' in str(error) for error in errors), result
        db.rollback()
    with Session(stock_engine) as db:
        assert counts(db) == before
        assert db.get(InventoryItem, 1).in_stock == 5 and db.get(InventoryItem, 1).allocated == 2
        assert db.get(InventoryItemLocation, 1).allocated == 2


def test_fifo_skips_counter_and_unpaid_website_but_keeps_oldest_ordinary_partial_semantics(stock_engine):
    first = reserve(stock_engine, command())
    second = reserve(stock_engine, command(), origin='website')
    with Session(stock_engine) as db:
        for proof in [first, second]:
            order = db.get(Order, int(proof['localOrderId']))
            order.woo_status = 'processing'
            order.local_status = 'open'
            order.completion_status = 'open'
            db.get(OrderItem, int(proof['lines'][0]['localOrderItemId'])).quantity_ordered = 3
        ordinary = Order(woo_order_id=70002, woo_status='processing', local_status='open', completion_status='open',
            date_created=datetime(2020, 1, 1, tzinfo=timezone.utc))
        ordinary.items.append(OrderItem(inventory_item_id=1, quantity_ordered=3, ordered_qty=3, matched_status='matched'))
        db.add(ordinary)
        db.commit()
        result = order_workflow.auto_allocate_processing_orders_fifo(db, commit=True)
        assert result['attempted_orders'] == 1 and result['partially_allocated_orders'] == 1
        assert ordinary.items[0].quantity_allocated == 1
        assert db.get(InventoryItem, 1).allocated == 5 and db.get(InventoryItem, 1).in_stock == 5
        assert all(db.get(OrderItem, int(proof['lines'][0]['localOrderItemId'])).quantity_allocated == 2 for proof in [first, second])
