"""Capture private import ownership without guessing legacy owners.

Revision ID: 20261129_0042
Revises: 20261023_0041
"""
from contextlib import contextmanager
import re
from uuid import uuid4

from alembic import context, op
import sqlalchemy as sa

revision = '20261129_0042'
down_revision = '20261023_0041'
branch_labels = None
depends_on = None

OWNER_CHECK = "CASE owner_kind WHEN 'user' THEN owner_key IS NOT NULL AND length(owner_key) = 36 WHEN 'optional' THEN owner_key IS NULL WHEN 'legacy_unknown' THEN owner_key IS NULL ELSE false END"
NAME_CHECK = "CASE WHEN owner_kind = 'legacy_unknown' THEN name_key IS NULL ELSE name_key IS NOT NULL END"
OLD_UNIQUE = 'uq_import_mapping_profiles_actor_outcome_name'
CHECKS = {'import_previews': {'ck_import_previews_owner': OWNER_CHECK}, 'import_mapping_profiles': {'ck_import_profiles_owner': OWNER_CHECK, 'ck_import_profiles_name_key': NAME_CHECK}}
INDEXES = {'uq_import_profiles_user_name': (['owner_key', 'outcome', 'name_key'], "owner_kind = 'user'"), 'uq_import_profiles_optional_name': (['outcome', 'name_key'], "owner_kind = 'optional'")}


def normalized(sql):
    """Recognize only our small SQL expression grammar; preserve literal semantics."""
    tokens = []
    position = 0
    pattern = r"[ \t\r\n\f]+|'(?:''|[^'])*'|\"(?:\"\"|[^\"])*\"|[A-Za-z_][A-Za-z_0-9]*|[0-9]+|::|[=()]"
    for match in re.finditer(pattern, str(sql)):
        if match.start() != position:
            return None
        position = match.end()
        value = match.group()
        if value.isspace():
            continue
        if value.startswith("'"):
            tokens.append(('string', value[1:-1].replace("''", "'")))
        elif value.startswith('"'):
            tokens.append(('identifier', value[1:-1].replace('""', '"')))
        elif value[0].isdigit():
            tokens.append(('integer', int(value)))
        else:
            tokens.append(('word', value.lower()))
    if position != len(str(sql)):
        return None
    cursor = 0

    def take(value):
        nonlocal cursor
        if cursor < len(tokens) and tokens[cursor] == ('word', value):
            cursor += 1
            return True
        return False

    def require(value):
        if not take(value):
            raise ValueError('Unsupported SQL expression')

    def primary():
        nonlocal cursor
        if take('('):
            result = expression()
            require(')')
        elif take('case'):
            operand = None if cursor < len(tokens) and tokens[cursor] == ('word', 'when') else expression()
            branches = []
            while take('when'):
                condition = expression()
                require('then')
                branches.append((condition, expression()))
            if not branches:
                raise ValueError('CASE requires branches')
            require('else')
            otherwise = expression()
            require('end')
            result = ('case', operand, tuple(branches), otherwise)
        else:
            kind, value = tokens[cursor]
            cursor += 1
            if kind in {'word', 'identifier'} and value == 'length':
                require('(')
                result = ('length', expression())
                require(')')
            elif kind in {'word', 'identifier'} and value in {'owner_kind', 'owner_key', 'name_key'}:
                result = ('column', value)
            elif kind == 'word' and value in {'true', 'false', 'null'}:
                result = ('constant', value)
            elif kind in {'string', 'integer'}:
                result = (kind, value)
            else:
                raise ValueError('Unsupported SQL operand')
        while take('::'):
            # These demonstrated casts preserve already-string columns/literals.
            if result[0] not in {'column', 'string'}:
                raise ValueError('Unsupported cast operand')
            if not take('text'):
                require('character')
                require('varying')
        return result

    def comparison():
        result = primary()
        if take('is'):
            negate = take('not')
            require('null')
            return ('is_not_null' if negate else 'is_null', result)
        if take('='):
            return ('equal', result, primary())
        return result

    def expression():
        result = comparison()
        while take('and'):
            result = ('and', result, comparison())
        return result

    try:
        result = expression()
        return result if cursor == len(tokens) else None
    except (ValueError, IndexError):
        return None


