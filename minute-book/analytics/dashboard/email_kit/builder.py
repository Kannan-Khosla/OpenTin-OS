"""Email drafts as a list of blocks, rendered to email-safe HTML and to plain text.

Gmail and Outlook drop <style> sheets, web fonts and scripts, so the HTML is a 600px table
layout with inline styles only (Outlook gets a fixed-width wrapper in a conditional comment).
Every opentin.ca link is UTM-tagged so GA4 can credit email visits to their campaign.

The footer isn't a block: both renderers always append it, so CASL's sender identification
(name, postal address, contact) and the unsubscribe link can't be removed or forgotten.
All user text is HTML-escaped; the only markup honoured is **bold** in text blocks.
"""
import copy
import html
import re
from dataclasses import dataclass, field
from typing import Iterable, Literal, Mapping, get_args
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from ._text import is_valid_link, slugify
from .products import ProductCard, find_products
from .settings import UNSUBSCRIBE_TOKEN, SenderSettings, load_sender

BlockKind = Literal["heading", "text", "button", "products", "image", "divider", "spacer", "offer"]
BLOCK_KINDS: tuple[str, ...] = get_args(BlockKind)

INK, INK_2, MUTED = "#07111f", "#3a4658", "#5f6b7c"
BLUE, PAGE, RULE, ALERT = "#2f43f5", "#f5f7fb", "#e6e9f0", "#b42318"
FONT = "Inter,ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif"
WIDTH, GUTTER = 600, 32
CONTENT = WIDTH - 2 * GUTTER          # 536px between the side gutters
CARD_GAP = 16

TAGGED_HOSTS = {"opentin.ca", "www.opentin.ca"}
PREVIEW_UNSUBSCRIBE = "#unsubscribe-preview"
ADDRESS_MARKER = "[postal address needed before sending]"

_BOLD = re.compile(r"\*\*(.+?)\*\*", re.S)
_PARAGRAPH_BREAK = re.compile(r"\n\s*\n")


@dataclass
class Block:
    kind: BlockKind
    data: dict   # heading {"text"}; text {"text"}; button {"label","url"}; products {"ids","columns"};
    #              image {"url","alt"}; divider {}; spacer {"height"}; offer {"code","headline","detail"}


@dataclass
class EmailDraft:
    id: str
    name: str
    subject: str = ""
    preheader: str = ""
    blocks: list[Block] = field(default_factory=list)
    campaign_slug: str = ""     # for UTM tags; empty -> slugify(name)


# ---- links ---------------------------------------------------------------------

def resolve_slug(draft: EmailDraft) -> str:
    """The utm_campaign value: the draft's campaign slug, else its name, else its id."""
    return slugify(draft.campaign_slug) or slugify(draft.name) or slugify(draft.id) or "email"


def tag_url(url: str, campaign_slug: str) -> str:
    """Add utm_source/medium/campaign to an opentin.ca link. Other domains come back unchanged.

    Existing parameters are kept exactly as written, and a utm_ parameter that's already there
    is never added again or overwritten, so tagging twice gives the same URL.
    """
    try:
        parts = urlsplit(url.strip())
    except (ValueError, AttributeError):
        return url
    if parts.scheme.lower() not in ("http", "https") or (parts.hostname or "") not in TAGGED_HOSTS:
        return url
    present = {k.lower() for k, _ in parse_qsl(parts.query, keep_blank_values=True)}
    wanted = [("utm_source", "resend"), ("utm_medium", "email"),
              ("utm_campaign", slugify(campaign_slug) or "email")]
    missing = [(k, v) for k, v in wanted if k not in present]
    if not missing:
        return url
    query = parts.query + ("&" if parts.query else "") + urlencode(missing)
    return urlunsplit(parts._replace(path=parts.path or "/", query=query))


# ---- rendering context ----------------------------------------------------------

@dataclass
class _Ctx:
    sender: SenderSettings
    slug: str
    products: dict[str, ProductCard]
    preview: bool
    headings: int = 0


def _product_index(draft: EmailDraft, products) -> dict[str, ProductCard]:
    if products is None:
        ids = [i for b in draft.blocks if b.kind == "products" for i in (b.data.get("ids") or [])]
        products = find_products(ids) if ids else []
    if isinstance(products, Mapping):
        products = products.values()
    return {p.id: p for p in products}


