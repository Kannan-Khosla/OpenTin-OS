"""Authenticated counter receipts; browser paid flags are never stock authority."""
from typing import Annotated, Literal

from pydantic import Field, model_validator

from app.schemas.checkout_commerce import Cents, Hash, Id, UUID
from app.schemas.external_checkout import Environment, ExpectedAuthority, StableLine, StrictContract


class PaymentReceipt(StrictContract):
    kind: str
    receiptId: StableLine
    wooOrderId: Id
    currency: Literal['CAD']
    amountCents: int = Field(ge=1, le=100000000)
    paidAt: str = Field(min_length=1, max_length=80)
    paymentStatus: Literal['paid']
    paymentVerified: bool
    refundedCents: int = Field(ge=0, le=0)
    refunds: list = Field(max_length=0)

    @model_validator(mode='after')
    def verified(self):
        if self.paymentVerified is not True:
            raise ValueError('A verified paid receipt is required.')
        return self


class LocalTestCapture(PaymentReceipt):
    kind: Literal['local_test_capture']


class RecordedCash(PaymentReceipt):
    kind: Literal['recorded_cash']
    recordedMethod: Literal['cash']
    cashReceivedCents: Cents
    changeCents: Cents


class RecordedTransfer(PaymentReceipt):
    kind: Literal['recorded_etransfer']
    recordedMethod: Literal['etransfer']
    reference: str = Field(min_length=1, max_length=120)


class ModeContext(StrictContract):
    siteId: UUID
    accountId: str = Field(min_length=1, max_length=120)
    mode: Literal['prod', 'test']
    authenticated: bool


class WooPaymentsCapture(PaymentReceipt):
    kind: Literal['woopayments_captured']
    adapterVersion: Literal['woopayments-11.3.0']
    intentId: str = Field(min_length=1, max_length=120)
    transactionId: str = Field(min_length=1, max_length=120)
    chargeIntentId: str = Field(min_length=1, max_length=120)
    intentStatus: Literal['succeeded']
    requestedAmountCents: Cents
    capturedAmountCents: Cents
    chargeId: str = Field(min_length=1, max_length=120)
    chargeCurrency: Literal['CAD']
    chargeCaptured: bool
    chargePaid: bool
    chargeStatus: Literal['succeeded']
    initialRefundAmountCents: int = Field(ge=0, le=0)
    initialRefunded: bool
    initialRefunds: list = Field(max_length=0)
    modeContext: ModeContext
    frozenMode: Literal['prod', 'test']
    observedMode: Literal['prod', 'test']
    frozenEnvironment: Environment
    currentEnvironment: Environment


Receipt = Annotated[LocalTestCapture | RecordedCash | RecordedTransfer | WooPaymentsCapture, Field(discriminator='kind')]


class HandoffRequest(StrictContract):
    sale_id: UUID = Field(alias='saleId')
    expected_authority: ExpectedAuthority = Field(alias='expectedAuthority')
    commerce_instance_id: UUID = Field(alias='commerceInstanceId')
    environment: Environment
    commerce_manifest_hash: Hash = Field(alias='commerceManifestHash')
    payment: Receipt