def postgres_constraint(table, name, kind):
    """Reflection omits timing/validation flags; read only this exact constraint."""
    row = op.get_bind().execute(sa.text("""
        SELECT c.convalidated, c.condeferrable, c.condeferred, c.connoinherit,
               c.confupdtype, c.confdeltype, c.confmatchtype
        FROM pg_catalog.pg_constraint AS c
        JOIN pg_catalog.pg_class AS t ON t.oid = c.conrelid
        JOIN pg_catalog.pg_namespace AS n ON n.oid = t.relnamespace
        WHERE n.nspname = pg_catalog.current_schema() AND t.relname = :table
          AND c.conname = :name AND c.contype = :kind
    """), {'table': table, 'name': name, 'kind': kind}).mappings().one_or_none()
    if row is None or not row['convalidated'] or row['condeferrable'] or row['condeferred'] or (kind == 'c' and row['connoinherit']):
        raise RuntimeError(f'Existing {table} constraint enforcement has an unexpected shape.')
    return row


def sqlite_unique_policies(table, uniques):
    """Read adjacent UNIQUE policies without interpreting literals/comments as DDL."""
    sql = op.get_bind().execute(sa.text("SELECT sql FROM sqlite_master WHERE type='table' AND name=:table"), {'table': table}).scalar_one()
    pattern = r"[ \t\r\n\f]+|--[^\r\n]*|/\*.*?\*/|'(?:''|[^'])*'|\"(?:\"\"|[^\"])*\"|`(?:``|[^`])*`|\[[^\]]*\]|[A-Za-z_][A-Za-z_0-9]*|."
    tokens = []
    for match in re.finditer(pattern, sql, re.S):
        value = match.group()
        if value.isspace() or value.startswith(('--', '/*')):
            continue
        if sql.startswith('/*', match.start()):
            raise RuntimeError('Unsupported SQLite constraint declaration.')
        if value.startswith("'"):
            tokens.append(('literal', value))
        elif value[0] in {'"', '`', '['}:
            quote = value[0]
            inner = value[1:-1]
            tokens.append(('identifier', inner.replace(quote * 2, quote) if quote != '[' else inner))
        else:
            tokens.append(('word' if value[0].isalpha() or value[0] == '_' else 'symbol', value))

    def word(token, value):
        return token[0] == 'word' and token[1].lower() == value

    def identifier(token):
        if token[0] not in {'word', 'identifier'}:
            raise ValueError('Unsupported identifier')
        return token[1]

    def policy(clause, position):
        if position < len(clause) and word(clause[position], 'on'):
            if position + 2 >= len(clause) or not word(clause[position + 1], 'conflict') or not word(clause[position + 2], 'abort'):
                raise ValueError('Unsupported conflict policy')
            return position + 3
        return position

    try:
        start = tokens.index(('symbol', '('))
        clauses, clause, depth = [], [], 1
        for token in tokens[start + 1:]:
            if token == ('symbol', '('):
                depth += 1
            elif token == ('symbol', ')'):
                depth -= 1
                if depth == 0:
                    clauses.append(clause)
                    break
            if depth == 1 and token == ('symbol', ','):
                clauses.append(clause)
                clause = []
            else:
                clause.append(token)
        if depth:
            raise ValueError('Unclosed table declaration')
        declarations = []
        for clause in clauses:
            offset, name = 0, None
            if word(clause[0], 'constraint'):
                name, offset = identifier(clause[1]), 2
            if word(clause[offset], 'unique'):
                if clause[offset + 1] != ('symbol', '('):
                    raise ValueError('Unsupported UNIQUE declaration')
                position, fields = offset + 2, []
                while True:
                    fields.append(identifier(clause[position]))
                    position += 1
                    if clause[position] == ('symbol', ')'):
                        position += 1
                        break
                    if clause[position] != ('symbol', ','):
                        raise ValueError('Unsupported UNIQUE columns')
                    position += 1
                if policy(clause, position) != len(clause):
                    raise ValueError('Unsupported UNIQUE suffix')
                declarations.append((name, tuple(fields)))
            elif offset == 0:
                depth = 0
                for position, token in enumerate(clause):
                    if token == ('symbol', '('):
                        depth += 1
                    elif token == ('symbol', ')'):
                        depth -= 1
                    elif depth == 0 and word(token, 'unique'):
                        inline_name = identifier(clause[position - 1]) if position >= 2 and word(clause[position - 2], 'constraint') else None
                        policy(clause, position + 1)
                        declarations.append((inline_name, (identifier(clause[0]),)))
        expected = [(key['name'], tuple(key['column_names'])) for key in uniques]
        if len(declarations) != len(expected) or any(fields != expected_fields or (expected_name is not None and name != expected_name) for (name, fields), (expected_name, expected_fields) in zip(declarations, expected)):
            raise ValueError('Unreflected UNIQUE declaration')
    except (ValueError, IndexError):
        raise RuntimeError(f'Existing {table} unique enforcement has an unexpected shape.') from None


