"""Immutable native commerce identities; canonical stock remains in ExternalSale."""
from sqlalchemy import CheckConstraint, ForeignKey, Integer, JSON, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base


class ExternalSaleAttachment(Base):
    __tablename__ = 'external_sale_attachments'

    sale_id: Mapped[str] = mapped_column(String(36), ForeignKey('external_sales.external_sale_id'), primary_key=True)
    woo_order_id: Mapped[int] = mapped_column(Integer, unique=True, nullable=False)
    commerce_manifest_text: Mapped[str] = mapped_column(Text, nullable=False)
    commerce_manifest_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    attachment_proof: Mapped[dict] = mapped_column(JSON, nullable=False)

    __table_args__ = (CheckConstraint('woo_order_id > 0', name='ck_sale_attachment_woo_id'),)


class ExternalSaleCommerceLine(Base):
    __tablename__ = 'external_sale_commerce_lines'

    local_order_item_id: Mapped[int] = mapped_column(ForeignKey('order_items.id'), primary_key=True)
    sale_id: Mapped[str] = mapped_column(String(36), ForeignKey('external_sale_attachments.sale_id'), nullable=False)
    sale_line_id: Mapped[str] = mapped_column(String(120), nullable=False)
    woo_order_item_id: Mapped[int] = mapped_column(Integer, unique=True, nullable=False)

    __table_args__ = (
        UniqueConstraint('sale_id', 'sale_line_id'),
        CheckConstraint('woo_order_item_id > 0', name='ck_sale_commerce_line_woo_id'),
    )
