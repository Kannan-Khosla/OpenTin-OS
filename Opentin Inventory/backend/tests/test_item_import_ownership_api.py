"""Stored imports belong to verified identities, never mutable audit labels."""
from datetime import timedelta
from uuid import uuid4

from fastapi.testclient import TestClient
import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session, sessionmaker

from app.core.config import Settings, get_settings
from app.db.session import get_db
from app.main import create_app
from app.models import Base, OSIdentity, User
from app.models.imports import ImportMappingProfile, ImportPreview, ItemImportChange
from app.services.auth import create_session, csrf_token_for_session
from app.services.item_import_workflow import utcnow
from tests.test_os_auth import SECRET, assertion

BASE = '/api/items/import'
CSV = 'SKU,Product name\nOWNERSHIP-NEW,Invented item\n'
PROFILE = {'name': 'Invented mapping', 'outcome': 'add_items', 'source_headers': ['SKU', 'Product name'], 'mapping': {'SKU': 'sku', 'Product name': 'product_name'}}
OPERATIONS = [('GET', ''), ('GET', '/rows'), ('PATCH', '/mapping'), ('PATCH', '/rows/2'), ('POST', '/revalidate'), ('POST', '/cancel'), ('POST', '/commit')]


@pytest.fixture(params=['os', 'cookie'])
def ownership(request, monkeypatch, tmp_path):
    mode = request.param
    settings = Settings(_env_file=None, app_env='test', auth_required=mode != 'os', opentin_os_mode=mode == 'os', opentin_os_internal_secret=SECRET, registration_enabled=False)
    monkeypatch.setattr('app.main.get_settings', lambda: settings)
    app = create_app()
    engine = create_engine(f'sqlite:///{tmp_path / "ownership.sqlite"}', connect_args={'check_same_thread': False})
    Base.metadata.create_all(engine)
    factory = sessionmaker(engine)
    def db_override():
        with factory() as db:
            yield db
    app.dependency_overrides[get_db] = db_override
    app.dependency_overrides[get_settings] = lambda: settings
    with TestClient(app, raise_server_exceptions=False) as client:
        harness = Harness(client, engine, settings, mode)
        yield harness
        for extra in harness.extra_clients:
            extra.__exit__(None, None, None)
    engine.dispose()


class Harness:
    def __init__(self, client, engine, settings, mode):
        self.client, self.engine, self.settings, self.mode = client, engine, settings, mode
        self.subjects = [str(uuid4()), str(uuid4())]
        self.labels = ['owner@example.invalid', 'other@example.invalid']
        self.tokens = []
        self.extra_clients = []
        if mode == 'cookie':
            with Session(engine) as db:
                for label in self.labels:
                    user = User(email=label, display_name='Invented owner', password_hash='fixture-only')
                    db.add(user); db.flush()
                    _, token = create_session(db, user, settings)
                    self.tokens.append(token)
                db.commit()

    def switch_mode(self, *, os_mode, required):
        self.settings.opentin_os_mode = os_mode
        self.settings.auth_required = required
        app = create_app()
        app.dependency_overrides.update(self.client.app.dependency_overrides)
        self.client = TestClient(app, raise_server_exceptions=False)
        self.client.__enter__()
        self.extra_clients.append(self.client)

    def request(self, method, path, who=0, **kwargs):
        headers = kwargs.pop('headers', {})
        self.client.cookies.clear()
        if self.settings.opentin_os_mode:
            headers['X-OpenTin-Identity'] = assertion(path.split('?')[0], method, sub=self.subjects[who], username=self.labels[who], name=f'Invented {self.labels[who]}')
        elif self.settings.auth_required:
            self.client.cookies.set(self.settings.auth_cookie_name, self.tokens[who])
            headers.update({'Origin': 'http://127.0.0.1:5173', 'X-CSRF-Token': csrf_token_for_session(self.tokens[who], self.settings)})
        return self.client.request(method, path, headers=headers, **kwargs)

    def upload(self, who=0, **data):
        response = self.request('POST', BASE + '/previews', who, data={'outcome': 'add_items', **data}, files={'file': ('invented.csv', CSV, 'text/csv')})
        assert response.status_code == 201, response.text
        return response.json()

    def profile(self, who=0, **values):
        response = self.request('POST', BASE + '/profiles', who, json={**PROFILE, **values})
        assert response.status_code == 201, response.text
        return response.json()

    def rename(self):
        old = self.labels[0]
        self.labels[0] = 'renamed@example.invalid'
        if self.mode == 'cookie':
            with Session(self.engine) as db:
                user = db.scalar(select(User).where(User.email == old))
                user.email = self.labels[0]; user.display_name = 'Renamed owner'; db.commit()
        self.labels[1] = old
        if self.mode == 'cookie':
            with Session(self.engine) as db:
                user = db.scalar(select(User).where(User.email == 'other@example.invalid'))
                user.email = old; db.commit()

    def operation(self, preview_id, operation, who=0):
        method, suffix = operation
        body = {'/mapping': {'mapping': PROFILE['mapping']}, '/rows/2': {'excluded': True}, '/commit': {'idempotency_key': 'ownership-intent'}}.get(suffix)
        return self.request(method, BASE + '/previews/' + preview_id + suffix, who, **({'json': body} if body else {}))