def _context(draft, sender, products, preview) -> _Ctx:
    return _Ctx(sender=sender or load_sender(), slug=resolve_slug(draft),
                products=_product_index(draft, products), preview=preview)


def _link(url: str, ctx: _Ctx) -> str:
    """A tagged, attribute-safe href; anything that isn't a real web or mailto link becomes "#"."""
    url = (url or "").strip()
    return html.escape(tag_url(url, ctx.slug) if is_valid_link(url) else "#", quote=True)


def _text_link(url: str, ctx: _Ctx) -> str:
    url = (url or "").strip()
    return tag_url(url, ctx.slug) if is_valid_link(url) else ""


def _clamp(value, low: int, high: int, default: int) -> int:
    try:
        return max(low, min(high, int(value)))
    except (TypeError, ValueError):
        return default


def _str(data: dict, key: str) -> str:
    value = data.get(key)
    return "" if value is None else str(value).strip()


def _ids(block: Block) -> list[str]:
    return [str(i).strip() for i in (block.data.get("ids") or []) if str(i).strip()]


def _paragraphs(text: str) -> list[str]:
    text = text.replace("\r\n", "\n").strip()
    return [p.strip() for p in _PARAGRAPH_BREAK.split(text) if p.strip()] if text else []


# ---- HTML ----------------------------------------------------------------------

def _inline(text: str) -> str:
    """Escaped text with **bold** as <strong> and single line breaks as <br>."""
    out = _BOLD.sub(rf'<strong style="font-weight:700;color:{INK};">\1</strong>', html.escape(text))
    return out.replace("\n", "<br>")


def _row(inner: str, padding: str = f"0 {GUTTER}px 16px") -> str:
    return f'<tr><td style="padding:{padding};">{inner}</td></tr>\n'


def _preview_note(text: str, ctx: _Ctx) -> str:
    if not ctx.preview:
        return ""
    return _row(f'<p style="margin:0;font-family:{FONT};font-size:13px;line-height:18px;color:{ALERT};'
                f'font-weight:700;">{html.escape(text)}</p>')


def _heading_html(b: Block, ctx: _Ctx) -> str:
    text = _str(b.data, "text")
    if not text:
        return ""
    ctx.headings += 1
    tag, size, height = ("h1", 26, 32) if ctx.headings == 1 else ("h2", 20, 26)
    return _row(f'<{tag} style="margin:0;font-family:{FONT};font-size:{size}px;line-height:{height}px;'
                f'font-weight:700;color:{INK};">{html.escape(text)}</{tag}>', f"8px {GUTTER}px 12px")


def _text_html(b: Block, ctx: _Ctx) -> str:
    paragraphs = _paragraphs(_str(b.data, "text"))
    if not paragraphs:
        return ""
    style = f"font-family:{FONT};font-size:16px;line-height:24px;color:{INK_2};"
    body = "".join(f'<p style="margin:0 0 {0 if i == len(paragraphs) - 1 else 14}px;{style}">{_inline(p)}</p>'
                   for i, p in enumerate(paragraphs))
    return _row(body)


def _button_html(b: Block, ctx: _Ctx) -> str:
    label = html.escape(_str(b.data, "label") or "Open")
    return _row(
        '<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0;">'
        f'<tr><td align="center" bgcolor="{BLUE}" style="border-radius:6px;background-color:{BLUE};'
        'mso-padding-alt:14px 28px;">'
        f'<a href="{_link(_str(b.data, "url"), ctx)}" target="_blank" rel="noopener" style="display:inline-block;'
        f'padding:14px 28px;font-family:{FONT};font-size:16px;line-height:20px;font-weight:600;color:#ffffff;'
        f'text-decoration:none;border-radius:6px;mso-padding-alt:0;">{label}</a>'
        '</td></tr></table>', f"8px {GUTTER}px 24px")


