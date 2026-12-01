"""Pre-send checks for OpenTin's marketing email: subject, links, products and the sender footer.

"block" issues stop a send; "warn" issues are advice the sender can accept. CASL (Canada's
anti-spam law) adds the sender checks: a postal address is required in every commercial email.
There is no wording or claims checker: Abdullah removed it on 2026-10-15.

Each issue says what was found, where (subject / preheader / block N), and how to fix it.
"""
from dataclasses import dataclass
from typing import Iterable, Literal, Mapping

from ._text import is_valid_link
from .builder import BLOCK_KINDS, EmailDraft, _ids, _product_index, _str
from .products import ProductCard
from .settings import SenderSettings, load_sender

SUBJECT_MAX, SUBJECT_WARN = 90, 60
TEXT_WARN = 1200
MAX_BUTTONS = 3


@dataclass(frozen=True)
class Issue:
    level: Literal["block", "warn"]
    code: str
    message: str   # one plain-English sentence that says where (subject / preheader / block N)
    fix: str


def _blocks(draft: EmailDraft, known: dict[str, ProductCard]) -> list[Issue]:
    issues, buttons = [], 0
    for n, b in enumerate(draft.blocks, 1):
        where = f"Block {n} ({b.kind})"
        if b.kind not in BLOCK_KINDS:
            issues.append(Issue("block", "unknown_block", f"Block {n} has an unknown kind ({b.kind!r}).",
                                "Delete the block and add it again from the block list."))
            continue
        if b.kind == "button":
            buttons += 1
            url = _str(b.data, "url")
            if not url:
                issues.append(Issue("block", "button_url_missing", f"{where} has no link.",
                                    "Add the full page address, starting with https://opentin.ca/."))
            elif not is_valid_link(url):
                issues.append(Issue("block", "button_url_invalid",
                                    f"{where} links to \"{url}\", which isn't a valid web address.",
                                    "Use a full address starting with https:// (or mailto: for an email link)."))
        elif b.kind == "products":
            ids = _ids(b)
            unknown = [i for i in ids if i not in known]
            if not ids:
                issues.append(Issue("warn", "products_empty", f"{where} has no products, so it shows nothing.",
                                    "Pick products for it or delete the block."))
            if unknown:
                issues.append(Issue("block", "products_unknown",
                                    f"{where} lists product id(s) {', '.join(unknown)} that aren't published "
                                    "products in the latest catalogue export.",
                                    "Remove those products and pick them again from the product list."))
            for p in (known[i] for i in ids if i in known and not known[i].in_stock):
                issues.append(Issue("warn", "product_out_of_stock", f"{where} shows {p.name}, which is out of stock.",
                                    "Swap it for an in-stock product unless the email is about restocking it."))
        elif b.kind == "image":
            url = _str(b.data, "url")
            if not is_valid_link(url) or url.lower().startswith("mailto:"):
                issues.append(Issue("warn", "image_url_invalid", f"{where} has no valid image address, "
                                    "so nothing will show.", "Add an image address starting with https://."))
            if not _str(b.data, "alt"):
                issues.append(Issue("warn", "image_alt_missing", f"{where} has no alt text, which readers see "
                                    "when images are blocked and screen readers read aloud.",
                                    "Add a short description of the image."))
        elif b.kind == "text" and len(_str(b.data, "text")) > TEXT_WARN:
            issues.append(Issue("warn", "text_too_long",
                                f"{where} is {len(_str(b.data, 'text')):,} characters; long blocks get skimmed "
                                "or clipped by Gmail.",
                                f"Cut it below {TEXT_WARN:,} characters or split it with a heading."))
    if buttons > MAX_BUTTONS:
        issues.append(Issue("warn", "too_many_buttons", f"The email has {buttons} buttons; more than "
                            f"{MAX_BUTTONS} competes for the reader's attention.", "Keep one main button and "
                            "turn the rest into product cards or drop them."))
    return issues


def _sender(sender: SenderSettings, for_real_send: bool) -> list[Issue]:
    issues = []
    if not sender.mailing_address.strip():
        issues.append(Issue("block" if for_real_send else "warn", "mailing_address_missing",
                            "The footer has no postal address, and CASL requires a postal address in every "
                            "commercial email.",
                            "Add OpenTin's full postal address under Email home, Sender and footer."))
    if for_real_send and not (sender.legal_name.strip() and sender.reply_to.strip()):
        issues.append(Issue("block", "sender_identity_missing",
                            "The footer is missing the sender's legal name or reply-to address, which CASL "
                            "requires to identify who sent the email.",
                            "Fill in the legal name and reply-to under Email home, Sender and footer."))
    return issues


def check(draft: EmailDraft, *, sender: SenderSettings | None = None,
          products: Iterable[ProductCard] | Mapping[str, ProductCard] | None = None,
          for_real_send: bool = False) -> list[Issue]:
    """Every problem found, "block" issues first. for_real_send=True adds the checks a live send needs."""
    issues: list[Issue] = []
    subject = draft.subject.strip()
    if not subject:
        issues.append(Issue("block", "subject_empty", "The subject is empty.", "Write a short, plain subject line."))
    elif len(subject) > SUBJECT_MAX:
        issues.append(Issue("block", "subject_too_long", f"The subject is {len(subject)} characters, over the "
                            f"{SUBJECT_MAX}-character limit.", f"Cut it to {SUBJECT_WARN} characters or fewer."))
    elif len(subject) > SUBJECT_WARN:
        issues.append(Issue("warn", "subject_long", f"The subject is {len(subject)} characters, so phones will "
                            "cut it off.", f"Aim for {SUBJECT_WARN} characters or fewer."))
    if not draft.preheader.strip():
        issues.append(Issue("warn", "preheader_missing", "The preheader is empty, so inboxes show the first "
                            "line of the email instead.", "Add one sentence that follows on from the subject."))
    if not draft.blocks:
        issues.append(Issue("block", "no_blocks", "The email has no content blocks.",
                            "Add at least a heading and some text."))
    issues += _blocks(draft, _product_index(draft, products))
    issues += _sender(sender or load_sender(), for_real_send)
    return sorted(issues, key=lambda i: i.level != "block")


def can_send(issues: Iterable[Issue]) -> bool:
    """True when nothing blocks the send (warnings are allowed)."""
    return not any(i.level == "block" for i in issues)
