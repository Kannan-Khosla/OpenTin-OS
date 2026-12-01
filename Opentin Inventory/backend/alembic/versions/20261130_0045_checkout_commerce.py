"""Add immutable commerce attachment identities; no activation or stock ledger."""
import importlib.util
from pathlib import Path

from alembic import op
import sqlalchemy as sa

revision = '20261130_0045'
down_revision = '20261130_0044'
branch_labels = None
depends_on = None


def _tables():
    metadata = sa.MetaData()
    sa.Table('external_sales', metadata, sa.Column('external_sale_id', sa.String(36), primary_key=True))
    sa.Table('order_items', metadata, sa.Column('id', sa.Integer, primary_key=True))
    attachments = sa.Table('external_sale_attachments', metadata,
        sa.Column('sale_id', sa.String(36), sa.ForeignKey('external_sales.external_sale_id'), primary_key=True),
        sa.Column('woo_order_id', sa.Integer, nullable=False, unique=True),
        sa.Column('commerce_manifest_text', sa.Text, nullable=False),
        sa.Column('commerce_manifest_hash', sa.String(64), nullable=False),
        sa.Column('attachment_proof', sa.JSON, nullable=False),
        sa.CheckConstraint('woo_order_id > 0', name='ck_sale_attachment_woo_id'))
    lines = sa.Table('external_sale_commerce_lines', metadata,
        sa.Column('local_order_item_id', sa.Integer, sa.ForeignKey('order_items.id'), primary_key=True),
        sa.Column('sale_id', sa.String(36), sa.ForeignKey('external_sale_attachments.sale_id'), nullable=False),
        sa.Column('sale_line_id', sa.String(120), nullable=False),
        sa.Column('woo_order_item_id', sa.Integer, nullable=False, unique=True),
        sa.UniqueConstraint('sale_id', 'sale_line_id'),
        sa.CheckConstraint('woo_order_item_id > 0', name='ck_sale_commerce_line_woo_id'))
    return attachments, lines


def upgrade():
    connection, tables = op.get_bind(), _tables()
    if not op.get_context().as_sql:
        # Reuse the immutable prior migration's bootstrap preflight, not current ORM metadata.
        spec = importlib.util.spec_from_file_location('checkout_canonical_0044', Path(__file__).with_name('20261130_0044_external_checkout.py'))
        previous = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(previous)
        inspector = sa.inspect(connection)
        for table in tables:
            if inspector.has_table(table.name) and not previous._canonical(connection, inspector, table):
                raise RuntimeError('Incompatible commerce attachment schema: ' + table.name)
        for table in tables:
            if not inspector.has_table(table.name):
                table.create(connection)
    else:
        for table in tables:
            table.create(connection)


def downgrade():
    op.drop_table('external_sale_commerce_lines')
    op.drop_table('external_sale_attachments')