def validate_definitions(inspector, table, owned):
    """Reject unknown definitions before any DDL, backfill, or SQLite commit."""
    columns = {
        'users': ['active', 'email'],
        'import_previews': ['commit_idempotency_key', 'created_at', 'created_by', 'expires_at', 'file_sha256', 'import_job_id', 'outcome', 'status'],
        'import_mapping_profiles': ['created_by', 'outcome', 'source_signature'],
    }[table]
    expected_indexes = {f'ix_{table}_{column}': ([column], column in {'email', 'commit_idempotency_key'}, None) for column in columns}
    expected_uniques = []
    if table == 'users' and owned:
        expected_uniques = [('import_owner_key',)]
    elif table == 'import_mapping_profiles':
        if owned:
            expected_indexes.update({name: (fields, True, predicate) for name, (fields, predicate) in INDEXES.items()})
        else:
            expected_uniques = [('created_by', 'outcome', 'name')]
    uniques = inspector.get_unique_constraints(table)
    if sorted(tuple(key['column_names']) for key in uniques) != expected_uniques or any(any(key.get('dialect_options', {}).values()) for key in uniques):
        raise RuntimeError(f'Existing {table} uniqueness has an unexpected shape.')
    if table == 'import_mapping_profiles' and not owned and uniques[0]['name'] != OLD_UNIQUE:
        raise RuntimeError('Existing profile legacy uniqueness has an unexpected shape.')
    if uniques:
        if op.get_bind().dialect.name == 'sqlite':
            sqlite_unique_policies(table, uniques)
        elif op.get_bind().dialect.name == 'postgresql':
            for key in uniques:
                postgres_constraint(table, key['name'], 'u')
    indexes = {index['name']: index for index in inspector.get_indexes(table) if not index.get('duplicates_constraint')}
    if indexes.keys() != expected_indexes.keys():
        raise RuntimeError(f'Existing {table} indexes have an unexpected shape.')
    for name, (fields, unique, predicate) in expected_indexes.items():
        index = indexes[name]
        options = dict(index.get('dialect_options', {}))
        actual_predicate = options.pop(op.get_bind().dialect.name + '_where', None)
        if index['column_names'] != fields or bool(index['unique']) != unique or index.get('column_sorting') or any(options.values()) or (actual_predicate is not None if predicate is None else normalized(actual_predicate) != normalized(predicate)):
            raise RuntimeError(f'Existing {name} index has an unexpected shape.')
    expected_checks = CHECKS.get(table, {}) if owned else {}
    checks = inspector.get_check_constraints(table)
    if len(checks) != len(expected_checks) or {check['name'] for check in checks} != expected_checks.keys() or any(normalized(check['sqltext']) != normalized(expected_checks[check['name']]) or any(check.get('dialect_options', {}).values()) for check in checks):
        raise RuntimeError(f'Existing {table} checks have an unexpected shape.')
    if op.get_bind().dialect.name == 'postgresql':
        for check in checks:
            postgres_constraint(table, check['name'], 'c')
    if len(inspector.get_foreign_keys(table)) != (1 if table == 'import_previews' else 0):
        raise RuntimeError(f'Existing {table} foreign keys have an unexpected shape.')


def column_is(column, kind, length=None, nullable=None):
    return isinstance(column['type'], kind) and (length is None or column['type'].length == length) and (nullable is None or column['nullable'] == nullable)


