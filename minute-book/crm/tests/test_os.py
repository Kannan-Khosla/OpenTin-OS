"""OpenTin's integration boundary, using invented records and no provider connections."""
import base64
import hashlib
import hmac
import io
import json
import os
import tempfile
import time
import unittest
from pathlib import Path
from uuid import uuid4
from urllib.parse import urlencode
from wsgiref.util import setup_testing_defaults

from crm.os_app import create_app, initialize

SECRET='Invented private CRM gateway secret for local tests 2030'
ORIGIN='http://127.0.0.1:4383'
SUB='a1111111-1111-4111-8111-111111111111'
CSRF='b'*64

def assertion(method,path,body=b'',**overrides):
    now=int(time.time())
    claims=dict(sub=SUB,name='Local owner',aud='opentin-crm',iat=now,exp=now+15,nonce=str(uuid4()),
                crmRead=True,crmWrite=True,crmAdmin=True,analyticsRead=True,inventoryRead=True,accounting=True,
                csrf=CSRF,method=method,path='/crm'+path,origin=ORIGIN,bodySha256=hashlib.sha256(body).hexdigest())
    claims.update(overrides)
    payload=base64.urlsafe_b64encode(json.dumps(claims).encode()).rstrip(b'=').decode()
    return payload+'.'+hmac.new(SECRET.encode(),payload.encode(),hashlib.sha256).hexdigest()

def request(app,method,path,body=b'',token=None,**headers):
    env={};setup_testing_defaults(env)
    pathname,_,query=path.partition('?')
    env.update(REQUEST_METHOD=method,PATH_INFO=pathname,SCRIPT_NAME='/crm',QUERY_STRING=query,
               CONTENT_LENGTH=str(len(body)),CONTENT_TYPE='application/x-www-form-urlencoded',
               **{'wsgi.input':io.BytesIO(body),'HTTP_HOST':'127.0.0.1:4383',
                  'HTTP_ORIGIN':ORIGIN,'HTTP_X_OPENTIN_CRM_IDENTITY':token or assertion(method,path,body)})
    env.update(headers);result={}
    def start(status,values):result.update(status=int(status.split()[0]),headers=dict(values))
    result['body']=b''.join(app(env,start)).decode()
    return result

class IntegratedCRMTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        self.path=str(Path(self.tmp.name)/'crm.sqlite')
        initialize(self.path,ORIGIN)
        self.app=create_app(self.path,SECRET,ORIGIN)

    def tearDown(self):
        self.app.crm.db.close();self.tmp.cleanup()

    def test_shared_identity_prefixed_ui_and_no_native_login(self):
        page=request(self.app,'GET','/')
        self.assertEqual(page['status'],200)
        self.assertIn('OpenTin OS',page['body']);self.assertIn("href='/crm/contacts'",page['body'])
        self.assertIn("src='/crm/static/admin.js'",page['body'])
        self.assertNotIn("action='/login'",page['body'])
        for path in ('/login','/setup','/users','/account','/logout','/webhooks/woocommerce'):
            self.assertIn(request(self.app,'POST',path)['status'],(403,404,423))
        self.assertEqual(request(self.app,'GET','/',token='forged')['status'],401)
        self.assertEqual(request(self.app,'GET','/',token=assertion('GET','/',crmRead=False))['status'],403)
        self.assertEqual(request(self.app,'GET','/contacts',token=assertion('GET','/'))['status'],401)

    def test_contacts_csrf_permissions_disabled_sends_and_replay(self):
        body=f'csrf={CSRF}&email=local%40example.test&first_name=Local'.encode()
        token=assertion('POST','/contacts/new',body)
        saved=request(self.app,'POST','/contacts/new',body,token)
        self.assertEqual(saved['status'],303,saved)
        self.assertTrue(saved['headers']['Location'].startswith('/crm/contacts/'))
        self.assertEqual(self.app.crm.get_contact(1)['email'],'local@example.test')
        self.assertEqual(request(self.app,'POST','/contacts/new',body,token)['status'],409)
        self.assertEqual(request(self.app,'POST','/contacts/new',body,assertion('POST','/contacts/new',body,crmWrite=False))['status'],403)
        self.assertEqual(request(self.app,'POST','/contacts/new',body.replace(CSRF.encode(),b'bad'))['status'],403)
        self.assertEqual(request(self.app,'POST','/contacts/1/send',body)['status'],423)
        self.assertEqual(request(self.app,'POST','/contacts/1/enroll',body)['status'],423)
        self.assertEqual(request(self.app,'POST','/automations/local/toggle',body)['status'],423)
        with self.assertRaisesRegex(Exception,'disabled'):self.app.crm.send_template(1,'anything','local')
        self.assertEqual(self.app.crm.run_due(),0)
        self.assertEqual(self.app.crm.stats()['emails'],{})
        self.assertEqual(request(self.app,'POST','/contacts/new',body,HTTP_ORIGIN='https://evil.invalid')['status'],403)

    def test_failed_request_rolls_back_and_records_survive_reopen(self):
        from crm import admin
        import re
        def fail(ctx):
            ctx.crm.upsert_contact('rollback@example.test')
            raise ValueError('invented failure')
        entry=('POST',re.compile('^/local_failure$'),fail);admin.ROUTES.append(entry)
        try:self.assertEqual(request(self.app,'POST','/local_failure')['status'],400)
        finally:admin.ROUTES.remove(entry)
        self.assertIsNone(self.app.crm.find_contact('rollback@example.test'))
        self.app.crm.upsert_contact('saved@example.test')
        self.app.crm.db.close()
        self.app=create_app(self.path,SECRET,ORIGIN)
        self.assertIsNotNone(self.app.crm.find_contact('saved@example.test'))
        self.assertEqual(self.app.crm.db.execute('SELECT COUNT(*) FROM emails').fetchone()[0],0)

    def test_hosted_sqlite_is_refused(self):
        from unittest.mock import patch
        with patch.dict(os.environ,{'DYNO':'web.1'}):
            with self.assertRaisesRegex(ValueError,'PostgreSQL'):create_app(self.path,SECRET,ORIGIN)

    def test_invalid_forms_keep_their_errors_and_postgres_requires_verified_tls(self):
        response=request(self.app,'POST','/settings',f'csrf={CSRF}'.encode())
        self.assertEqual(response['status'],422,response)
        self.assertIn('is required',response['body'])
        self.assertIn("action='/crm/settings'",response['body'])
        from unittest.mock import patch,MagicMock
        from crm.postgres import Connection
        fake=MagicMock()
        with patch.dict(os.environ,{'DYNO':'web.1','OPENTIN_CRM_DATABASE_CA_FILE':'/private/local-test-ca.pem'}):
            with patch('crm.postgres.psycopg.connect',return_value=fake) as connect:
                Connection('postgresql://local.invalid/database',initialize=False)
                self.assertEqual(connect.call_args.kwargs['sslmode'],'verify-full')
                self.assertEqual(connect.call_args.kwargs['sslrootcert'],'/private/local-test-ca.pem')

