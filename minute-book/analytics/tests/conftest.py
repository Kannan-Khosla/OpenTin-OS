import os
import sys
from pathlib import Path

import pytest

os.environ["OPENTIN_LIVE_GOOGLE"] = "0"  # tests never call Google; the live mapping is tested with fakes
os.environ["OPENTIN_LIVE_RESEND"] = "0"  # nor Resend
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from dashboard import config  # noqa: E402
from dashboard.fixtures import build_demo_payload  # noqa: E402
from dashboard.real import build_real_payload  # noqa: E402

HAS_EVIDENCE = (config.CATALOGUE_DIR.exists() and config.SNAPSHOT_DIR.exists())
needs_evidence = pytest.mark.skipif(not HAS_EVIDENCE, reason="opentin-seo evidence folder not on this machine")


@pytest.fixture(scope="session")
def demo():
    return build_demo_payload()


@pytest.fixture(scope="session")
def real():
    return build_real_payload()


@pytest.fixture
def catalogue(tmp_path, monkeypatch):
    """Invented export exercises real rendering without the original author's client files."""
    from functools import partial
    from dashboard import sources
    folder = tmp_path / 'catalogue'
    folder.mkdir()
    (folder / 'wc-product-export-2026-11-30.csv').write_text(
        'ID,Published,In stock?,Brands\n1,1,1,Fixture A\n2,1,1,Fixture A\n3,-1,0,Fixture B\n')
    monkeypatch.setattr(sources, 'read_catalogue', partial(sources.read_catalogue, folder))