def snapshot(engine, preview_id):
    with Session(engine) as db:
        preview = db.get(ImportPreview, preview_id)
        return {column.name: getattr(preview, column.name) for column in ImportPreview.__table__.columns}


@pytest.mark.parametrize('operation', OPERATIONS)
def test_renamed_verified_user_retains_each_stored_preview_operation(ownership, operation):
    preview = ownership.upload()
    ownership.rename()
    response = ownership.operation(preview['preview_id'], operation)
    assert response.status_code == 200, response.text
    with Session(ownership.engine) as db:
        assert db.get(ImportPreview, preview['preview_id']).created_by == 'owner@example.invalid'


@pytest.mark.parametrize('operation', OPERATIONS)
def test_reused_label_cannot_operate_or_expire_another_users_preview(ownership, operation):
    preview = ownership.upload()
    ownership.rename()
    with Session(ownership.engine) as db:
        db.get(ImportPreview, preview['preview_id']).expires_at = utcnow() - timedelta(days=1)
        db.commit()
    before = snapshot(ownership.engine, preview['preview_id'])
    response = ownership.operation(preview['preview_id'], operation, who=1)
    assert response.status_code == 403, response.text
    assert snapshot(ownership.engine, preview['preview_id']) == before


def test_committed_preview_replay_is_private_after_label_reuse(ownership):
    preview = ownership.upload()
    first = ownership.operation(preview['preview_id'], ('POST', '/commit'))
    assert first.status_code == 200, first.text
    ownership.rename()
    assert ownership.operation(preview['preview_id'], ('POST', '/commit'), who=1).status_code == 403
    replay = ownership.operation(preview['preview_id'], ('POST', '/commit'))
    assert replay.status_code == 200, replay.text
    assert replay.json() == first.json()


def test_profiles_remain_private_and_suggestions_follow_stable_owner(ownership):
    profile = ownership.profile()
    ownership.rename()
    preview = ownership.upload()
    assert preview['suggested_profile']['id'] == profile['id']
    assert [p['id'] for p in ownership.request('GET', BASE + '/profiles').json()] == [profile['id']]
    assert ownership.request('GET', BASE + '/profiles', who=1).json() == []
    assert ownership.upload(who=1)['suggested_profile'] is None
    path = BASE + f'/profiles/{profile["id"]}'
    assert ownership.request('PATCH', path, who=1, json={'name': 'Stolen'}).status_code == 404
    assert ownership.request('DELETE', path, who=1).status_code == 404
    assert ownership.request('PATCH', path, json={'name': 'Renamed mapping'}).status_code == 200
    assert ownership.request('DELETE', path).status_code == 204


@pytest.mark.parametrize('target', ['Invented mapping', 'INVENTED MAPPING', 'Éléphant'])
def test_profile_post_and_patch_name_collision_are_deliberate_conflicts(ownership, target):
    existing = ownership.profile(name=target)
    duplicate = ownership.request('POST', BASE + '/profiles', json={**PROFILE, 'name': target})
    assert duplicate.status_code == 409, duplicate.text
    other = ownership.profile(name='Other mapping')
    collision = ownership.request('PATCH', BASE + f'/profiles/{other["id"]}', json={'name': target.swapcase() if target.isascii() else target})
    assert collision.status_code == 409, collision.text
    assert collision.json()['detail']['code'] == 'profile_name_exists'
    assert {p['id']: p['name'] for p in ownership.request('GET', BASE + '/profiles').json()} == {existing['id']: target, other['id']: 'Other mapping'}