def _card_html(p: ProductCard, width: int, ctx: _Ctx) -> str:
    href = _link(p.url, ctx)
    name = html.escape(p.name)
    image = ""
    if p.image_url and is_valid_link(p.image_url):
        image = (f'<tr><td style="padding:12px 12px 0;"><a href="{href}" target="_blank" rel="noopener">'
                 f'<img src="{html.escape(p.image_url, quote=True)}" alt="{html.escape(p.name, quote=True)}" '
                 f'width="{width - 26}" style="display:block;width:100%;max-width:{width - 26}px;height:auto;'
                 f'border:0;outline:none;border-radius:6px;"></a></td></tr>')
    meta = " &middot; ".join(html.escape(x) for x in (p.brand, p.strength) if x)
    price = (f'<div style="padding-top:6px;font-size:15px;line-height:20px;font-weight:600;color:{INK};">'
             f'{html.escape(p.price)}</div>') if p.price else ""
    return (
        f'<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" '
        f'style="border:1px solid {RULE};border-radius:8px;">{image}'
        f'<tr><td style="padding:12px;font-family:{FONT};">'
        f'<a href="{href}" target="_blank" rel="noopener" style="font-size:15px;line-height:20px;font-weight:700;'
        f'color:{INK};text-decoration:none;">{name}</a>'
        + (f'<div style="padding-top:4px;font-size:13px;line-height:18px;color:{MUTED};">{meta}</div>' if meta else "")
        + price +
        f'<div style="padding-top:10px;"><a href="{href}" target="_blank" rel="noopener" '
        f'style="font-size:14px;line-height:20px;font-weight:600;color:{BLUE};text-decoration:underline;">View</a></div>'
        '</td></tr></table>')


def _products_html(b: Block, ctx: _Ctx) -> str:
    ids = _ids(b)
    cards = [ctx.products[i] for i in ids if i in ctx.products]
    missing = [i for i in ids if i not in ctx.products]
    note = _preview_note(f"[product {', '.join(missing)} not found among published products]", ctx) if missing else ""
    if not cards:
        return note
    columns = _clamp(b.data.get("columns", 2), 1, 3, 2)
    width = (CONTENT - (columns - 1) * CARD_GAP) // columns   # pixel size for Outlook's fixed 600px layout
    share = 100 // columns                                     # cells stay fluid so phones don't overflow
    rows = []
    for start in range(0, len(cards), columns):
        cells = []
        for col in range(columns):
            card = cards[start + col] if start + col < len(cards) else None
            pad = f"padding:0 {0 if col == columns - 1 else CARD_GAP}px 16px 0;"
            cells.append(f'<td width="{share}%" valign="top" style="width:{share}%;{pad}">'
                         f'{_card_html(card, width, ctx) if card else "&nbsp;"}</td>')
        rows.append("<tr>" + "".join(cells) + "</tr>")
    table = ('<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">'
             + "".join(rows) + "</table>")
    return _row(table, f"0 {GUTTER}px 8px") + note


def _image_html(b: Block, ctx: _Ctx) -> str:
    url = _str(b.data, "url")
    if not (is_valid_link(url) and not url.lower().startswith("mailto:")):
        return _preview_note("[image block has no valid image URL]", ctx)
    return _row(f'<img src="{html.escape(url, quote=True)}" alt="{html.escape(_str(b.data, "alt"), quote=True)}" '
                f'width="{CONTENT}" style="display:block;width:100%;max-width:{CONTENT}px;height:auto;border:0;'
                f'outline:none;border-radius:8px;">')


def _divider_html(b: Block, ctx: _Ctx) -> str:
    return _row('<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>'
                f'<td style="border-top:1px solid {RULE};font-size:1px;line-height:1px;">&nbsp;</td></tr></table>',
                f"8px {GUTTER}px 24px")


def _spacer_html(b: Block, ctx: _Ctx) -> str:
    h = _clamp(b.data.get("height", 24), 0, 120, 24)
    return f'<tr><td height="{h}" style="height:{h}px;font-size:1px;line-height:{h}px;">&nbsp;</td></tr>\n'


