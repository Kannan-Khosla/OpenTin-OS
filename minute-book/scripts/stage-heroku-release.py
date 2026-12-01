#!/usr/bin/env python3
"""Copy only application source into a new, isolated Heroku release directory."""
from pathlib import Path
import shutil
import tempfile

source = Path(__file__).resolve().parents[1]
destination = Path(tempfile.mkdtemp(prefix="opentin-os-release-"))
files = [
    "package.json", "package-lock.json", "Procfile", "Aptfile", ".gitignore", ".slugignore", ".dockerignore", ".python-version", "requirements.txt",
    "index.html", "vite.config.js", "README.md", "DEPLOYMENT.md", "WOO_SETUP.md",
    "INVENTORY_CONTRACT.md", "PRODUCT_COMPLETION.md", "BUILD_PLAN.md",
    "ACCOUNTING_CONTRACT.md", "ACCOUNTING_SETUP.md", "ERPNEXT_CONTRACT.md", "ERPNEXT_SETUP.md", ".env.erpnext.example",
    "GST_CONTRACT.md", "GST_SETUP.md", "WORKSPACES_SETUP.md",
    "artifacts/opentin-minute-book-bridge.zip",
]
folders = ["server", "src", "public", "scripts", "tests", "wordpress", "deploy"]

def copy(path, base=source, prefix=Path(".")):
    if path == source / 'crm/crm/testing.py':
        return
    if path.is_symlink():
        raise RuntimeError("Release sources must not contain symbolic links")
    if path.is_dir():
        for child in sorted(path.iterdir()):
            if child.name not in {".DS_Store", "__pycache__", ".env"}:
                copy(child, base, prefix)
    elif path.is_file():
        if path.name.startswith(".env") and not path.name.endswith(".example"):
            return
        target = destination / prefix / path.relative_to(base)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(path, target)

try:
    for relative in files:
        path = source / relative
        if not path.is_file():
            raise RuntimeError(f"Missing release source: {relative}")
        copy(path)
    for relative in folders:
        path = source / relative
        if path.is_dir():
            copy(path)
    for relative in ['analytics/dashboard','analytics/asgi.py','analytics/migrate.py','analytics/requirements.txt','crm/crm','crm/migrate.py']:
        path=source/relative
        if not path.exists():raise RuntimeError(f'Missing Analytics release source: {relative}')
        copy(path)
    inventory = source.parent / "Opentin Inventory"
    for relative in ["backend/app", "backend/alembic", "backend/scripts", "backend/requirements.txt", "backend/alembic.ini", "frontend/src", "frontend/public", "frontend/index.html", "frontend/package.json", "frontend/package-lock.json", "frontend/vite.config.js"]:
        path = inventory / relative
        if not path.exists():
            raise RuntimeError(f"Missing Inventory release source: {relative}")
        copy(path, inventory, Path("inventory"))
except Exception:
    shutil.rmtree(destination)
    raise
print(destination)
