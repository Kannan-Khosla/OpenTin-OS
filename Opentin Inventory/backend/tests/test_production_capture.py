from dataclasses import replace

import pytest
from sqlalchemy.orm import Session

from app.models import InventoryItem
from app.models.external_checkout import ExternalStockAuthority
from app.services.external_checkout import reserve_external_sale
from app.services.checkout_commerce import attach_external_sale
from app.services.checkout_handoff import handoff_external_sale
from tests.test_external_checkout_core import stock_engine, composition, context as reserve_context
from tests.test_external_checkout_segments import add_segment_row, segmented_command
from tests.test_checkout_commerce import body_for, context, seal_for
from tests.test_checkout_handoff_postgres import receipt


@pytest.mark.parametrize('environment,app_env,accepted', [('production','production',True),('staging','production',False),('production','development',False)])
def test_production_capture_requires_the_matching_production_composition(stock_engine,environment,app_env,accepted):
    add_segment_row(stock_engine)
    with Session(stock_engine) as db:
        db.get(ExternalStockAuthority,1).environment=environment;db.commit()
    comp=composition(environment=environment);request=segmented_command(environment=environment)
    with Session(stock_engine) as db:
        reserved=reserve_external_sale(db,request,service=reserve_context(request),composition=comp)
    seal=seal_for(reserved);seal['paymentMode']='prod'
    attachment=body_for(seal)
    with Session(stock_engine) as db:attached=attach_external_sale(db,attachment,service=context(attachment),composition=comp)
    body={'saleId':reserved['saleId'],'expectedAuthority':reserved['authority'],'commerceInstanceId':reserved['commerceInstanceId'],
        'environment':environment,'commerceManifestHash':attached['commerceManifestHash'],
        'payment':{'receiptId':'production-offline-1','wooOrderId':attached['wooOrderId'],'currency':'CAD','amountCents':5250,
            'paidAt':'2026-11-30T12:00:00Z','paymentStatus':'paid','paymentVerified':True,'refundedCents':0,'refunds':[]}}
    receipt(body);body['payment'].update(frozenMode='prod',observedMode='prod',frozenEnvironment=environment,currentEnvironment=environment)
    body['payment']['modeContext']['mode']='prod'
    def apply():
        with Session(stock_engine) as db:
            return handoff_external_sale(db,body,service=replace(context(body),operation='stock.handoff',path='/_services/inventory/v1/handoffs'),
                composition=comp,app_env=app_env,payment_account_id='acct_local_fixture')
    if accepted:
        result=apply();assert result['state']=='completed';assert apply()==result
    else:
        with pytest.raises(ValueError,match='production|mode|capture'):apply()
        with Session(stock_engine) as db:assert db.get(InventoryItem,1).in_stock==5
