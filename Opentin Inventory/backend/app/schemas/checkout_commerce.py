"""Closed native-priced commerce seal; no payment or tax calculation authority."""
from decimal import Decimal
from typing import Annotated, Literal

from pydantic import AfterValidator, Field, StringConstraints, TypeAdapter, model_validator

from app.schemas.external_checkout import (
    Environment, ExpectedAuthority, Identifier, ReservationLine, StableLine, StrictContract, canonical_uuid,
)

Id = Annotated[Identifier, AfterValidator(ReservationLine.integer_storage_bound)]
UUID = Annotated[str, AfterValidator(canonical_uuid)]
Hash = Annotated[str, StringConstraints(pattern=r'^[0-9a-f]{64}$')]
Cents = Annotated[int, Field(ge=0, le=100000000)]
SignedCents = Annotated[int, Field(ge=-100000000, le=100000000)]
Text200 = Annotated[str, Field(max_length=200)]
Text80 = Annotated[str, Field(max_length=80)]
Text40 = Annotated[str, Field(max_length=40)]


def native_decimal(value: str) -> str:
    if value == '-0.000000' or abs(Decimal(value)) > 1000000:
        raise ValueError('Native tax decimal is outside the canonical bound.')
    return value


NativeDecimal = Annotated[str, StringConstraints(pattern=r'^-?(0|[1-9][0-9]{0,6})\.[0-9]{6}$'), AfterValidator(native_decimal)]


class Jurisdiction(StrictContract):
    country: str = Field(max_length=2)
    state: Text80
    postcode: Text40
    city: str = Field(max_length=120)


class TaxContext(StrictContract):
    basis: Literal['store_base_address', 'native_order']
    pricesIncludeTax: bool
    roundAtSubtotal: bool
    taxableLocation: Jurisdiction
    billingJurisdiction: Jurisdiction
    shippingJurisdiction: Jurisdiction


class NativeTotals(StrictContract):
    subtotalCents: Cents
    discountCents: Cents
    discountTaxCents: Cents
    shippingCents: Cents
    shippingTaxCents: Cents
    cartTaxCents: SignedCents
    taxCents: SignedCents
    feeCents: SignedCents
    totalCents: int = Field(ge=1, le=100000000)
    roundingAdjustmentCents: int = Field(ge=-300, le=300)


class RateAmount(StrictContract):
    rateId: Id
    amount: NativeDecimal


Rates = Annotated[list[RateAmount], Field(max_length=100)]


class TotalTaxes(StrictContract):
    total: Rates


class ProductTaxes(TotalTaxes):
    subtotal: Rates


class ProductLine(StrictContract):
    saleLineId: StableLine
    localOrderItemId: Id
    wooOrderItemId: Id
    wooProductId: Id
    wooVariationId: Id | None
    wooStockOwnerId: Id
    quantity: int = Field(ge=1, le=1000)
    taxClass: Text200
    subtotalCents: Cents
    totalCents: Cents
    subtotalTaxCents: Cents
    taxCents: Cents
    taxes: ProductTaxes


class TaxLine(StrictContract):
    wooOrderItemId: Id
    rateId: Id
    tax: NativeDecimal
    shippingTax: NativeDecimal


class ShippingLine(StrictContract):
    wooOrderItemId: Id
    methodId: Text80
    instanceId: Text40
    totalCents: Cents
    taxCents: Cents
    taxes: TotalTaxes


class FeeLine(StrictContract):
    wooOrderItemId: Id
    name: Text200
    taxClass: Text200
    taxStatus: Literal['taxable', 'none']
    totalCents: SignedCents
    taxCents: SignedCents
    taxes: TotalTaxes


class CouponLine(StrictContract):
    wooOrderItemId: Id
    code: Text200
    discountCents: Cents
    discountTaxCents: Cents


