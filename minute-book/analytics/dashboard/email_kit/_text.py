"""Small text helpers shared by the builder, the product picker and the compliance guard.

They live here, not in builder.py, so products.py can use slugify without a circular import.
"""
import re
import unicodedata
from urllib.parse import urlsplit

_APOSTROPHES = re.compile(r"['’]")
_NON_SLUG = re.compile(r"[^a-z0-9]+")


def slugify(text: str) -> str:
    """WordPress-style slug: ASCII, lowercase, hyphens. "Piña Colada 16.5mg" -> "pina-colada-16-5mg"."""
    text = unicodedata.normalize("NFKD", str(text)).encode("ascii", "ignore").decode()
    return _NON_SLUG.sub("-", _APOSTROPHES.sub("", text).lower()).strip("-")


def is_valid_link(url: str) -> bool:
    """An absolute http(s) address with a real host, or a mailto: with an @. Anything else is refused."""
    url = (url or "").strip()
    if not url or any(c.isspace() for c in url):
        return False
    if url.lower().startswith("mailto:"):
        return "@" in url[7:]
    try:
        parts = urlsplit(url)
    except ValueError:
        return False
    host = parts.hostname or ""
    return parts.scheme.lower() in ("http", "https") and "." in host and not host.startswith(".")
