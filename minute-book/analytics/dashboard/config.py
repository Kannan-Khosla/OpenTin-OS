"""Where the dashboard reads its real data from. Override OPENTIN_SEO_DIR to point at another copy."""
import os
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = Path(os.environ.get('OPENTIN_ANALYTICS_DATA_DIR',str(PROJECT_ROOT / 'data')))
IMPORTS_DIR = DATA_DIR / "imports"      # drop GA4 / Search Console exports here
MANUAL_DIR = DATA_DIR / "manual"        # hand-recorded observations and milestones

OPENTIN_SEO_DIR = Path(os.environ.get("OPENTIN_SEO_DIR", r"C:\Users\Abdul\PycharmProjects\opentin-seo"))
CATALOGUE_DIR = OPENTIN_SEO_DIR / "evidence" / "catalogue"
SNAPSHOT_DIR = OPENTIN_SEO_DIR / "out" / "snapshots"
SITEMAP_CSV = OPENTIN_SEO_DIR / "out" / "sitemap_urls.csv"

TIMEZONE = "America/Edmonton"
INTEGRATED = bool(os.environ.get('OPENTIN_ANALYTICS_INTERNAL_SECRET'))
GOOGLE_CREDENTIALS_JSON = os.environ.get('OPENTIN_ANALYTICS_GOOGLE_CREDENTIALS_JSON','')

# Live Google connection (read-only service account). The key file is a secret: it lives outside every
# project folder and is only ever handed to Google's own library, never read or printed here.
GOOGLE_KEY_FILE = Path(os.environ.get("GOOGLE_APPLICATION_CREDENTIALS",
                                      r"C:\Users\Abdul\.secrets\opentin-dashboard-reader.json"))
GA4_PROPERTY_ID = os.environ.get("OPENTIN_GA4_PROPERTY_ID", "555488059")   # "OpenTin - opentin.ca"
GSC_SITE_URL = os.environ.get("OPENTIN_GSC_SITE", "https://opentin.ca/")    # URL-prefix property
LIVE_GOOGLE = os.environ.get("OPENTIN_LIVE_GOOGLE", "1") != "0"             # tests switch it off
LIVE_WINDOW_DAYS = 28

# Live Resend connection (key in the RESEND_API_KEY user environment variable; never stored in files).
LIVE_RESEND = os.environ.get("OPENTIN_LIVE_RESEND", "1") != "0"             # tests switch it off
RESEND_DOMAIN = "updates.opentin.ca"