class CommerceSeal(StrictContract):
    contract: Literal['opentin.checkout-commerce']
    version: int = Field(ge=2, le=2)
    stockMode: Literal['external_fastapi']
    origin: Literal['counter', 'website']
    saleId: UUID
    authority: ExpectedAuthority
    commerceInstanceId: UUID
    environment: Environment
    stockManifestHash: Hash
    reservationProofId: str
    localOrderId: Id
    wooOrderId: Id
    createdVia: str = Field(min_length=1, max_length=80)
    paymentMethod: str = Field(pattern=r'^[a-z0-9_:-]{1,80}$')
    paymentMode: Literal['prod', 'test']
    currency: Literal['CAD']
    totals: NativeTotals
    taxContext: TaxContext
    lines: list[ProductLine] = Field(min_length=1, max_length=100)
    taxLines: list[TaxLine] = Field(max_length=100)
    shippingLines: list[ShippingLine] = Field(max_length=100)
    feeLines: list[FeeLine] = Field(max_length=100)
    couponLines: list[CouponLine] = Field(max_length=100)

    @model_validator(mode='after')
    def native_consistency(self):
        t, n = self.totals, len(self.lines)
        extras = [*self.taxLines, *self.shippingLines, *self.feeLines, *self.couponLines]
        ids = [line.wooOrderItemId for line in [*self.lines, *extras]]
        if (len(extras) > 100 or len(ids) != len(set(ids))
                or len({line.saleLineId for line in self.lines}) != n
                or len({line.localOrderItemId for line in self.lines}) != n
                or self.reservationProofId != f'checkout:{self.saleId}:reserve'):
            raise ValueError('Native identities and reservation coverage must be exact and unique.')
        rates = {line.rateId for line in self.taxLines}
        if len(rates) != len(self.taxLines):
            raise ValueError('Native tax-line rates must be unique.')
        arrays = [line.taxes.total for line in [*self.lines, *self.shippingLines, *self.feeLines]]
        arrays += [line.taxes.subtotal for line in self.lines]
        if sum(map(len, arrays)) > 400:
            raise ValueError('Native rate collection exceeds the bound.')
        for array in arrays:
            if len({rate.rateId for rate in array}) != len(array) or any(rate.rateId not in rates for rate in array):
                raise ValueError('Native rates must reference unique tax lines.')
        for tax in self.taxLines:
            for source, field in [([*self.lines, *self.feeLines], 'tax'), (self.shippingLines, 'shippingTax')]:
                values = [Decimal(rate.amount) for line in source for rate in line.taxes.total if rate.rateId == tax.rateId]
                # Native per-line/subtotal rounding differs; bound cents without recomputing tax rates.
                if abs(sum(values) - Decimal(getattr(tax, field))) > len(values) * Decimal('.010001'):
                    raise ValueError('Native tax-line and rate-array amounts disagree.')
        for line in [*self.lines, *self.shippingLines, *self.feeLines]:
            if abs(sum(Decimal(rate.amount) * 100 for rate in line.taxes.total) - line.taxCents) > len(line.taxes.total):
                raise ValueError('Native line tax cents and rate arrays disagree.')
        for line in self.lines:
            if abs(sum(Decimal(rate.amount) * 100 for rate in line.taxes.subtotal) - line.subtotalTaxCents) > len(line.taxes.subtotal):
                raise ValueError('Native subtotal tax cents and rate arrays disagree.')
        for line in [*self.lines, *self.shippingLines]:
            if any(Decimal(rate.amount) < 0 for rate in line.taxes.total):
                raise ValueError('Product and shipping tax cannot be negative.')
        if (any(Decimal(rate.amount) < 0 for line in self.lines for rate in line.taxes.subtotal)
                or any(Decimal(line.shippingTax) < 0 for line in self.taxLines)
                or any(line.totalCents > line.subtotalCents for line in self.lines)
                or t.taxCents != t.cartTaxCents + t.shippingTaxCents
                or not (len(self.taxContext.taxableLocation.country) == 2 and self.taxContext.taxableLocation.country.isascii()
                    and self.taxContext.taxableLocation.country.isupper() and self.taxContext.taxableLocation.country.isalpha())):
            raise ValueError('Native tax context or totals are inconsistent.')
        money_lines = [*self.lines, *self.feeLines, *self.shippingLines]
        for source, header, tax_field in [([*self.lines, *self.feeLines], t.cartTaxCents, 'tax'),
                (self.shippingLines, t.shippingTaxCents, 'shippingTax')]:
            rate_count = sum(len(line.taxes.total) for line in source)
            if (abs(sum(line.taxCents for line in source) - header) > rate_count
                    or abs(sum(Decimal(getattr(tax, tax_field)) * 100 for tax in self.taxLines) - header) > len(self.taxLines)):
                raise ValueError('Native cart/shipping tax headers and corresponding facts disagree.')
        discount_rate_count = sum(len(line.taxes.subtotal) + len(line.taxes.total) for line in self.lines)
        native_discount_tax = sum(Decimal(rate.amount) * 100 for line in self.lines for rate in line.taxes.subtotal)
        native_discount_tax -= sum(Decimal(rate.amount) * 100 for line in self.lines for rate in line.taxes.total)
        if (abs(sum(line.subtotalTaxCents - line.taxCents for line in self.lines) - t.discountTaxCents) > discount_rate_count
                or abs(native_discount_tax - t.discountTaxCents) > discount_rate_count):
            raise ValueError('Native discount tax and product before/after tax facts disagree.')
        if (sum(line.totalCents for line in money_lines) + t.taxCents + t.roundingAdjustmentCents != t.totalCents
                or abs(t.roundingAdjustmentCents) > len(money_lines)
                or abs(sum(line.subtotalCents for line in self.lines) - t.subtotalCents) > n
                or abs(sum(line.taxCents for line in money_lines) - t.taxCents) > len(money_lines)
                or abs(sum(line.totalCents for line in self.feeLines) - t.feeCents) > len(self.feeLines)
                or abs(sum(line.totalCents for line in self.shippingLines) - t.shippingCents) > len(self.shippingLines)
                or abs(sum(line.subtotalCents - line.totalCents for line in self.lines) - t.discountCents) > 2 * n):
            raise ValueError('Native priced lines and order totals disagree.')
        return self


