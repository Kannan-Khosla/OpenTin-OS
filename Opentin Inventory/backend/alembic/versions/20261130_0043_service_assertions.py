"""Persist private service assertion consumption independently of business commands."""
import re

from alembic import op
import sqlalchemy as sa

revision = '20261130_0043'
down_revision = '20261129_0042'
branch_labels = None
depends_on = None


def upgrade():
    if not op.get_context().as_sql:
        connection = op.get_bind()
        inspector = sa.inspect(connection)
        if inspector.has_table('service_assertion_nonces'):
            columns = inspector.get_columns('service_assertion_nonces')
            expected = {'service': (sa.String, 64), 'nonce': (sa.String, 36), 'expires_at': (sa.BigInteger, None)}
            indexes = inspector.get_indexes('service_assertion_nonces')
            canonical = (len(columns) == 3 and {column['name'] for column in columns} == expected.keys()
                and all(isinstance(column['type'], expected[column['name']][0])
                        and getattr(column['type'], 'length', None) == expected[column['name']][1]
                        and not column['nullable'] and column.get('default') is None
                        and not column.get('computed') and not column.get('identity') for column in columns)
                and inspector.get_pk_constraint('service_assertion_nonces')['constrained_columns'] == ['service', 'nonce']
                and not inspector.get_foreign_keys('service_assertion_nonces')
                and not inspector.get_unique_constraints('service_assertion_nonces')
                and not inspector.get_check_constraints('service_assertion_nonces')
                and len(indexes) == 1 and indexes[0]['name'] == 'ix_service_assertion_nonces_expires_at'
                and indexes[0]['column_names'] == ['expires_at'] and not indexes[0]['unique']
                and all(indexes[0].get('dialect_options', {}).get(name) is None for name in
                    ['sqlite_where', 'postgresql_where'])
                and indexes[0].get('dialect_options', {}).get('postgresql_include') in (None, []))
            if connection.dialect.name == 'sqlite':
                ddl = connection.execute(sa.text("SELECT sql FROM sqlite_master WHERE type='table' AND name='service_assertion_nonces'")).scalar_one()
                # Canonical metadata supplies no explicit conflict policy; none is admitted.
                canonical = canonical and not re.search(r'\bCONFLICT\b', ddl, re.IGNORECASE)
                triggers = connection.execute(sa.text("SELECT 1 FROM sqlite_master WHERE type='trigger' AND tbl_name='service_assertion_nonces'" )).first()
            else:
                triggers = connection.execute(sa.text("SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE NOT t.tgisinternal AND n.nspname=current_schema() AND c.relname='service_assertion_nonces'" )).first()
            if not canonical or triggers:
                raise RuntimeError('Incompatible service assertion nonce schema.')
            # Immutable 0001 bootstraps from current metadata, including this exact table.
            return
    op.create_table('service_assertion_nonces',
        sa.Column('service', sa.String(64), primary_key=True),
        sa.Column('nonce', sa.String(36), primary_key=True),
        sa.Column('expires_at', sa.BigInteger(), nullable=False))
    op.create_index('ix_service_assertion_nonces_expires_at', 'service_assertion_nonces', ['expires_at'])


def downgrade():
    op.drop_index('ix_service_assertion_nonces_expires_at', table_name='service_assertion_nonces')
    op.drop_table('service_assertion_nonces')