def validate_shape():
    inspector = sa.inspect(op.get_bind())
    for table, required in {
        'users': {'id', 'email', 'display_name', 'password_hash', 'active', 'failed_login_count', 'created_at', 'updated_at'},
        'import_previews': {'id', 'created_by', 'outcome', 'source_file_text', 'file_sha256', 'result_json', 'import_job_id', 'status', 'expires_at'},
        'import_mapping_profiles': {'id', 'created_by', 'outcome', 'name', 'mapping_json', 'source_headers', 'source_signature'},
    }.items():
        if not inspector.has_table(table):
            raise RuntimeError(f'Existing {table} table has an unexpected shape.')
        columns = {column['name']: column for column in inspector.get_columns(table)}
        expected_pk = ['id']
        id_type = sa.String if table == 'import_previews' else sa.Integer
        if inspector.get_pk_constraint(table).get('constrained_columns') != expected_pk or not column_is(columns.get('id', {'type': None}), id_type):
            raise RuntimeError(f'Existing {table} primary key has an unexpected shape.')
        if not required <= columns.keys():
            raise RuntimeError(f'Existing {table} table has an unexpected shape.')
        validate_definitions(inspector, table, ('import_owner_key' if table == 'users' else 'owner_kind') in columns)
        if table == 'users':
            if 'import_owner_key' in columns:
                if not column_is(columns['import_owner_key'], sa.String, 36, False) or columns['import_owner_key'].get('default') is not None:
                    raise RuntimeError('Existing users ownership key has an unexpected shape.')
                invalid = op.get_bind().execute(sa.text('SELECT import_owner_key FROM users')).scalars()
                for key in invalid:
                    from uuid import UUID
                    try:
                        valid = str(UUID(key)) == key
                    except (ValueError, TypeError, AttributeError):
                        valid = False
                    if not valid:
                        raise RuntimeError('Existing users ownership key has an unexpected value.')
            continue
        owned_columns = {'owner_kind', 'owner_key'} | ({'name_key'} if table == 'import_mapping_profiles' else set())
        present = owned_columns & columns.keys()
        if present and present != owned_columns:
            raise RuntimeError(f'Existing {table} ownership columns have an unexpected shape.')
        if present:
            if not column_is(columns['owner_kind'], sa.String, 20, False) or not column_is(columns['owner_key'], sa.String, 36, True) or normalized(columns['owner_kind'].get('default')) != normalized("'legacy_unknown'") or columns['owner_key'].get('default') is not None:
                raise RuntimeError(f'Existing {table} ownership columns have an unexpected shape.')
            if table == 'import_mapping_profiles' and (not column_is(columns['name_key'], sa.String, 160, True) or columns['name_key'].get('default') is not None):
                raise RuntimeError('Existing profile name key has an unexpected shape.')
    for table, columns, target, remote, ondelete in [
        ('import_previews', ['import_job_id'], 'import_jobs', ['id'], None),
        ('import_preview_rows', ['preview_id'], 'import_previews', ['id'], 'CASCADE'),
        ('item_import_changes', ['mapping_profile_id'], 'import_mapping_profiles', ['id'], None),
        ('user_sessions', ['user_id'], 'users', ['id'], 'CASCADE'),
        ('os_identities', ['user_id'], 'users', ['id'], 'CASCADE'),
    ]:
        foreign_keys = [key for key in inspector.get_foreign_keys(table) if key['constrained_columns'] == columns]
        if len(foreign_keys) != 1 or foreign_keys[0]['referred_table'] != target or foreign_keys[0]['referred_columns'] != remote or foreign_keys[0].get('referred_schema') not in {None, op.get_bind().dialect.default_schema_name}:
            raise RuntimeError(f'Existing {table} foreign key has an unexpected shape.')
        key = foreign_keys[0]
        options = key.get('options', {})
        action = lambda value: (value or 'NO ACTION').upper()
        if action(options.get('ondelete')) != action(ondelete) or action(options.get('onupdate')) != 'NO ACTION' or options.get('deferrable') not in {None, False} or (options.get('initially') or 'IMMEDIATE').upper() != 'IMMEDIATE' or (options.get('match') or 'SIMPLE').upper() not in {'NONE', 'SIMPLE', 'FULL'} or options.keys() - {'ondelete', 'onupdate', 'deferrable', 'initially', 'match'}:
            raise RuntimeError(f'Existing {table} foreign key enforcement has an unexpected shape.')
        if op.get_bind().dialect.name == 'postgresql':
            flags = postgres_constraint(table, key['name'], 'f')
            if flags['confupdtype'] != 'a' or flags['confdeltype'] != ('c' if ondelete == 'CASCADE' else 'a') or flags['confmatchtype'] not in {'s', 'f'}:
                raise RuntimeError(f'Existing {table} foreign key enforcement has an unexpected shape.')
    return inspector