def test_profile_names_use_owner_and_outcome_not_audit_label(ownership):
    first = ownership.profile()
    ownership.rename()
    assert ownership.request('POST', BASE + '/profiles', json=PROFILE).status_code == 409
    assert ownership.profile(who=1)['id'] != first['id']
    assert ownership.profile(outcome='update_items')['id'] != first['id']


def test_deleting_user_and_explicit_integer_id_reuse_does_not_transfer_ownership(ownership):
    preview = ownership.upload()
    profile = ownership.profile()
    with Session(ownership.engine) as db:
        if ownership.mode == 'os':
            identity = db.get(OSIdentity, ownership.subjects[0]); old_id = identity.user_id
            db.delete(identity)
        else:
            old_id = db.scalar(select(User.id).where(User.email == ownership.labels[0]))
        db.delete(db.get(User, old_id)); db.commit()
        replacement = User(id=old_id, email=ownership.labels[0], display_name='Replacement', password_hash='fixture-only')
        db.add(replacement); db.flush()
        if ownership.mode == 'os':
            db.add(OSIdentity(subject=ownership.subjects[0], user_id=old_id))
        else:
            _, ownership.tokens[0] = create_session(db, replacement, ownership.settings)
        db.commit()
    assert ownership.operation(preview['preview_id'], ('GET', '')).status_code == 403
    assert ownership.request('GET', BASE + '/profiles').json() == []
    assert ownership.request('DELETE', BASE + f'/profiles/{profile["id"]}').status_code == 404


@pytest.mark.parametrize('status', ['draft', 'ready', 'running', 'unexpected', 'committed', 'cancelled', 'expired'])
def test_unknown_legacy_preview_and_profile_are_never_claimed(ownership, status):
    preview = ownership.upload()
    profile = ownership.profile()
    with Session(ownership.engine) as db:
        stored = db.get(ImportPreview, preview['preview_id'])
        stored.status = status
        # Removing only persisted ownership emulates old rows; labels/source/history stay intact.
        if hasattr(stored, 'owner_kind'):
            stored.owner_kind = 'legacy_unknown'; stored.owner_key = None
            mapping = db.get(ImportMappingProfile, profile['id'])
            mapping.owner_kind = 'legacy_unknown'; mapping.owner_key = None; mapping.name_key = None
        db.commit()
    before = snapshot(ownership.engine, preview['preview_id'])
    response = ownership.operation(preview['preview_id'], ('GET', ''))
    assert response.status_code == 403, response.text
    assert 'recreate' in response.json()['detail']['message'].lower()
    assert ownership.request('GET', BASE + '/profiles').json() == []
    assert snapshot(ownership.engine, preview['preview_id']) == before


def test_already_used_profile_delete_preserves_import_history(ownership):
    profile = ownership.profile()
    preview = ownership.upload()
    path = BASE + '/previews/' + preview['preview_id']
    assert ownership.request('PATCH', path + '/mapping', json={'mapping': PROFILE['mapping'], 'mapping_profile_id': profile['id']}).status_code == 200
    result = ownership.operation(preview['preview_id'], ('POST', '/commit'))
    assert result.status_code == 200, result.text
    with Session(ownership.engine) as db:
        changes = [{c.name: getattr(row, c.name) for c in ItemImportChange.__table__.columns} for row in db.scalars(select(ItemImportChange)).all()]
    assert changes
    deleted = ownership.request('DELETE', BASE + f'/profiles/{profile["id"]}')
    assert deleted.status_code == 409, deleted.text
    assert deleted.json()['detail']['code'] == 'profile_in_use'
    with Session(ownership.engine) as db:
        assert db.get(ImportMappingProfile, profile['id']) is not None
        assert [{c.name: getattr(row, c.name) for c in ItemImportChange.__table__.columns} for row in db.scalars(select(ItemImportChange)).all()] == changes