@unittest.skipUnless(os.environ.get('OPENTIN_CRM_PG_TEST_URL'),'local PostgreSQL proof runs separately')
class PostgresCRMTests(unittest.TestCase):
    def test_persistence_duplicate_tags_constraints_and_atomic_rollback(self):
        url=os.environ['OPENTIN_CRM_PG_TEST_URL'];initialize(url,ORIGIN)
        app=create_app(url,SECRET,ORIGIN)
        try:
            cid=app.crm.upsert_contact('pg-local@example.test')
            app.crm.add_tag(cid,'local');app.crm.add_tag(cid,'local')
            app.crm.set_stage(cid,'Sales','Lead')
            self.assertEqual(app.crm.get_contact(cid)['tags'],['local'])
            with self.assertRaises(ValueError):
                with app.crm.db.transaction():
                    app.crm.upsert_contact('pg-rollback@example.test')
                    raise ValueError('rollback')
            self.assertIsNone(app.crm.find_contact('pg-rollback@example.test'))
            response=request(app,'GET','/pipeline');self.assertEqual(response['status'],200,response)
            def form(path,**values):return request(app,'POST',path,urlencode({'csrf':CSRF,**values}).encode())
            self.assertEqual(form('/contacts/import',list_name='local-pg',csv='email,first_name\npg-import@example.test,Imported')['status'],200)
            self.assertEqual(form('/templates/email/new',key='pg_template',kind='internal',subject='Local PG draft',html='<p>Local draft</p>')['status'],303)
            self.assertEqual(form('/templates/sms/new',key='pg_sms',kind='internal',body='Local draft')['status'],303)
            self.assertEqual(form('/segments/new',key='pg_segment',name='Local PG',rules=json.dumps({'has_tag':'local'}))['status'],303)
            auto={'name':'Local PG automation','trigger':{'event':'form.submitted'},'steps':[{'action':'wait','days':1}],'active':False}
            body=json.dumps({'automation':auto}).encode()
            saved=request(app,'POST','/automations//save',body,HTTP_X_CSRF_TOKEN=CSRF,CONTENT_TYPE='application/json')
            self.assertEqual(saved['status'],200,saved)
            for path in ('/','/contacts','/templates','/segments','/automations','/automations/local_pg_automation','/messages','/settings'):
                response=request(app,'GET',path);self.assertEqual(response['status'],200,response)
            self.assertEqual(app.crm.db.execute('SELECT COUNT(*) FROM contacts').fetchone()[0],2)
            app.crm.db.connection.close()
            response=request(app,'GET','/contacts')
            self.assertEqual(response['status'],200,'A dropped idle database connection must recover without replaying writes.')
        finally:app.crm.db.close()
        second=create_app(url,SECRET,ORIGIN)
        try:self.assertEqual(second.crm.get_contact(cid)['email'],'pg-local@example.test')
        finally:second.crm.db.close()
