"""Private Analytics service supervised by the single OpenTin OS web entry point."""
from contextlib import asynccontextmanager
import os
from pathlib import Path
import sys

from starlette.applications import Starlette
from starlette.middleware.wsgi import WSGIMiddleware
from starlette.responses import JSONResponse
from starlette.routing import Mount,Route

from dashboard.app import create_app
from dashboard.database_store import DatabaseStore
sys.path.insert(0,str(Path(__file__).resolve().parent.parent/'crm'))
from crm.os_app import create_app as create_crm,initialize as initialize_crm

store=DatabaseStore(os.environ['OPENTIN_ANALYTICS_DATABASE_URL'])
if not os.environ.get('DYNO'):store.initialize()
store.verify()
flask_app=create_app(os_secret=os.environ['OPENTIN_ANALYTICS_INTERNAL_SECRET'],
    public_origin=os.environ['OPENTIN_ANALYTICS_PUBLIC_ORIGIN'],database_store=store,
    session_key=os.environ['OPENTIN_ANALYTICS_SESSION_KEY'])
if not os.environ.get('DYNO'):initialize_crm(os.environ['OPENTIN_CRM_DATABASE_URL'],os.environ['OPENTIN_CRM_PUBLIC_ORIGIN'])
crm_app=create_crm(os.environ['OPENTIN_CRM_DATABASE_URL'],os.environ['OPENTIN_CRM_INTERNAL_SECRET'],os.environ['OPENTIN_CRM_PUBLIC_ORIGIN'])


@asynccontextmanager
async def lifespan(app):
    try:yield
    finally:
        store.close();crm_app.crm.db.close()


async def health(request):
    return JSONResponse({'status':'ok','service':'opentin-analytics-crm'})


app=Starlette(routes=[Route('/health',health),Mount('/analytics',app=WSGIMiddleware(flask_app)),Mount('/crm',app=WSGIMiddleware(crm_app))],lifespan=lifespan)
