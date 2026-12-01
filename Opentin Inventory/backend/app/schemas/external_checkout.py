"""Frozen expected authority assertions never select or activate authority."""
from typing import Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator, model_validator

Identifier = Annotated[str, StringConstraints(pattern=r'^[1-9][0-9]{0,9}$')]
StableLine = Annotated[str, StringConstraints(pattern=r'^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$')]
Environment = Annotated[str, StringConstraints(pattern=r'^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$')]


def canonical_uuid(value: str) -> str:
    if str(UUID(value)) != value:
        raise ValueError('A canonical lowercase UUID is required.')
    return value


class StrictContract(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)


class ExpectedAuthority(StrictContract):
    system: Literal['opentin-fastapi']
    instance_id: str = Field(alias='instanceId')
    generation: int = Field(ge=1, le=2147483647)

    _uuid = field_validator('instance_id')(canonical_uuid)


class ReservationLine(StrictContract):
    sale_line_id: StableLine = Field(alias='saleLineId')
    inventory_item_id: Identifier = Field(alias='inventoryItemId')
    inventory_item_location_id: Identifier = Field(alias='inventoryItemLocationId')
    woo_product_id: Identifier = Field(alias='wooProductId')
    woo_variation_id: Identifier | None = Field(alias='wooVariationId')
    woo_stock_owner_id: Identifier = Field(alias='wooStockOwnerId')
    quantity: int = Field(ge=1, le=1000)

    @field_validator('inventory_item_id', 'inventory_item_location_id', 'woo_product_id', 'woo_variation_id', 'woo_stock_owner_id')
    @classmethod
    def integer_storage_bound(cls, value):
        if value is not None and int(value) > 2147483647:
            raise ValueError('ID exceeds current Integer storage.')
        return value


class ReservationRequest(StrictContract):
    sale_id: str = Field(alias='saleId')
    expected_authority: ExpectedAuthority = Field(alias='expectedAuthority')
    commerce_instance_id: str = Field(alias='commerceInstanceId')
    environment: Environment
    lines: list[ReservationLine] = Field(min_length=1, max_length=100)

    _uuid = field_validator('sale_id', 'commerce_instance_id')(canonical_uuid)

    @model_validator(mode='after')
    def unique_lines(self):
        if len({line.sale_line_id for line in self.lines}) != len(self.lines):
            raise ValueError('saleLineId must be unique in the accepted manifest.')
        return self


class ReservationSegment(StrictContract):
    inventory_item_location_id: Identifier = Field(alias='inventoryItemLocationId')
    quantity: int = Field(ge=1, le=1000)

    @field_validator('inventory_item_location_id')
    @classmethod
    def integer_storage_bound(cls, value):
        return ReservationLine.integer_storage_bound(value)


class ReservationLineV2(StrictContract):
    sale_line_id: StableLine = Field(alias='saleLineId')
    inventory_item_id: Identifier = Field(alias='inventoryItemId')
    woo_product_id: Identifier = Field(alias='wooProductId')
    woo_variation_id: Identifier | None = Field(alias='wooVariationId')
    woo_stock_owner_id: Identifier = Field(alias='wooStockOwnerId')
    quantity: int = Field(ge=1, le=1000)
    segments: list[ReservationSegment] = Field(min_length=1, max_length=100)

    @field_validator('inventory_item_id', 'woo_product_id', 'woo_variation_id', 'woo_stock_owner_id')
    @classmethod
    def integer_storage_bound(cls, value):
        return ReservationLine.integer_storage_bound(value)

    @model_validator(mode='after')
    def exact_segments(self):
        if len({segment.inventory_item_location_id for segment in self.segments}) != len(self.segments):
            raise ValueError('Physical row IDs must be unique within a sale line.')
        if sum(segment.quantity for segment in self.segments) != self.quantity:
            raise ValueError('Segment quantities must exactly equal the sale line quantity.')
        return self


class ReservationRequestV2(ReservationRequest):
    contract: Literal['opentin.checkout-stock']
    version: int = Field(ge=2, le=2)
    lines: list[ReservationLineV2] = Field(min_length=1, max_length=100)

    @model_validator(mode='after')
    def bounded_segments(self):
        if sum(len(line.segments) for line in self.lines) > 100:
            raise ValueError('A reservation may contain at most 100 physical segments overall.')
        return self
