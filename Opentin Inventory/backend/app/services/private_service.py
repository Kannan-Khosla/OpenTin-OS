"""Authenticated private transport; assertion consumption is not command idempotency."""
import base64
from dataclasses import dataclass
from hashlib import sha256
import hmac
import json
import re
import time
from types import MappingProxyType
from uuid import UUID

from fastapi import HTTPException, Request
from sqlalchemy import delete, insert
from sqlalchemy.exc import IntegrityError, SQLAlchemyError

from app.core.config import Settings
from app.db.session import engine
from app.models.private_service import ServiceAssertionNonce

SERVICE_HEADER = 'x-opentin-service'
READINESS_PATH = '/_services/inventory/v1/readiness'
CHECKOUT_OPERATIONS = MappingProxyType({
    ('POST', '/_services/inventory/v1/releases'): 'stock.release',
    ('POST', '/_services/inventory/v1/website-reservations'): 'stock.website.reserve',
    ('POST', '/_services/inventory/v1/catalogue'): 'stock.catalogue',
    ('POST', '/_services/inventory/v1/reservations'): 'stock.reserve',
    ('POST', '/_services/inventory/v1/attachments'): 'stock.attach',
    ('POST', '/_services/inventory/v1/checkout-status'): 'stock.status',
    ('POST', '/_services/inventory/v1/handoffs'): 'stock.handoff',
})
SERVICE_OPERATIONS = MappingProxyType({('GET', READINESS_PATH): 'boundary.readiness', **CHECKOUT_OPERATIONS})
SERVICE_PRINCIPALS = MappingProxyType({
    ('opentin-books-counter', 'stock.counter'): ('opentin_service_counter_key', 'human'),
    ('opentin-woocommerce-website', 'stock.website'): ('opentin_service_website_key', 'service'),
    ('opentin-books-receiving', 'receiving.references'): ('opentin_service_receiving_key', 'human'),
})
CLAIMS = frozenset({'v', 'aud', 'service', 'purpose', 'operation', 'method', 'path', 'bodySha256',
                    'iat', 'exp', 'nonce', 'actorType', 'actorId'})
MAX_BODY_BYTES = 65536
AUTH_ERROR = 'Private Inventory service authentication required.'


@dataclass(frozen=True)
class ServiceContext:
    service: str
    purpose: str
    operation: str
    method: str
    path: str
    actor_type: str
    actor_id: str
    body_sha256: str


def is_private_service_request(request: Request) -> bool:
    path = request.scope.get('path', '')
    return (SERVICE_HEADER in request.headers or path.startswith('/_services')
            or path.startswith('/inventory/_services'))


def _unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError
        result[key] = value
    return result


def _uuid(value, *, nonce=False):
    return (type(value) is str and str(UUID(value)) == value
            and (not nonce or UUID(value).version == 4))


def _current_assertion_time(claims: dict) -> int:
    now = int(time.time())
    if claims['iat'] > now + 5 or claims['exp'] <= now:
        raise HTTPException(401, AUTH_ERROR)
    return now


def consume_nonce(claims: dict) -> None:
    _current_assertion_time(claims)
    try:
        # This commit survives command rollback and never touches the caller's Session.
        with engine.begin() as connection:
            now = _current_assertion_time(claims)
            connection.execute(delete(ServiceAssertionNonce).where(ServiceAssertionNonce.expires_at <= now))
            _current_assertion_time(claims)
            connection.execute(insert(ServiceAssertionNonce).prefix_with('OR ABORT', dialect='sqlite').values(
                service=claims['service'], nonce=claims['nonce'], expires_at=claims['exp']))
            _current_assertion_time(claims)
        _current_assertion_time(claims)
    except IntegrityError:
        raise HTTPException(401, AUTH_ERROR) from None
    except SQLAlchemyError:
        raise HTTPException(503, 'Private Inventory service is unavailable.') from None


