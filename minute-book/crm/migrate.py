"""Add only CRM's own tables and operational configuration; no customer/demo records."""
import os
from crm.os_app import initialize

initialize(os.environ['OPENTIN_CRM_DATABASE_URL'],os.environ['OPENTIN_CRM_PUBLIC_ORIGIN'])
print('OpenTin CRM database is ready.')