def test_trusted_optional_namespace_is_explicit_and_cannot_cross_auth_modes(ownership):
    ownership.switch_mode(os_mode=False, required=False)
    preview = ownership.upload(owner_kind='user', owner_key=str(uuid4()), created_by='forged')
    profile = ownership.profile(owner_kind='user', owner_key=str(uuid4()))
    with Session(ownership.engine) as db:
        row = db.get(ImportPreview, preview['preview_id'])
        assert (row.owner_kind, row.owner_key, row.created_by) == ('optional', None, 'system')
        row = db.get(ImportMappingProfile, profile['id'])
        assert (row.owner_kind, row.owner_key, row.created_by) == ('optional', None, 'system')
    assert ownership.request('POST', BASE + '/profiles', json=PROFILE).status_code == 409
    other = ownership.profile(name='Other')
    assert ownership.request('PATCH', BASE + f'/profiles/{other["id"]}', json={'name': PROFILE['name'].upper()}).status_code == 409
    result = ownership.operation(preview['preview_id'], ('POST', '/commit'))
    assert result.status_code == 200, result.text
    assert ownership.operation(preview['preview_id'], ('POST', '/commit')).json() == result.json()
    ownership.switch_mode(os_mode=ownership.mode == 'os', required=ownership.mode == 'cookie')
    assert ownership.operation(preview['preview_id'], ('GET', '')).status_code == 403
    assert ownership.request('GET', BASE + '/profiles').json() == []


def test_optional_mode_cannot_claim_user_or_unknown_system_resources(ownership):
    preview = ownership.upload()
    profile = ownership.profile()
    ownership.switch_mode(os_mode=False, required=False)
    assert ownership.operation(preview['preview_id'], ('GET', '')).status_code == 403
    assert ownership.request('GET', BASE + '/profiles').json() == []
    with Session(ownership.engine) as db:
        row = db.get(ImportPreview, preview['preview_id'])
        row.owner_kind = 'legacy_unknown'; row.owner_key = None; row.created_by = 'system'
        mapping = db.get(ImportMappingProfile, profile['id'])
        mapping.owner_kind = 'legacy_unknown'; mapping.owner_key = None; mapping.name_key = None; mapping.created_by = 'system'
        db.commit()
    assert ownership.operation(preview['preview_id'], ('POST', '/commit')).status_code == 403
    assert ownership.request('GET', BASE + '/profiles').json() == []
    assert ownership.profile()['id'] != profile['id']


def test_browser_cannot_supply_owner_fields_and_public_dtos_hide_owner_keys(ownership):
    profile = ownership.profile(owner_kind='optional', owner_key=None, import_owner_key=str(uuid4()), created_by='system')
    preview = ownership.upload(owner_kind='optional', owner_key='', created_by='system')
    assert not {'owner_key', 'owner_kind', 'import_owner_key', 'name_key'} & profile.keys()
    assert not {'owner_key', 'owner_kind', 'import_owner_key'} & preview.keys()
    with Session(ownership.engine) as db:
        stored = db.get(ImportPreview, preview['preview_id'])
        mapping = db.get(ImportMappingProfile, profile['id'])
        assert stored.owner_kind == mapping.owner_kind == 'user'
        assert stored.owner_key == mapping.owner_key
        assert stored.created_by == mapping.created_by == ownership.labels[0]
    ownership.rename()
    forged = ownership.request('GET', BASE + '/previews/' + preview['preview_id'] + '?owner_key=' + stored.owner_key, who=1, headers={'X-Owner-Key': stored.owner_key})
    assert forged.status_code == 403


def test_verified_auth_lookup_is_cached_and_inactive_or_missing_identity_denies(ownership, monkeypatch):
    import app.services.auth as auth
    name = 'user_for_gateway_identity' if ownership.mode == 'os' else 'user_for_token'
    original = getattr(auth, name)
    calls = []
    def counted(*args, **kwargs):
        calls.append(True)
        return original(*args, **kwargs)
    monkeypatch.setattr(auth, name, counted)
    preview = ownership.upload()
    assert len(calls) == 1
    calls.clear()
    assert ownership.operation(preview['preview_id'], ('GET', '')).status_code == 200
    assert len(calls) == 1
    with Session(ownership.engine) as db:
        user = db.scalar(select(User).where(User.import_owner_key == db.get(ImportPreview, preview['preview_id']).owner_key))
        user.active = False; db.commit()
    before = snapshot(ownership.engine, preview['preview_id'])
    assert ownership.operation(preview['preview_id'], ('POST', '/cancel')).status_code in {401, 403}
    ownership.client.cookies.clear()
    assert ownership.client.get(BASE + '/previews/' + preview['preview_id']).status_code == 401
    assert snapshot(ownership.engine, preview['preview_id']) == before


