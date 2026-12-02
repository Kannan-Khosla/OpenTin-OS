"""Only the local OpenTin gateway may delegate an authenticated Analytics request."""
import base64
import hashlib
import hmac
import json
import re
import threading
import time
from urllib.parse import urlsplit
from uuid import UUID

from flask import abort,g,request,session


def install(app,secret,origin,store,session_key=None):
    address=urlsplit(origin)
    if not isinstance(secret,str) or len(secret.encode())<32 or store is None:
        raise ValueError('Integrated Analytics requires private identity and SQL storage.')
    if address.username or address.password or address.path not in ('','/') or address.query or address.fragment or (
        address.scheme!='https' and not (address.scheme=='http' and address.hostname in ('localhost','127.0.0.1'))):
        raise ValueError('Analytics requires an exact public origin.')
    app.secret_key=session_key or hmac.new(secret.encode(),b'opentin-analytics-session-v1',hashlib.sha256).hexdigest()
    app.config.update(OPENTIN_OS=True,SESSION_COOKIE_NAME='opentin_analytics',SESSION_COOKIE_PATH='/analytics',
        SESSION_COOKIE_SECURE=address.scheme=='https',TRUSTED_HOSTS=[address.hostname])
    from . import email_store
    email_store.backend=store
    from . import chat_log
    chat_log.backend=store
    app.config['CHAT_INGEST_KEY']=chat_log.ingest_key(secret)
    nonces={};lock=threading.Lock()

    @app.before_request
    def authenticate():
        if request.path=='/internal/chat-questions' and request.method=='POST':return  # bearer key checked by the route
        raw=request.headers.get('X-OpenTin-Analytics-Identity','')
        try:
            if len(raw)>4096:raise ValueError
            payload,signature=raw.split('.')
            if not re.fullmatch(r'[A-Za-z0-9_-]+',payload) or not re.fullmatch(r'[a-f0-9]{64}',signature):raise ValueError
            expected=hmac.new(secret.encode(),payload.encode(),hashlib.sha256).hexdigest()
            if not hmac.compare_digest(signature,expected):raise ValueError
            claims=json.loads(base64.urlsafe_b64decode(payload+'='*(-len(payload)%4)))
            now=int(time.time())
            if not isinstance(claims,dict) or claims.get('aud')!='opentin-analytics':raise ValueError
            if any(type(claims.get(key)) is not bool for key in ('analyticsRead','analyticsManage','inventoryRead','accounting')):raise ValueError
            if type(claims.get('iat')) is not int or type(claims.get('exp')) is not int:raise ValueError
            if claims['exp']!=claims['iat']+15 or claims['iat']>now+5 or claims['exp']<=now:raise ValueError
            if str(UUID(claims['sub']))!=claims['sub'] or str(UUID(claims['nonce'],version=4))!=claims['nonce']:raise ValueError
            path=request.script_root+request.path+('?' + request.query_string.decode('ascii') if request.query_string else '')
            if claims.get('method')!=request.method or claims.get('path')!=path or claims.get('origin')!=origin:raise ValueError
            if not hmac.compare_digest(claims.get('bodySha256',''),hashlib.sha256(request.get_data(cache=True)).hexdigest()):raise ValueError
        except (ValueError,TypeError,KeyError,UnicodeError):abort(401,'Use the shared OpenTin OS sign-in.')
        if not claims['analyticsRead']:abort(403)
        if session.get('os_subject')!=claims['sub']:
            session.clear();session['os_subject']=claims['sub']
        g.os_user=claims
        if request.method=='POST':
            if request.headers.get('Origin')!=origin:abort(403)
            if request.endpoint!='switch_view' and not claims['analyticsManage']:abort(403)
            with lock:
                for key,expiry in list(nonces.items()):
                    if expiry<=now:del nonces[key]
                if claims['nonce'] in nonces:abort(409,'This request was already used.')
                if len(nonces)>=10000:abort(503,'Please retry shortly.')
                nonces[claims['nonce']]=claims['exp']
            action=request.form.get('action','save').partition(':')[0]
            if action in ('test','push','send','sync','enable') or request.endpoint in ('domain_check','segment_create'):
                abort(423,'External email publishing and sending are disabled. Drafts stay in OpenTin.')

    @app.context_processor
    def workspace():
        return {'os_context':True,'os_user':getattr(g,'os_user',{}),'external_writes_enabled':False,
            'can_manage':getattr(g,'os_user',{}).get('analyticsManage',False)}
