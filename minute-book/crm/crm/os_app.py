"""CRM mounted inside OpenTin OS, with delegated identity and no external execution."""
import base64
from contextlib import contextmanager
import hashlib
import hmac
import io
import json
import re
import sqlite3
import time
from urllib.parse import urlsplit
from uuid import UUID

from . import admin,auth
from .core import CRM
from .errors import ConfigError

IDENTITIES='''CREATE TABLE IF NOT EXISTS os_identities (
 subject TEXT PRIMARY KEY, user_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE)'''


class DisabledProvider:
    live=False
    def send(self,*args,**kwargs):raise ConfigError('CRM sending is disabled.')


@contextmanager
def transaction(db):
    if hasattr(db,'transaction'):
        with db.transaction():yield
    else:
        db.execute('BEGIN')
        try:yield
        except BaseException:db.execute('ROLLBACK');raise
        else:db.execute('COMMIT')


def initialize(database,origin):
    crm=CRM(database,DisabledProvider(),'migration-only-no-sends',execution_enabled=False)
    try:
        auth.ensure_schema(crm.db);crm.db.executescript(IDENTITIES)
        with transaction(crm.db):
            defaults=dict(business_name='OpenTin',base_url=origin.rstrip('/')+'/crm',timezone='America/Edmonton',
                          pipelines={'Sales':['Lead','Qualified','Proposal','Won','Lost']})
            for key,value in defaults.items():
                if key not in crm.settings:crm.set_setting(key,value)
    finally:crm.db.close()


class Rejected(Exception):
    def __init__(self,status,message,result=None):self.status,self.message,self.result=status,message,result