@contextmanager
def sqlite_recreation():
    connection = op.get_bind()
    enabled = connection.dialect.name == 'sqlite' and bool(connection.exec_driver_sql('PRAGMA foreign_keys').scalar())
    if not enabled:
        yield
        return
    # Referenced tables must be copied with FK actions suspended outside a transaction.
    with op.get_context().autocommit_block():
        connection.exec_driver_sql('PRAGMA foreign_keys=OFF')
        if connection.exec_driver_sql('PRAGMA foreign_keys').scalar():
            raise RuntimeError('SQLite ownership migration requires an independent migration transaction.')
        connection.exec_driver_sql('BEGIN IMMEDIATE')
        try:
            yield
            if connection.exec_driver_sql('PRAGMA foreign_key_check').first() is not None:
                raise RuntimeError('SQLite ownership migration found incompatible foreign key data.')
            connection.exec_driver_sql('COMMIT')
        except BaseException:
            connection.exec_driver_sql('ROLLBACK')
            raise
        finally:
            connection.exec_driver_sql('PRAGMA foreign_keys=ON')


def upgrade():
    if context.is_offline_mode():
        raise RuntimeError('Import ownership requires online schema introspection; run this migration online.')
    inspector = validate_shape()
    user_has_key = any(column['name'] == 'import_owner_key' for column in inspector.get_columns('users'))
    old_tables = [table for table in CHECKS if not any(column['name'] == 'owner_kind' for column in inspector.get_columns(table))]
    with sqlite_recreation():
        if not user_has_key:
            op.add_column('users', sa.Column('import_owner_key', sa.String(36), nullable=True))
            for user_id in op.get_bind().execute(sa.text('SELECT id FROM users')).scalars().all():
                op.get_bind().execute(sa.text('UPDATE users SET import_owner_key=:key WHERE id=:id'), {'key': str(uuid4()), 'id': user_id})
            with op.batch_alter_table('users') as batch:
                batch.alter_column('import_owner_key', existing_type=sa.String(36), nullable=False)
                batch.create_unique_constraint('uq_users_import_owner_key', ['import_owner_key'])
        for table in old_tables:
            with op.batch_alter_table(table) as batch:
                batch.add_column(sa.Column('owner_kind', sa.String(20), server_default='legacy_unknown', nullable=False))
                batch.add_column(sa.Column('owner_key', sa.String(36), nullable=True))
                if table == 'import_mapping_profiles':
                    batch.add_column(sa.Column('name_key', sa.String(160), nullable=True))
                    batch.drop_constraint(OLD_UNIQUE, type_='unique')
                for name, expression in CHECKS[table].items():
                    batch.create_check_constraint(name, expression)
            if table == 'import_mapping_profiles':
                for name, (columns, predicate) in INDEXES.items():
                    op.create_index(name, table, columns, unique=True, sqlite_where=sa.text(predicate), postgresql_where=sa.text(predicate))
    validate_shape()


def downgrade():
    if context.is_offline_mode():
        raise RuntimeError('Import ownership downgrade requires online schema introspection.')
    validate_shape()
    conflict = op.get_bind().execute(sa.text('SELECT 1 FROM import_mapping_profiles GROUP BY created_by, outcome, name HAVING count(*) > 1')).first()
    if conflict:
        raise RuntimeError('Cannot downgrade import ownership: legacy profile uniqueness would lose data.')
    with sqlite_recreation():
        for table in CHECKS:
            if table == 'import_mapping_profiles':
                for name in INDEXES:
                    op.drop_index(name, table_name=table)
            with op.batch_alter_table(table) as batch:
                for name in CHECKS[table]:
                    batch.drop_constraint(name, type_='check')
                if table == 'import_mapping_profiles':
                    batch.drop_column('name_key')
                    batch.create_unique_constraint(OLD_UNIQUE, ['created_by', 'outcome', 'name'])
                batch.drop_column('owner_key')
                batch.drop_column('owner_kind')
        with op.batch_alter_table('users', naming_convention={'uq': 'uq_%(table_name)s_%(column_0_name)s'}) as batch:
            unique = next(key for key in sa.inspect(op.get_bind()).get_unique_constraints('users') if key['column_names'] == ['import_owner_key'])
            batch.drop_constraint(unique['name'] or 'uq_users_import_owner_key', type_='unique')
            batch.drop_column('import_owner_key')
