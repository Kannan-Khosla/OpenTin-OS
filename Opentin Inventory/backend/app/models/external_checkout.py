"""Dormant checkout stock ownership; no activation or lifecycle endpoint."""
from sqlalchemy import Boolean, CheckConstraint, ForeignKey, Integer, JSON, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base


class ExternalStockAuthority(Base):
    __tablename__ = 'external_stock_authority'

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=False)
    instance_id: Mapped[str] = mapped_column(String(36), nullable=False)
    generation: Mapped[int] = mapped_column(Integer, nullable=False)
    commerce_instance_id: Mapped[str] = mapped_column(String(36), nullable=False)
    environment: Mapped[str] = mapped_column(String(40), nullable=False)
    active: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)

    __table_args__ = (
        CheckConstraint('id = 1', name='ck_external_stock_authority_singleton'),
        CheckConstraint('generation > 0', name='ck_external_stock_authority_generation'),
    )


class ExternalSale(Base):
    __tablename__ = 'external_sales'

    external_sale_id: Mapped[str] = mapped_column(String(36), primary_key=True)
    local_order_id: Mapped[int] = mapped_column(ForeignKey('orders.id'), unique=True, nullable=False)
    authority_instance_id: Mapped[str] = mapped_column(String(36), nullable=False)
    authority_generation: Mapped[int] = mapped_column(Integer, nullable=False)
    commerce_instance_id: Mapped[str] = mapped_column(String(36), nullable=False)
    environment: Mapped[str] = mapped_column(String(40), nullable=False)
    origin: Mapped[str] = mapped_column(String(16), nullable=False)
    state: Mapped[str] = mapped_column(String(32), nullable=False)
    stock_manifest_text: Mapped[str] = mapped_column(Text, nullable=False)
    stock_manifest_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    line_bindings: Mapped[list[dict]] = mapped_column(JSON, nullable=False)
    allocation_id: Mapped[int] = mapped_column(ForeignKey('allocations.id'), unique=True, nullable=False)
    reservation_proof: Mapped[dict] = mapped_column(JSON, nullable=False)

    __table_args__ = (
        CheckConstraint("origin = 'counter' OR origin = 'website'", name='ck_external_sales_origin'),
        CheckConstraint('authority_generation > 0', name='ck_external_sales_generation'),
    )
