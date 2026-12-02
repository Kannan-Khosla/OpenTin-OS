"""Durable integrated drafts/settings/audit, isolated from Inventory and Books tables."""
import json
import os

from sqlalchemy import Column,Integer,MetaData,String,Table,Text,create_engine,delete,insert,select,update
from sqlalchemy.schema import CreateSchema

from . import email_store


class DatabaseStore:
    def __init__(self,url):
        if url.startswith(('postgres://','postgresql://')):url='postgresql+psycopg://'+url.split('://',1)[1]
        if not url.startswith(('sqlite:///','postgresql+psycopg://')):raise ValueError('Unsupported Analytics database.')
        if os.environ.get('DYNO') and url.startswith('sqlite'):raise ValueError('Hosted Analytics requires PostgreSQL.')
        options={'connect_args':{'timeout':15}} if url.startswith('sqlite') else {'pool_size':2,'max_overflow':0}
        if os.environ.get('DYNO'):
            options['connect_args']={'sslmode':'verify-full','sslrootcert':os.environ.get('OPENTIN_ANALYTICS_DATABASE_CA_FILE','/usr/lib/ssl/certs/ca-certificates.crt')}
        self.engine=create_engine(url,pool_pre_ping=True,**options)
        schema='opentin_analytics' if self.engine.dialect.name=='postgresql' else None
        self.metadata=MetaData(schema=schema)
        self.documents=Table('documents',self.metadata,Column('kind',String(24),primary_key=True),Column('id',String(64),primary_key=True),Column('payload',Text,nullable=False))
        self.audit=Table('audit',self.metadata,Column('id',Integer,primary_key=True,autoincrement=True),Column('payload',Text,nullable=False))
        self.chats=Table('chat_questions',self.metadata,Column('id',Integer,primary_key=True,autoincrement=True),
            Column('at',String(20),nullable=False,index=True),Column('payload',Text,nullable=False))

    def initialize(self):
        with self.engine.begin() as connection:
            if self.metadata.schema:connection.execute(CreateSchema(self.metadata.schema,if_not_exists=True))
            self.metadata.create_all(connection)

    def close(self):self.engine.dispose()

    def verify(self):
        with self.engine.connect() as connection:
            connection.execute(select(self.documents).limit(0))
            connection.execute(select(self.audit).limit(0))
            connection.execute(select(self.chats).limit(0))

    def _kind(self,kind):
        if kind not in (*email_store.KINDS,'settings'):raise ValueError('Unknown Analytics document kind.')

    def get(self,kind,item_id):
        self._kind(kind);email_store._check_id(item_id)
        with self.engine.connect() as connection:
            value=connection.scalar(select(self.documents.c.payload).where(self.documents.c.kind==kind,self.documents.c.id==item_id))
            return json.loads(value) if value else None

    def list_items(self,kind):
        self._kind(kind)
        with self.engine.connect() as connection:
            rows=[json.loads(value) for value in connection.scalars(select(self.documents.c.payload).where(self.documents.c.kind==kind))]
        return sorted(rows,key=email_store._stamp,reverse=True)

    def save(self,kind,item):
        self._kind(kind)
        if not isinstance(item,dict):raise ValueError('An item is a dict.')
        data=dict(item);data['id']=email_store._check_id(data.get('id') or email_store.new_id(email_store.PREFIXES[kind]))
        condition=(self.documents.c.kind==kind,self.documents.c.id==data['id'])
        with self.engine.begin() as connection:
            existing=connection.scalar(select(self.documents.c.payload).where(*condition).with_for_update())
            now=email_store._now().isoformat(timespec='microseconds')
            data['created_at']=(json.loads(existing) if existing else {}).get('created_at') or now
            data['updated_at']=now
            values={'kind':kind,'id':data['id'],'payload':json.dumps(data,ensure_ascii=False)}
            if existing:connection.execute(update(self.documents).where(*condition).values(payload=values['payload']))
            else:connection.execute(insert(self.documents).values(**values))
        return data

    def delete(self,kind,item_id):
        self._kind(kind);email_store._check_id(item_id)
        with self.engine.begin() as connection:return connection.execute(delete(self.documents).where(self.documents.c.kind==kind,self.documents.c.id==item_id)).rowcount==1

    def append_log(self,entry):
        with self.engine.begin() as connection:connection.execute(insert(self.audit).values(payload=json.dumps(entry,ensure_ascii=False)))

    def append_chat(self,entry):
        with self.engine.begin() as connection:
            connection.execute(insert(self.chats).values(at=entry['at'],payload=json.dumps(entry,ensure_ascii=False)))

    def read_chats(self,since,limit=500):
        with self.engine.connect() as connection:
            return [json.loads(value) for value in connection.scalars(select(self.chats.c.payload)
                .where(self.chats.c.at>=since).order_by(self.chats.c.at.desc(),self.chats.c.id.desc()).limit(min(int(limit),2000)))]

    def read_log(self,limit=200):
        if limit<=0:return []
        with self.engine.connect() as connection:
            return [json.loads(value) for value in connection.scalars(select(self.audit.c.payload).order_by(self.audit.c.id.desc()).limit(min(int(limit),1000)))]