def _offer_html(b: Block, ctx: _Ctx) -> str:
    headline, code, detail = (_str(b.data, k) for k in ("headline", "code", "detail"))
    if not (headline or code or detail):
        return ""
    parts = []
    if headline:
        parts.append(f'<div style="font-size:18px;line-height:24px;font-weight:700;color:{INK};">'
                     f'{html.escape(headline)}</div>')
    if code:
        parts.append(f'<div style="padding-top:10px;font-size:30px;line-height:36px;font-weight:800;'
                     f'letter-spacing:3px;color:{BLUE};">{html.escape(code)}</div>')
    if detail:
        parts.append(f'<div style="padding-top:10px;font-size:14px;line-height:20px;color:{INK_2};">'
                     f'{html.escape(detail)}</div>')
    return _row('<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" '
                f'style="border:2px solid {BLUE};border-radius:8px;background-color:{PAGE};">'
                f'<tr><td align="center" style="padding:20px 16px;font-family:{FONT};">{"".join(parts)}</td></tr>'
                '</table>', f"8px {GUTTER}px 24px")


_HTML_BLOCKS = {
    "heading": _heading_html, "text": _text_html, "button": _button_html, "products": _products_html,
    "image": _image_html, "divider": _divider_html, "spacer": _spacer_html, "offer": _offer_html,
}


def _address_html(s: SenderSettings, preview: bool) -> str:
    address = s.mailing_address.replace("\r\n", "\n").replace("\n", ", ").strip(", ")
    line = " &middot; ".join(html.escape(x) for x in (s.legal_name, address or s.city_line) if x)
    if not address and preview:
        line += f' <span style="color:{ALERT};font-weight:700;">{html.escape(ADDRESS_MARKER)}</span>'
    return line


def _footer_html(ctx: _Ctx) -> str:
    s = ctx.sender
    unsubscribe = PREVIEW_UNSUBSCRIBE if ctx.preview else UNSUBSCRIBE_TOKEN
    link = f"color:{INK_2};text-decoration:underline;"
    reply = html.escape(s.reply_to)
    return (
        f'<tr><td style="padding:24px {GUTTER}px 8px;font-family:{FONT};font-size:12px;line-height:18px;'
        f'color:{MUTED};">'
        f'<p style="margin:0 0 10px;">{_address_html(s, ctx.preview)}</p>'
        f'<p style="margin:0 0 10px;">Questions? Reply to this email or write to '
        f'<a href="mailto:{html.escape(s.reply_to, quote=True)}" style="{link}">{reply}</a>.</p>'
        f'<p style="margin:0;"><a href="{html.escape(unsubscribe, quote=True)}" style="{link}">Unsubscribe</a> '
        f'from {html.escape(s.from_name or "OpenTin")} emails at any time.</p>'
        '</td></tr>\n')


def _preheader_html(preheader: str) -> str:
    if not preheader.strip():
        return ""
    filler = "&#847;&zwnj;&nbsp;" * 60   # keeps body text out of the inbox preview line
    return (f'<span style="display:none !important;visibility:hidden;mso-hide:all;font-size:1px;line-height:1px;'
            f'color:{PAGE};max-height:0;max-width:0;opacity:0;overflow:hidden;">'
            f'{html.escape(preheader.strip())}{filler}</span>\n')


def render_html(draft: EmailDraft, *, sender: SenderSettings | None = None,
                products: Iterable[ProductCard] | Mapping[str, ProductCard] | None = None,
                preview: bool = False) -> str:
    """The full email document. preview=True is for the dashboard only: the unsubscribe token is
    swapped for a dead anchor and missing pieces (postal address, unknown products) are marked."""
    ctx = _context(draft, sender, products, preview)
    body = "".join(_HTML_BLOCKS[b.kind](b, ctx) for b in draft.blocks if b.kind in _HTML_BLOCKS)
    site = _link(ctx.sender.site_url, ctx)
    return f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="X-UA-Compatible" content="IE=edge">
