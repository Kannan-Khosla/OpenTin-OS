"""Add dormant external checkout authority and canonical association only."""
import re

from alembic import op
import sqlalchemy as sa

revision = '20261130_0044'
down_revision = '20261130_0043'
branch_labels = None
depends_on = None


def _tables():
    metadata = sa.MetaData()
    sa.Table('orders', metadata, sa.Column('id', sa.Integer, primary_key=True))
    sa.Table('allocations', metadata, sa.Column('id', sa.Integer, primary_key=True))
    authority = sa.Table('external_stock_authority', metadata,
        sa.Column('id', sa.Integer, primary_key=True, autoincrement=False),
        sa.Column('instance_id', sa.String(36), nullable=False),
        sa.Column('generation', sa.Integer, nullable=False),
        sa.Column('commerce_instance_id', sa.String(36), nullable=False),
        sa.Column('environment', sa.String(40), nullable=False),
        sa.Column('active', sa.Boolean, nullable=False),
        sa.CheckConstraint('id = 1', name='ck_external_stock_authority_singleton'),
        sa.CheckConstraint('generation > 0', name='ck_external_stock_authority_generation'))
    sales = sa.Table('external_sales', metadata,
        sa.Column('external_sale_id', sa.String(36), primary_key=True),
        sa.Column('local_order_id', sa.Integer, sa.ForeignKey('orders.id'), unique=True, nullable=False),
        sa.Column('authority_instance_id', sa.String(36), nullable=False),
        sa.Column('authority_generation', sa.Integer, nullable=False),
        sa.Column('commerce_instance_id', sa.String(36), nullable=False),
        sa.Column('environment', sa.String(40), nullable=False),
        sa.Column('origin', sa.String(16), nullable=False),
        sa.Column('state', sa.String(32), nullable=False),
        sa.Column('stock_manifest_text', sa.Text, nullable=False),
        sa.Column('stock_manifest_hash', sa.String(64), nullable=False),
        sa.Column('line_bindings', sa.JSON, nullable=False),
        sa.Column('allocation_id', sa.Integer, sa.ForeignKey('allocations.id'), unique=True, nullable=False),
        sa.Column('reservation_proof', sa.JSON, nullable=False),
        sa.CheckConstraint("origin = 'counter' OR origin = 'website'", name='ck_external_sales_origin'),
        sa.CheckConstraint('authority_generation > 0', name='ck_external_sales_generation'))
    return authority, sales


def _canonical(connection, inspector, table):
    columns = inspector.get_columns(table.name)
    if len(columns) != len(table.columns):
        return False
    for column in columns:
        expected = table.columns.get(column['name'])
        if (expected is None
                or not isinstance(column['type'], type(expected.type))
                or getattr(column['type'], 'length', None) != getattr(expected.type, 'length', None)
                or column['nullable'] != expected.nullable or column.get('default') is not None
                or column.get('computed') or column.get('identity')):
            return False
    if inspector.get_pk_constraint(table.name)['constrained_columns'] != [column.name for column in table.primary_key.columns]:
        return False
    unique = sorted(tuple(constraint['column_names']) for constraint in inspector.get_unique_constraints(table.name))
    expected_unique = sorted(tuple(column.name for column in constraint.columns)
        for constraint in table.constraints if isinstance(constraint, sa.UniqueConstraint))
    if unique != expected_unique:
        return False
    actual_fks = sorted((tuple(fk['constrained_columns']), fk['referred_table'], tuple(fk['referred_columns']),
        bool(fk.get('options'))) for fk in inspector.get_foreign_keys(table.name))
    expected_fks = sorted(((column.name,), fk.column.table.name, (fk.column.name,), False)
        for column in table.columns for fk in column.foreign_keys)
    if actual_fks != expected_fks:
        return False
    normalize = lambda value: re.sub(r'[\s()"]', '', re.sub(r'::(?:text|character varying)', '', value))
    actual_checks = sorted((check['name'], normalize(check['sqltext'])) for check in inspector.get_check_constraints(table.name))
    expected_checks = sorted((check.name, normalize(str(check.sqltext))) for check in table.constraints if isinstance(check, sa.CheckConstraint))
    if actual_checks != expected_checks:
        return False
    for index in inspector.get_indexes(table.name):
        if (not index.get('duplicates_constraint') or not index['unique']
                or tuple(index['column_names']) not in unique
                or any(index.get('dialect_options', {}).get(name) is not None for name in ['sqlite_where', 'postgresql_where'])
                or index.get('dialect_options', {}).get('postgresql_include') not in (None, [])):
            return False
    if connection.dialect.name == 'sqlite':
        ddl = connection.execute(sa.text("SELECT sql FROM sqlite_master WHERE type='table' AND name=:table"), {'table': table.name}).scalar_one()
        if re.search(r'\bCONFLICT\b', ddl, re.IGNORECASE):
            return False
        trigger = connection.execute(sa.text("SELECT 1 FROM sqlite_master WHERE type='trigger' AND tbl_name=:table"), {'table': table.name}).first()
    else:
        trigger = connection.execute(sa.text('SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid '
            'JOIN pg_namespace n ON n.oid=c.relnamespace WHERE NOT t.tgisinternal AND n.nspname=current_schema() AND c.relname=:table'),
            {'table': table.name}).first()
    return trigger is None


def upgrade():
    tables = _tables()
    connection = op.get_bind()
    if not op.get_context().as_sql:
        inspector = sa.inspect(connection)
        # Validate all existing bootstrap tables before adding either missing table.
        for table in tables:
            if inspector.has_table(table.name) and not _canonical(connection, inspector, table):
                raise RuntimeError('Incompatible external checkout schema: ' + table.name)
        for table in tables:
            if not inspector.has_table(table.name):
                table.create(connection)
    else:
        for table in tables:
            table.create(connection)


def downgrade():
    op.drop_table('external_sales')
    op.drop_table('external_stock_authority')
