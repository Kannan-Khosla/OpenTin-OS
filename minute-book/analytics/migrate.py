"""Add only the isolated Analytics tables; never delete or rewrite other app data."""
import os
from dashboard.database_store import DatabaseStore

store=DatabaseStore(os.environ['OPENTIN_ANALYTICS_DATABASE_URL'])
try:
    store.initialize()
    store.verify()
    print('OpenTin Analytics database is ready.')
finally:
    store.close()
