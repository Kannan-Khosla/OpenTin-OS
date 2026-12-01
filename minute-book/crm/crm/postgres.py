"""The existing CRM SQL interface backed by its isolated PostgreSQL schema."""
import os
import re

import psycopg


class Row(tuple):
    def __new__(cls,keys,values):
        row=super().__new__(cls,values);row.names=keys;return row
    def keys(self):return self.names
    def __getitem__(self,key):return super().__getitem__(self.names.index(key) if isinstance(key,str) else key)


def rows(cursor):
    names=[column.name for column in cursor.description] if cursor.description else []
    return lambda values:Row(names,values)


class Cursor:
    def __init__(self,cursor,returning=False):
        self.cursor=cursor;self.rowcount=cursor.rowcount
        self.lastrowid=cursor.fetchone()[0] if returning and self.rowcount else None
    def fetchone(self):return self.cursor.fetchone()
    def fetchall(self):return self.cursor.fetchall()
    def __iter__(self):return iter(self.cursor)


class Connection:
    def __init__(self,url,initialize=True):
        url=url.replace('postgresql+psycopg://','postgresql://',1)
        options={}
        if os.environ.get('DYNO'):
            options=dict(sslmode='verify-full',sslrootcert=os.environ.get('OPENTIN_CRM_DATABASE_CA_FILE','/usr/lib/ssl/certs/ca-certificates.crt'))
        self.url,self.options=url,options
        self.connection=self._connect()
        if initialize:self.connection.execute('CREATE SCHEMA IF NOT EXISTS opentin_crm')
        self.connection.execute('SET search_path TO opentin_crm, pg_catalog')

    def _connect(self):
        return psycopg.connect(self.url,autocommit=True,row_factory=rows,connect_timeout=15,**self.options)

    def execute(self,statement,args=()):
        if 'sqlite_master' in statement:
            statement="SELECT 1 FROM information_schema.tables WHERE table_schema='opentin_crm' AND table_name=?"
        returning=bool(re.match(r'INSERT INTO (contacts|events|enrollments|emails|sms|deals|users|audit)\s*\(',statement,re.I))
        if statement.startswith('INSERT OR IGNORE'):
            statement=statement.replace('INSERT OR IGNORE','INSERT',1)+' ON CONFLICT DO NOTHING'
        if returning:statement+=' RETURNING id'
        # All statements are CRM-owned SQL; values remain bound driver parameters.
        statement=statement.replace('%','%%').replace('?','%s')
        return Cursor(self.connection.execute(statement,tuple(args)),returning)

    def executescript(self,script):
        with self.connection.transaction():
            for statement in script.split(';'):
                if statement.strip():
                    statement=re.sub(r'\bINTEGER PRIMARY KEY\b','BIGSERIAL PRIMARY KEY',statement)
                    statement=re.sub(r'\bINTEGER\b','BIGINT',statement)
                    self.connection.execute(statement)

    def transaction(self):
        if self.connection.closed:
            self.connection=self._connect()
            self.connection.execute('SET search_path TO opentin_crm, pg_catalog')
        return self.connection.transaction()
    def close(self):self.connection.close()