<meta name="x-apple-disable-message-reformatting">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>{html.escape(draft.subject.strip())}</title>
</head>
<body style="margin:0;padding:0;width:100%;background-color:{PAGE};-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%;">
{_preheader_html(draft.preheader)}<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:{PAGE};">
<tr><td align="center" style="padding:24px 12px;">
<!--[if mso]><table role="presentation" width="{WIDTH}" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:{WIDTH}px;">
<tr><td style="background-color:#ffffff;border-radius:10px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
<tr><td style="padding:28px {GUTTER}px 0;"><a href="{site}" target="_blank" rel="noopener" style="font-family:{FONT};font-size:24px;line-height:28px;font-weight:800;letter-spacing:-0.5px;color:{INK};text-decoration:none;">OpenTin</a></td></tr>
<tr><td style="padding:14px {GUTTER}px 24px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td height="2" style="height:2px;background-color:{BLUE};font-size:1px;line-height:2px;">&nbsp;</td></tr></table></td></tr>
{body}<tr><td height="16" style="height:16px;font-size:1px;line-height:16px;">&nbsp;</td></tr>
</table>
</td></tr>
{_footer_html(ctx)}</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr>
</table>
</body>
</html>
"""


# ---- plain text ----------------------------------------------------------------

def _plain(text: str) -> str:
    return _BOLD.sub(r"\1", text)


def _block_text(b: Block, ctx: _Ctx) -> str:
    d = b.data
    if b.kind == "heading":
        text = _str(d, "text")
        return f"{text}\n{'-' * min(len(text), 60)}" if text else ""
    if b.kind == "text":
        return "\n\n".join(_plain(p) for p in _paragraphs(_str(d, "text")))
    if b.kind == "button":
        url = _text_link(_str(d, "url"), ctx)
        return f"{_str(d, 'label') or 'Open'}: {url}" if url else ""
    if b.kind == "products":
        lines = []
        for p in (ctx.products[i] for i in _ids(b) if i in ctx.products):
            details = ", ".join(x for x in (p.brand, p.strength, p.price) if x)
            link = _text_link(p.url, ctx)
            lines.append(f"- {p.name}" + (f" ({details})" if details else "") + (f"\n  View: {link}" if link else ""))
        return "\n".join(lines)
    if b.kind == "divider":
        return "-" * 40
    if b.kind == "offer":
        headline, code, detail = (_str(d, k) for k in ("headline", "code", "detail"))
        return "\n".join(x for x in (headline, f"Code: {code}" if code else "", detail) if x)
    return ""   # images and spacers have no text form


def render_text(draft: EmailDraft, *, sender: SenderSettings | None = None,
                products: Iterable[ProductCard] | Mapping[str, ProductCard] | None = None) -> str:
    """The plain-text alternative, with the same fixed footer."""
    ctx = _context(draft, sender, products, preview=False)
    s = ctx.sender
    parts = ["OpenTin"] + [t for b in draft.blocks if (t := _block_text(b, ctx).strip())]
    address = s.mailing_address.replace("\r\n", "\n").replace("\n", ", ").strip(", ") or s.city_line
    footer = "\n".join(x for x in (
        ", ".join(x for x in (s.legal_name, address) if x),
        f"Questions? Reply to this email or write to {s.reply_to}.", f"Unsubscribe: {UNSUBSCRIBE_TOKEN}") if x)
    return "\n\n".join(parts) + "\n\n--\n" + footer + "\n"


# ---- JSON ----------------------------------------------------------------------

def draft_to_dict(draft: EmailDraft) -> dict:
    return {"id": draft.id, "name": draft.name, "subject": draft.subject, "preheader": draft.preheader,
            "campaign_slug": draft.campaign_slug,
            "blocks": [{"kind": b.kind, "data": copy.deepcopy(b.data)} for b in draft.blocks]}


def draft_from_dict(d: dict) -> EmailDraft:
    """The inverse of draft_to_dict. Raises ValueError on a missing id or an unknown block kind."""
    if not isinstance(d, dict) or not str(d.get("id") or "").strip():
        raise ValueError("a draft needs an id")
    blocks = []
    for n, b in enumerate(d.get("blocks") or [], 1):
        kind, data = (b or {}).get("kind"), (b or {}).get("data") or {}
        if kind not in BLOCK_KINDS:
            raise ValueError(f"block {n} has an unknown kind: {kind!r}")
        if not isinstance(data, dict):
            raise ValueError(f"block {n} data must be an object")
        blocks.append(Block(kind=kind, data=copy.deepcopy(data)))
    return EmailDraft(id=str(d["id"]), name=str(d.get("name") or ""), subject=str(d.get("subject") or ""),
                      preheader=str(d.get("preheader") or ""), blocks=blocks,
                      campaign_slug=str(d.get("campaign_slug") or ""))