class CounterCommerce(CommerceSeal):
    origin: Literal['counter']
    tenderMethod: Literal['card', 'cash', 'etransfer']
    quoteFingerprint: Hash

    @model_validator(mode='after')
    def counter_consistency(self):
        t = self.totals
        if (self.createdVia != 'opentin-minute-book' or self.taxContext.basis != 'store_base_address'
                or self.paymentMethod != {'card': 'woocommerce_payments', 'cash': 'opentin_mb_cash', 'etransfer': 'opentin_mb_etransfer'}[self.tenderMethod]
                or self.shippingLines or self.feeLines or self.couponLines
                or any([t.shippingCents, t.shippingTaxCents, t.feeCents, t.discountCents, t.discountTaxCents])
                or t.cartTaxCents < 0 or t.taxCents < 0 or t.subtotalCents + t.taxCents != t.totalCents
                or any(line.subtotalCents != line.totalCents for line in self.lines)
                or abs(t.roundingAdjustmentCents) > len(self.lines)):
            raise ValueError('Counter native quote contract changed.')
        return self


class WebsiteCommerce(CommerceSeal):
    origin: Literal['website']

    @model_validator(mode='after')
    def website_context(self):
        if self.taxContext.basis != 'native_order':
            raise ValueError('Website requires final native order context.')
        return self


NativeCommerce = Annotated[CounterCommerce | WebsiteCommerce, Field(discriminator='origin')]
COMMERCE = TypeAdapter(NativeCommerce)


class AttachmentRequest(StrictContract):
    contract: Literal['opentin.checkout-attachment']
    version: int = Field(ge=2, le=2)
    commerceManifestHash: Hash
    commerce: NativeCommerce


class StatusRequest(StrictContract):
    contract: Literal['opentin.checkout-status-request']
    version: int = Field(ge=2, le=2)
    saleId: UUID
    expectedAuthority: ExpectedAuthority
    commerceInstanceId: UUID
    environment: Environment
