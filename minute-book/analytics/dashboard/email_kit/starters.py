"""Four starter emails to copy and edit: welcome, abandoned cart, restock and win-back.

The copy is short, plain and written for adults. It states only what's known about OpenTin
(authentic European nicotine pouches, shipped across Canada) and makes no offers, prices,
delivery promises, or health, quitting or composition claims. Each one passes the compliance
guard as written; the footer (warning, age line, address, unsubscribe) is added by the builder.
"""
from typing import Callable

from .builder import Block, EmailDraft
from .products import load_products

SHOP = "https://opentin.ca/shop-2/"
CART = "https://opentin.ca/cart/"
RESTOCK_PICKS = 4


def welcome() -> EmailDraft:
    return EmailDraft(
        id="starter-welcome", name="Welcome", campaign_slug="welcome",
        subject="Welcome to OpenTin",
        preheader="Authentic European nicotine pouches, shipped across Canada.",
        blocks=[
            Block("heading", {"text": "Welcome to OpenTin"}),
            Block("text", {"text": "Thanks for signing up. OpenTin is an online shop for **authentic European "
                                   "nicotine pouches**, shipped across Canada.\n\n"
                                   "You can browse by brand, flavour and strength, and find what suits you."}),
            Block("button", {"label": "Browse the shop", "url": SHOP}),
            Block("text", {"text": "Questions about a product or an order? Reply to this email and we'll help."}),
        ])


def abandoned_cart() -> EmailDraft:
    return EmailDraft(
        id="starter-abandoned-cart", name="Abandoned cart", campaign_slug="abandoned-cart",
        subject="You left something in your cart",
        preheader="Pick up where you left off whenever you're ready.",
        blocks=[
            Block("heading", {"text": "Still deciding?"}),
            Block("text", {"text": "Looks like you didn't finish checking out. If you still want those pouches, "
                                   "your cart is one click away."}),
            Block("button", {"label": "Return to your cart", "url": CART}),
            Block("text", {"text": "If something went wrong at checkout, reply to this email and we'll sort it out."}),
        ])


def restock() -> EmailDraft:
    picks = [p.id for p in load_products() if p.in_stock][:RESTOCK_PICKS]
    return EmailDraft(
        id="starter-restock", name="Restock", campaign_slug="restock",
        subject="Back on the shelf at OpenTin",
        preheader="A few flavours worth a look.",
        blocks=[
            Block("heading", {"text": "Back on the shelf"}),
            Block("text", {"text": "Some favourites are back. Here are a few to look at."}),
            Block("products", {"ids": picks, "columns": 2}),
            Block("button", {"label": "Shop all pouches", "url": SHOP}),
        ])


def win_back() -> EmailDraft:
    return EmailDraft(
        id="starter-win-back", name="Win-back", campaign_slug="win-back",
        subject="It's been a while",
        preheader="A quick hello from OpenTin.",
        blocks=[
            Block("heading", {"text": "It's been a while"}),
            Block("text", {"text": "We haven't seen you in a bit, so here's a quick hello. OpenTin still carries "
                                   "authentic European nicotine pouches in a range of brands, flavours and "
                                   "strengths, shipped across Canada."}),
            Block("button", {"label": "Visit the shop", "url": SHOP}),
            Block("text", {"text": "Not interested anymore? You can unsubscribe with the link below. "
                                   "No hard feelings."}),
        ])


STARTERS: dict[str, Callable[[], EmailDraft]] = {
    "welcome": welcome, "abandoned_cart": abandoned_cart, "restock": restock, "win_back": win_back,
}