def create_app(database,secret,origin):
    address=urlsplit(origin)
    if not isinstance(secret,str) or len(secret.encode())<32:raise ValueError('CRM requires a private service secret.')
    if address.username or address.password or address.path not in ('','/') or address.query or address.fragment or (
        address.scheme!='https' and not (address.scheme=='http' and address.hostname in ('localhost','127.0.0.1'))):
        raise ValueError('CRM requires an exact public origin.')
    crm=CRM(database,DisabledProvider(),secret,sms_provider=DisabledProvider(),initialize=False,execution_enabled=False)
    try:
        for table in ('contacts','settings','users','os_identities'):crm.db.execute(f'SELECT * FROM {table} LIMIT 0')
    except BaseException:crm.db.close();raise
    nonces={}

    def authenticate(environ,body):
        try:
            raw=environ.get('HTTP_X_OPENTIN_CRM_IDENTITY','')
            if len(raw)>4096:raise ValueError
            payload,signature=raw.split('.')
            if not re.fullmatch(r'[A-Za-z0-9_-]+',payload) or not re.fullmatch(r'[a-f0-9]{64}',signature):raise ValueError
            expected=hmac.new(secret.encode(),payload.encode(),hashlib.sha256).hexdigest()
            if not hmac.compare_digest(signature,expected):raise ValueError
            c=json.loads(base64.urlsafe_b64decode(payload+'='*(-len(payload)%4)))
            now=int(time.time())
            if not isinstance(c,dict) or c.get('aud')!='opentin-crm':raise ValueError
            if any(type(c.get(key)) is not bool for key in ('crmRead','crmWrite','crmAdmin','analyticsRead','inventoryRead','accounting')):raise ValueError
            if type(c.get('iat')) is not int or type(c.get('exp')) is not int:raise ValueError
            if c['exp']!=c['iat']+15 or c['iat']>now+5 or c['exp']<=now:raise ValueError
            if str(UUID(c['sub']))!=c['sub'] or str(UUID(c['nonce'],version=4))!=c['nonce']:raise ValueError
            path=environ.get('SCRIPT_NAME','')+environ['PATH_INFO']
            if environ.get('QUERY_STRING'):path+='?'+environ['QUERY_STRING']
            if c.get('method')!=environ['REQUEST_METHOD'] or c.get('path')!=path or c.get('origin')!=origin:raise ValueError
            if not hmac.compare_digest(c.get('bodySha256',''),hashlib.sha256(body).hexdigest()):raise ValueError
            if not re.fullmatch('[a-f0-9]{64}',c.get('csrf','')):raise ValueError
        except (ValueError,TypeError,KeyError,UnicodeError):raise Rejected(401,'Use the shared OpenTin OS sign-in.') from None
        if not c['crmRead']:raise Rejected(403,'Your account does not have CRM access.')
        if environ['REQUEST_METHOD']=='POST':
            if environ.get('HTTP_ORIGIN')!=origin:raise Rejected(403,'Submit forms from OpenTin OS.')
            if not c['crmWrite'] and environ['PATH_INFO']!='/templates/preview':raise Rejected(403,'Your account has read-only CRM access.')
            for nonce,expiry in list(nonces.items()):
                if expiry<=now:del nonces[nonce]
            if c['nonce'] in nonces:raise Rejected(409,'This request was already used.')
            if len(nonces)>=10000:raise Rejected(503,'Please retry shortly.')
            nonces[c['nonce']]=c['exp']
        return c

    def adapt(result):
        status,ctype,payload,headers=result
        headers=[(key,('/crm'+value if value.startswith('/') and not value.startswith('/crm/') else value)) if key=='Location' else (key,value) for key,value in headers]
        if ctype.startswith('text/html'):
            payload=re.sub(r"((?:href|src|action|data-save-url)=['\"])/(?!/|crm(?:/|['\"]))",r'\1/crm/',payload)
        elif ctype=='application/json':
            data=json.loads(payload)
            if isinstance(data,dict) and isinstance(data.get('url'),str) and data['url'].startswith('/'):
                data['url']='/crm'+data['url'];payload=json.dumps(data)
        return status,ctype,payload,headers

    def app(environ,start_response):
        try:
            length=int(environ.get('CONTENT_LENGTH') or 0)
            if length<0 or length>admin.MAX_FORM:raise Rejected(413,'CRM request is too large.')
            body=environ['wsgi.input'].read(length)
            environ['wsgi.input']=io.BytesIO(body)
            with crm.lock:
                claims=authenticate(environ,body)
                path=environ.get('PATH_INFO','/')
                if path.startswith(('/webhooks/','/api/','/u/')):raise Rejected(404,'This endpoint is not enabled in OpenTin OS.')
                if environ['REQUEST_METHOD']=='POST' and re.search(r'/(send|enroll|toggle)$',path):
                    raise Rejected(423,'Email, SMS and automation execution are disabled. Drafts remain available.')
                with transaction(crm.db):
                    mapping=crm.db.execute('SELECT user_id FROM os_identities WHERE subject=?',(claims['sub'],)).fetchone()
                    role='owner' if claims['crmAdmin'] else 'staff' if claims['crmWrite'] else 'viewer'
                    name=str(claims.get('name') or 'OpenTin staff')[:120]
                    if mapping:
                        uid=mapping['user_id'];crm.db.execute('UPDATE users SET name=?,role=? WHERE id=?',(name,role,uid))
                    else:
                        uid=crm.db.execute('INSERT INTO users(email,name,role,password_hash,created_at) VALUES (?,?,?,?,?)',
                            (claims['sub']+'@identity.opentin.invalid',name,role,'!',crm.now())).lastrowid
                        crm.db.execute('INSERT INTO os_identities(subject,user_id) VALUES (?,?)',(claims['sub'],uid))
                    environ['opentin.os_user']=dict(id=uid,name=name,email=claims['sub'],role=role)
                    environ['opentin.os_claims']=claims
                    result=admin.handle(crm,{},environ,{})
                    if int(result[0].split()[0])>=400:raise Rejected(int(result[0].split()[0]),'CRM request was not saved.',result=result)
            status,ctype,payload,headers=adapt(result)
        except Rejected as exc:
            if exc.result:status,ctype,payload,headers=adapt(exc.result)
            else:status=f'{exc.status} Error';ctype='application/json';payload=json.dumps({'errors':[exc.message]});headers=[]
        except (ValueError,KeyError,ConfigError,sqlite3.IntegrityError):
            status='400 Bad Request';ctype='application/json';payload=json.dumps({'errors':['CRM request was not saved. Check the form and retry.']});headers=[]
        except Exception:
            status='503 Service Unavailable';ctype='application/json';payload=json.dumps({'errors':['CRM is temporarily unavailable. Please retry.']});headers=[]
        if isinstance(payload,str):payload=payload.encode()
        start_response(status,[('Content-Type',ctype),('Content-Length',str(len(payload))),('Cache-Control','private, no-store'),('X-Content-Type-Options','nosniff'),*headers])
        return [payload]
    app.crm=crm
    return app
