"""Products for email blocks, read (read-only) from the WooCommerce export the dashboard already uses.

The export has no permalink column, so each product's link is found by matching its slug
against the /product/<slug>/ URLs in the latest sitemap capture. WordPress turned "&" into
"and" for some products and dropped it for others, so both spellings are tried. A product
with no match links to the shop page instead of a guessed URL that might 404.

Names and brands are HTML-encoded in the export ("Cola &amp; Vanilla"): they're decoded once
here and escaped again by the builder. Results are cached until either file changes.
"""
import csv
import html
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable

from .. import config
from ._text import slugify

SITE = "https://opentin.ca/"
SHOP_URL = "https://opentin.ca/shop-2/"

_cache: dict[tuple, list[tuple["ProductCard", bool]]] = {}


@dataclass(frozen=True)
class ProductCard:
    id: str
    name: str
    brand: str
    strength: str
    url: str
    image_url: str | None
    price: str | None
    in_stock: bool


def _newest_export(folder: Path) -> Path | None:
    """The export with the latest date in its name (wc-product-export-YYYY-MM-DD.csv)."""
    files = sorted(folder.glob("wc-product-export-*.csv")) if folder.exists() else []
    return files[-1] if files else None


def _mtime(path: Path) -> float | None:
    try:
        return path.stat().st_mtime
    except OSError:
        return None


def _product_urls(sitemap: Path) -> dict[str, str]:
    """slug -> URL for every https://opentin.ca/product/<slug>/ in the sitemap capture."""
    if not sitemap.exists():
        return {}
    with sitemap.open(encoding="utf-8-sig", newline="") as f:
        urls = {(r.get("url") or "").strip() for r in csv.DictReader(f)}
    prefix = SITE + "product/"
    return {u[len(prefix):].strip("/"): u for u in urls if u.startswith(prefix) and u[len(prefix):].strip("/")}


def _slug_candidates(name: str) -> list[str]:
    return [slugify(name), slugify(name.replace("&", " and "))]


def _price(row: dict) -> str | None:
    for column in ("Sale price", "Regular price"):
        try:
            value = float((row.get(column) or "").strip())
        except ValueError:
            continue
        if value > 0:
            return f"${value:.2f}"
    return None


def _strength(row: dict) -> str:
    n = 1
    while f"Attribute {n} name" in row:
        if "strength" in row[f"Attribute {n} name"].lower():
            return html.unescape(row.get(f"Attribute {n} value(s)", "").strip())
        n += 1
    return ""


def _image(row: dict) -> str | None:
    first = (row.get("Images") or "").split(",")[0].strip()
    return first if first.startswith(("https://", "http://")) else None


def _card(row: dict, urls: dict[str, str]) -> ProductCard:
    name = html.unescape(row["Name"].strip())
    url = next((urls[s] for s in _slug_candidates(name) if s in urls), SHOP_URL)
    return ProductCard(
        id=row["ID"].strip(), name=name, brand=html.unescape((row.get("Brands") or "").strip()),
        strength=_strength(row), url=url, image_url=_image(row), price=_price(row),
        in_stock=(row.get("In stock?") or "").strip() == "1",
    )


def _all() -> list[tuple[ProductCard, bool]]:
    export, sitemap = _newest_export(config.CATALOGUE_DIR), config.SITEMAP_CSV
    if export is None:
        return []
    key = (str(export), _mtime(export), str(sitemap), _mtime(sitemap))
    if key not in _cache:
        urls = _product_urls(sitemap)
        with export.open(encoding="utf-8-sig", newline="") as f:
            rows = [r for r in csv.DictReader(f) if (r.get("ID") or "").strip() and (r.get("Name") or "").strip()]
        _cache.clear()
        _cache[key] = [(_card(r, urls), (r.get("Published") or "").strip() == "1") for r in rows]
    return _cache[key]


def load_products(published_only: bool = True) -> list[ProductCard]:
    """Every product in the newest export, in export order; by default only published ones."""
    return [card for card, published in _all() if published or not published_only]


def find_products(ids: Iterable) -> list[ProductCard]:
    """The published products with these ids, in the order asked; unknown or unpublished ids are skipped."""
    by_id = {p.id: p for p in load_products()}
    return [by_id[str(i).strip()] for i in ids if str(i).strip() in by_id]
