"""The email kit: build, check and preview OpenTin marketing emails before Resend sends them.

Pure Python with no network calls: the Resend client and the dashboard pages sit on top.
  settings     who the email is from and the fixed footer lines (CASL, nicotine warning)
  builder      blocks -> email-safe HTML and plain text, UTM tagging, JSON round-trip
  products     product cards from the WooCommerce export, linked to their real page
  compliance   pre-send checks: claims a nicotine brand can't make, CASL, broken links
  starters     four editable starter emails
"""
from .builder import (BLOCK_KINDS, Block, BlockKind, EmailDraft, draft_from_dict, draft_to_dict, render_html,
                      render_text, resolve_slug, slugify, tag_url)
from .compliance import Issue, can_send, check
from .products import ProductCard, find_products, load_products
from .settings import SENDER, UNSUBSCRIBE_TOKEN, SenderSettings, load_sender
from .starters import STARTERS, abandoned_cart, restock, welcome, win_back

__all__ = [
    "BLOCK_KINDS", "Block", "BlockKind", "EmailDraft", "draft_from_dict", "draft_to_dict", "render_html",
    "render_text", "resolve_slug", "slugify", "tag_url",
    "Issue", "can_send", "check",
    "ProductCard", "find_products", "load_products",
    "SENDER", "UNSUBSCRIBE_TOKEN", "SenderSettings", "load_sender",
    "STARTERS", "abandoned_cart", "restock", "welcome", "win_back",
]
