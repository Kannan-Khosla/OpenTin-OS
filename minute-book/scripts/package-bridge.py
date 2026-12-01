"""Build the installable WordPress archives from their reviewed source only."""
from pathlib import Path
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED
from hashlib import sha256

root = Path(__file__).resolve().parents[1]
for name in ["opentin-minute-book-bridge", "opentin-workspace-identity"]:
    source = root / "wordpress" / name
    target = root / "artifacts" / (name + ".zip")
    target.parent.mkdir(exist_ok=True)
    with ZipFile(target, "w") as archive:
        for file in sorted([*source.glob("*.php"), *source.glob("README.md")]):
            entry = ZipInfo(name + "/" + file.name)
            entry.compress_type = ZIP_DEFLATED
            entry.external_attr = 0o100644 << 16
            archive.writestr(entry, file.read_bytes())
    print(f"{target.name} · SHA-256 {sha256(target.read_bytes()).hexdigest()}")