async def authenticate_private_service(request: Request, settings: Settings) -> ServiceContext:
    try:
        path = request.scope['path']
        operation = SERVICE_OPERATIONS.get((request.method, path))
        if (operation is None or request.scope.get('raw_path') != path.encode('ascii')
                or request.scope.get('query_string') or 'content-encoding' in request.headers
                or len(request.headers.getlist(SERVICE_HEADER)) != 1):
            raise ValueError
        assertion = request.headers[SERVICE_HEADER]
        if not 1 <= len(assertion) <= 4096:
            raise ValueError
        payload, signature = assertion.split('.')
        if not re.fullmatch(r'[A-Za-z0-9_-]+', payload) or not re.fullmatch(r'[0-9a-f]{64}', signature):
            raise ValueError
        encoded = base64.urlsafe_b64decode(payload + '=' * (-len(payload) % 4))
        if base64.urlsafe_b64encode(encoded).rstrip(b'=').decode() != payload:
            raise ValueError
        claims = json.loads(encoded.decode('utf-8'), object_pairs_hook=_unique_object)
        if type(claims) is not dict or claims.keys() != CLAIMS:
            raise ValueError
        if any(type(claims[key]) is not str for key in CLAIMS - {'v', 'iat', 'exp'}):
            raise ValueError
        registered = SERVICE_PRINCIPALS.get((claims['service'], claims['purpose']))
        if registered is None:
            raise ValueError
        if operation.startswith('stock.') and (claims['service'], claims['purpose']) not in {
                ('opentin-books-counter', 'stock.counter'), ('opentin-woocommerce-website', 'stock.website')}:
            raise ValueError
        key_name, actor_type = registered
        key = getattr(settings, key_name, '')
        if type(key) is not str or not 32 <= len(key.encode()) <= 1024:
            raise ValueError
        expected = hmac.new(key.encode(), b'opentin-inventory-service:v1\n' + payload.encode(), sha256).hexdigest()
        if not hmac.compare_digest(signature, expected):
            raise ValueError
        if (type(claims['v']) is not int or claims['v'] != 1 or claims['aud'] != 'opentin-inventory-private'
                or claims['operation'] != operation or claims['method'] != request.method or claims['path'] != path
                or type(claims['iat']) is not int or type(claims['exp']) is not int
                or not 0 < claims['exp'] - claims['iat'] <= 30
                or claims['actorType'] != actor_type or not _uuid(claims['actorId'])
                or not _uuid(claims['nonce'], nonce=True) or not re.fullmatch(r'[0-9a-f]{64}', claims['bodySha256'])):
            raise ValueError
        _current_assertion_time(claims)
        lengths = request.headers.getlist('content-length')
        if len(lengths) > 1 or lengths and (not re.fullmatch(r'[0-9]+', lengths[0]) or int(lengths[0]) > MAX_BODY_BYTES):
            raise ValueError
        content_types = request.headers.getlist('content-type')
        if request.method != 'GET' and (len(content_types) != 1 or content_types[0].strip().lower() not in
                {'application/json', 'application/json; charset=utf-8'}):
            raise ValueError
        body = bytearray()
        async for chunk in request.stream():
            body.extend(chunk)
            if len(body) > MAX_BODY_BYTES:
                raise ValueError
        if (lengths and int(lengths[0]) != len(body) or request.method == 'GET' and body
                or not hmac.compare_digest(sha256(body).hexdigest(), claims['bodySha256'])):
            raise ValueError
        request._body = bytes(body)
    except (ValueError, TypeError, KeyError, AttributeError, UnicodeError, OverflowError, RecursionError):
        raise HTTPException(401, AUTH_ERROR) from None
    consume_nonce(claims)
    context = ServiceContext(claims['service'], claims['purpose'], operation, request.method, path,
                             actor_type, claims['actorId'], claims['bodySha256'])
    request.state.private_service_context = context
    return context


def require_private_service(request: Request) -> ServiceContext:
    context = getattr(request.state, 'private_service_context', None)
    if (not isinstance(context, ServiceContext) or context.method != request.method
            or context.path != request.scope.get('path')
            or SERVICE_OPERATIONS.get((context.method, context.path)) != context.operation):
        raise HTTPException(401, AUTH_ERROR)
    return context