def assert_profile_namespace_concurrency(engine, owner):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier
    from fastapi import HTTPException
    from sqlalchemy import func
    from app.services.item_import_workflow import create_mapping_profile, update_mapping_profile
    def create(name):
        with Session(engine) as db:
            return create_mapping_profile(db, 'invented-concurrent-audit', owner=owner, name=name, outcome='add_items', source_headers=['SKU'], mapping={'SKU': 'sku'}).id
    barrier = Barrier(2)
    def race_create(index):
        barrier.wait(timeout=10)
        try:
            return 201, create('SAME' if index else 'same')
        except HTTPException as error:
            return error.status_code, error.detail['code']
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(race_create, range(2)))
    assert sorted(result[0] for result in results) == [201, 409], results
    assert next(result[1] for result in results if result[0] == 409) == 'profile_name_exists'
    ids = [create('First independent'), create('Second independent')]
    barrier = Barrier(2)
    def race_patch(profile_id):
        with Session(engine) as db:
            barrier.wait(timeout=10)
            try:
                profile = update_mapping_profile(db, owner, profile_id, {'name': 'renamed'})
                return 200, profile.id
            except HTTPException as error:
                return error.status_code, error.detail['code']
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(race_patch, ids))
    assert sorted(result[0] for result in results) == [200, 409], results
    with Session(engine) as db:
        assert db.scalar(select(func.count()).select_from(ImportMappingProfile).where(ImportMappingProfile.owner_kind == owner.kind, ImportMappingProfile.owner_key == owner.key, ImportMappingProfile.name_key == 'renamed')) == 1


@pytest.mark.parametrize('namespace', ['user', 'optional'])
def test_database_guarantees_profile_names_under_concurrent_sessions(ownership, namespace):
    from app.services.import_ownership import ImportOwner
    preview = ownership.upload()
    with Session(ownership.engine) as db:
        key = db.get(ImportPreview, preview['preview_id']).owner_key if namespace == 'user' else None
    assert_profile_namespace_concurrency(ownership.engine, ImportOwner(namespace, key))


def test_user_key_not_null_unique_defaults_and_malformed_owner_fail_closed(ownership):
    from sqlalchemy import text
    from sqlalchemy.exc import IntegrityError
    from app.services.import_ownership import ImportOwner, owns_import
    preview = ownership.upload()
    with Session(ownership.engine) as db:
        resource = db.get(ImportPreview, preview['preview_id'])
        key = resource.owner_key
        assert not owns_import(resource, ImportOwner('legacy_unknown', None))
        assert not owns_import(resource, ImportOwner('user', 'x' * 36))
        resource.owner_key = 'x' * 36
        assert not owns_import(resource, ImportOwner('user', 'x' * 36))
        db.rollback()
    with ownership.engine.begin() as connection:
        with pytest.raises(IntegrityError):
            connection.execute(text("INSERT INTO users (email,display_name,password_hash,active,failed_login_count) VALUES ('raw@example.invalid','Raw','fixture',1,0)"))
    with Session(ownership.engine) as db:
        db.add(User(email='duplicate-key@example.invalid', display_name='Duplicate', password_hash='fixture', import_owner_key=key))
        with pytest.raises(IntegrityError):
            db.commit()
        db.rollback()
    assert ownership.operation(preview['preview_id'], ('GET', '')).status_code == 200


def test_revoked_cookie_and_missing_os_assertion_cannot_mutate(ownership):
    from app.models.auth import UserSession
    preview = ownership.upload()
    before = snapshot(ownership.engine, preview['preview_id'])
    if ownership.mode == 'cookie':
        with Session(ownership.engine) as db:
            for row in db.scalars(select(UserSession)).all():
                row.revoked_at = utcnow()
            db.commit()
        response = ownership.operation(preview['preview_id'], ('POST', '/cancel'))
    else:
        response = ownership.client.post(BASE + '/previews/' + preview['preview_id'] + '/cancel')
    assert response.status_code in {401, 403}
    assert snapshot(ownership.engine, preview['preview_id']) == before


def test_raw_sql_delete_and_explicit_id_reuse_cannot_claim_old_resources(ownership):
    from sqlalchemy import text
    preview = ownership.upload(); profile = ownership.profile()
    with ownership.engine.begin() as connection:
        old_key = connection.scalar(text('SELECT owner_key FROM import_previews WHERE id=:id'), {'id': preview['preview_id']})
        old_id = connection.scalar(text('SELECT id FROM users WHERE import_owner_key=:key'), {'key': old_key})
        connection.execute(text('DELETE FROM users WHERE id=:id'), {'id': old_id})
        new_key = str(uuid4()); assert new_key != old_key
        connection.execute(text("INSERT INTO users (id,email,display_name,password_hash,active,failed_login_count,import_owner_key) VALUES (:id,:email,'Replacement','fixture',1,0,:key)"), {'id': old_id, 'email': ownership.labels[0], 'key': new_key})
    assert ownership.operation(preview['preview_id'], ('GET', '')).status_code == 403
    assert ownership.request('GET', BASE + '/profiles').json() == []
    assert ownership.request('DELETE', BASE + f'/profiles/{profile["id"]}').status_code == 404


def test_non_unique_integrity_failure_is_not_misreported_as_name_conflict(ownership):
    from sqlalchemy.exc import IntegrityError
    from app.services.item_import_workflow import commit_profile
    with Session(ownership.engine) as db:
        db.add(ImportMappingProfile(name='Invalid owner pair', name_key='invalid owner pair', owner_kind='user', owner_key=None, outcome='add_items', source_signature='a' * 64, source_headers=[], mapping_json={}, created_by='invented'))
        with pytest.raises(IntegrityError):
            commit_profile(db)
        assert db.scalar(select(ImportMappingProfile.id)) is None


def test_persisted_malformed_owner_denies_all_preview_operations_before_expiry(ownership):
    preview = ownership.upload()
    with Session(ownership.engine) as db:
        row = db.get(ImportPreview, preview['preview_id'])
        row.owner_key = 'x' * 36
        row.expires_at = utcnow() - timedelta(days=1)
        db.commit()
    before = snapshot(ownership.engine, preview['preview_id'])
    for operation in OPERATIONS:
        assert ownership.operation(preview['preview_id'], operation).status_code == 403
    assert snapshot(ownership.engine, preview['preview_id']) == before


def test_unknown_ownership_does_not_remove_independently_authorized_history(ownership):
    created = ownership.request('POST', '/api/items', json={'SKU': 'OWNERSHIP-NEW', 'Description': 'Before import'})
    assert created.status_code == 201, created.text
    preview = ownership.upload(outcome='update_items')
    result = ownership.operation(preview['preview_id'], ('POST', '/commit'))
    assert result.status_code == 200, result.text
    job_id = result.json()['import_job_id']
    with Session(ownership.engine) as db:
        row = db.get(ImportPreview, preview['preview_id'])
        row.owner_kind = 'legacy_unknown'; row.owner_key = None; db.commit()
    assert ownership.operation(preview['preview_id'], ('GET', '')).status_code == 403
    prefix = f'/api/import-jobs/{job_id}'
    assert ownership.request('GET', prefix, who=1).status_code == 200
    assert ownership.request('GET', prefix + '/source-file', who=1).text == CSV
    assert ownership.request('GET', prefix + '/failed-rows', who=1).status_code == 200
    assert ownership.request('GET', prefix + '/changes', who=1).json()['total'] > 0
    assert ownership.request('POST', prefix + '/rollback', who=1).status_code == 200


def test_os_source_file_requires_finance_and_export_before_read(ownership, monkeypatch):
    from tests.test_os_auth import inventory_capabilities
    preview = ownership.upload()
    result = ownership.operation(preview['preview_id'], ('POST', '/commit'))
    path = f'/api/import-jobs/{result.json()["import_job_id"]}/source-file'
    if ownership.mode == 'cookie':
        assert ownership.request('GET', path, who=1).status_code == 200
        return
    for denied in ['inventoryFinanceRead', 'inventoryExport']:
        response = ownership.client.get(path, headers={'X-OpenTin-Identity': assertion(path, sub=ownership.subjects[1], username=ownership.labels[1], inventoryCapabilities=inventory_capabilities(**{denied: False}))})
        assert response.status_code == 403
