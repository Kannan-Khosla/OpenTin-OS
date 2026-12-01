"""Data in: turn WooCommerce orders, form posts, booking events, cart events, inbound texts, Resend
delivery events and CSV imports into contacts + events. These are the "data automations": dedupe,
normalise, roll up order history, record attribution, and set consent from what actually happened."""
import json
import re
import urllib.parse

from .conditions import to_timestamp
from .core import normalize_phone

DAY = 86400
PAID_STATUSES = {"processing", "completed"}
UTM_KEYS = ("utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term")
EVENT_TYPE = re.compile(r"^[a-z][a-z_]*\.[a-z][a-z_]*$")
TRUTHY = {True, 1, "1", "yes", "on", "true"}
MAX_CART_ITEMS = 100
CART_SUMMARY_ITEMS = 5
SMS_STOP_WORDS = {"STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT"}
SMS_START_WORDS = {"START", "UNSTOP"}


def _money(value):
    try:
        return round(float(value), 2)
    except (TypeError, ValueError):
        return None


def _meta(order, key):
    for item in order.get("meta_data") or []:
        if item.get("key") == key:
            return item.get("value")
    return None


# ------------------------------------------------------------------ WooCommerce
def woo_order(crm, topic, order):
    """Handle an order.* webhook. Emits the raw event plus once-per-order milestone events
    (order.paid, order.completed, order.refunded) that automations can trigger on."""
    billing = order.get("billing") or {}
    if not billing.get("email"):
        return None
    cid = crm.upsert_contact(
        billing["email"], first_name=billing.get("first_name"), last_name=billing.get("last_name"),
        phone=billing.get("phone"),
        fields={"city": billing.get("city"), "region": billing.get("state"), "postcode": billing.get("postcode"),
                "country": billing.get("country"), "woo_customer_id": order.get("customer_id") or None})
    data = {
        "order_id": order.get("id"), "number": order.get("number") or order.get("id"),
        "status": order.get("status"), "total": _money(order.get("total")), "currency": order.get("currency"),
        "created_at": order.get("date_created_gmt"), "paid_at": order.get("date_paid_gmt"),
        "items": [{"name": li.get("name"), "sku": li.get("sku"), "product_id": li.get("product_id"),
                   "quantity": li.get("quantity"), "total": _money(li.get("total"))}
                  for li in order.get("line_items") or []],
        "coupons": [c.get("code") for c in order.get("coupon_lines") or []],
    }
    version = order.get("date_modified_gmt") or order.get("date_modified") or ""
    event_id = crm.record_event(cid, topic, data, source="woocommerce",
                                external_id=f"woo:{topic}:{data['order_id']}:{version}")
    if event_id is None:
        return None  # same delivery seen before
    refresh_order_rollups(crm, cid)

    status = data["status"]
    if status in PAID_STATUSES:
        rules = crm.settings.get("consent_rules") or {}
        start = to_timestamp(data["paid_at"] or data["created_at"]) or crm.now()
        crm.grant_consent(cid, "implied", source=f"purchase #{data['number']}",
                          expires_at=start + rules.get("purchase_days", 730) * DAY)
        optin_key = rules.get("woo_optin_meta_key")
        if optin_key and _meta(order, optin_key) in TRUTHY:
            crm.grant_consent(cid, "express", source=f"checkout opt-in #{data['number']}")
        crm.add_tag(cid, "customer")
        crm.record_event(cid, "order.paid", data, source="woocommerce", external_id=f"woo:paid:{data['order_id']}")
    if status == "completed":
        crm.record_event(cid, "order.completed", data, source="woocommerce",
                         external_id=f"woo:completed:{data['order_id']}")
    if status == "refunded":
        crm.record_event(cid, "order.refunded", data, source="woocommerce",
                         external_id=f"woo:refunded:{data['order_id']}")
    return event_id


def refresh_order_rollups(crm, cid):
    """Recompute order_count / total_spent / first+last order date from the latest status of each order.
    Recomputing (instead of adding) keeps it correct after refunds and repeated webhooks."""
    latest = {}
    for row in crm.db.execute("SELECT data FROM events WHERE contact_id = ? AND source = 'woocommerce' "
                              "AND type IN ('order.created', 'order.updated') ORDER BY id", (cid,)):
        order = json.loads(row["data"])
        latest[order.get("order_id")] = order
    paid = [o for o in latest.values() if o.get("status") in PAID_STATUSES]
    dates = sorted(o.get("paid_at") or o.get("created_at") for o in paid if o.get("paid_at") or o.get("created_at"))
    crm.set_fields(cid, {"order_count": len(paid),
                         "total_spent": round(sum(o.get("total") or 0 for o in paid), 2),
                         "first_order_at": dates[0] if dates else None,
                         "last_order_at": dates[-1] if dates else None})


def woo_customer(crm, topic, customer):
    email = customer.get("email") or (customer.get("billing") or {}).get("email")
    if not email:
        return None
    billing = customer.get("billing") or {}
    cid = crm.upsert_contact(email, first_name=customer.get("first_name"), last_name=customer.get("last_name"),
                             phone=billing.get("phone"), fields={"woo_customer_id": customer.get("id")})
    return crm.record_event(cid, topic, {"customer_id": customer.get("id")}, source="woocommerce",
                            external_id=f"woo:{topic}:{customer.get('id')}:{customer.get('date_modified_gmt') or ''}")


# ------------------------------------------------------------------ forms and other sources
def form_submission(crm, payload):
    """A website form (newsletter, contact, inquiry wizard). Consent only from an explicit true."""
    form = str(payload.get("form") or "form")
    utm = {k: payload[k] for k in UTM_KEYS if payload.get(k)}
    cid = crm.upsert_contact(
        payload.get("email"), first_name=payload.get("first_name"), last_name=payload.get("last_name"),
        phone=payload.get("phone"),
        fields={f"last_{k}": v for k, v in utm.items()},
        fields_if_missing={**{f"first_{k}": v for k, v in utm.items()},
                           "first_landing_path": payload.get("landing_path"), "lead_source": form})
    external = f"form:{form}:{payload['submission_id']}" if payload.get("submission_id") else None
    event_id = crm.record_event(cid, "form.submitted",
                                {"form": form, "utm": utm, "landing_path": payload.get("landing_path"),
                                 "answers": payload.get("answers") or {}},
                                source="form", external_id=external)
    if event_id is None:
        return None
    rules = crm.settings.get("consent_rules") or {}
    if payload.get("marketing_consent") is True:
        crm.grant_consent(cid, "express", source=f"form:{form} checkbox")
    elif form in (rules.get("inquiry_forms") or []):
        crm.grant_consent(cid, "implied", source=f"inquiry:{form}",
                          expires_at=crm.now() + rules.get("inquiry_days", 183) * DAY)
    return event_id


def generic_event(crm, payload):
    """Any other source (booking plugin, payment tool, cart plugin):
    {"type": "booking.created", "email": ..., "data": {...}}. cart.updated data is checked and normalised
    (see normalize_cart). A cart never grants consent: it's an event, not an opt-in."""
    etype = str(payload.get("type") or "")
    if not EVENT_TYPE.match(etype):
        raise ValueError("type must look like 'booking.created'")
    data = payload.get("data") or {}
    if etype == "cart.updated":
        data = normalize_cart(data)  # before the contact is created: a bad cart stores nothing
    cid = crm.upsert_contact(payload.get("email"), first_name=payload.get("first_name"),
                             last_name=payload.get("last_name"), phone=payload.get("phone"))
    source = re.sub(r"[^a-z0-9_-]", "", str(payload.get("source") or "api").lower()) or "api"
    external = f"{source}:{payload['external_id']}" if payload.get("external_id") else None
    return crm.record_event(cid, etype, data, source=source, external_id=external)


def normalize_cart(data):
    """Check a cart.updated payload and add what templates need:
    in:  {"cart_id", "items": [{"name", "qty", "price"}], "total", "currency", "checkout_url"}
    adds items_summary ("2 x Mint Pouches, 1 x Cola Pouches") and item_count (total quantity).
    Raises ValueError (HTTP 400) for anything unusable, including a checkout_url that isn't http(s)."""
    if not isinstance(data, dict):
        raise ValueError("cart.updated data must be an object")
    url = str(data.get("checkout_url") or "").strip()
    parts = urllib.parse.urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.netloc:
        raise ValueError("cart.updated needs data.checkout_url starting with http:// or https://")
    items = data.get("items")
    if not isinstance(items, list):
        raise ValueError("cart.updated needs data.items (a list, empty if the cart is empty)")
    if len(items) > MAX_CART_ITEMS:
        raise ValueError(f"cart.updated has more than {MAX_CART_ITEMS} items")
    clean = []
    for i, item in enumerate(items):
        name = str(item.get("name") or "").strip() if isinstance(item, dict) else ""
        if not name:
            raise ValueError(f"data.items[{i}] needs a name")
        qty = item.get("qty", 1)
        if isinstance(qty, str) and qty.strip().isdigit():
            qty = int(qty)
        if isinstance(qty, bool) or not isinstance(qty, int) or qty < 1:
            raise ValueError(f"data.items[{i}].qty must be a whole number of 1 or more")
        clean.append({"name": name[:200], "qty": qty, "price": _money(item.get("price"))})
    summary = ", ".join(f"{it['qty']} x {it['name']}" for it in clean[:CART_SUMMARY_ITEMS])
    if len(clean) > CART_SUMMARY_ITEMS:
        summary += f" and {len(clean) - CART_SUMMARY_ITEMS} more"
    return {**data, "cart_id": str(data["cart_id"]) if data.get("cart_id") is not None else None,
            "items": clean, "item_count": sum(it["qty"] for it in clean), "items_summary": summary,
            "total": _money(data.get("total")), "currency": str(data.get("currency") or "").upper() or None,
            "checkout_url": url}


# ------------------------------------------------------------------ inbound SMS (Twilio)
def sms_inbound(crm, from_phone, body):
    """A text someone sent to the business number. STOP-type keywords stop texts to that number,
    START/UNSTOP undoes that (it never grants marketing consent), anything else becomes an
    "sms.received" event. Every contact with that number is updated (contacts are deduped by email,
    so two people can share a phone)."""
    phone = normalize_phone(from_phone)
    ids = [r["id"] for r in crm.db.execute("SELECT id FROM contacts WHERE phone = ? ORDER BY id", (phone,))] \
        if phone else []
    if not ids:
        return {"matched": False}
    word = str(body or "").strip().upper()
    for cid in ids:
        if word in SMS_STOP_WORDS:
            crm.sms_unsubscribe(cid, source=f"replied {word}")
        elif word in SMS_START_WORDS:
            crm.sms_resubscribe(cid, source=f"replied {word}")
        else:
            crm.record_event(cid, "sms.received", {"from": phone, "body": str(body or "")[:1600]}, source="sms")
    action = "unsubscribed" if word in SMS_STOP_WORDS else "resubscribed" if word in SMS_START_WORDS else "received"
    return {"matched": True, "action": action, "contact_ids": ids}


# ------------------------------------------------------------------ Resend delivery events
STATUS_RANK = {"queued": 0, "sent": 1, "delivery_delayed": 2, "delivered": 3, "opened": 4,
               "clicked": 5, "failed": 6, "suppressed": 6, "bounced": 6, "complained": 7}


def resend_event(crm, payload, delivery_id):
    """email.delivered / opened / clicked / bounced / complained -> email status + contact timeline.
    Hard bounces and complaints suppress the address; a complaint also unsubscribes."""
    etype = str(payload.get("type") or "")
    data = payload.get("data") or {}
    row = crm.db.execute("SELECT * FROM emails WHERE provider_id = ?", (data.get("email_id"),)).fetchone()
    if row is None or row["contact_id"] is None:
        return None
    status = etype.removeprefix("email.")
    if STATUS_RANK.get(status, -1) > STATUS_RANK.get(row["status"], -1):
        crm.db.execute("UPDATE emails SET status = ?, updated_at = ? WHERE id = ?", (status, crm.now(), row["id"]))
    cid = row["contact_id"]
    event_id = crm.record_event(cid, etype, {"email_id": data.get("email_id"), "template": row["template_key"],
                                             "link": (data.get("click") or {}).get("link")},
                                source="resend", external_id=f"resend:{delivery_id}")
    if event_id is None:
        return None
    if row["to_email"] != crm.get_contact(cid)["email"]:
        return event_id  # a staff alert bounced: never punish the contact for it
    # Resend's docs don't spell out the bounce sub-fields (unverified), so anything not marked
    # "transient" is treated as a hard bounce: the safe side is to stop emailing.
    if etype == "email.bounced" and str((data.get("bounce") or {}).get("type", "")).lower() != "transient":
        crm.suppress(cid, "hard bounce")
    elif etype == "email.suppressed":
        crm.suppress(cid, "on Resend's suppression list")
    elif etype == "email.complained":
        crm.suppress(cid, "spam complaint")
        crm.unsubscribe(cid, source="spam complaint")
    return event_id


# ------------------------------------------------------------------ CSV import (moving off another tool)
def import_rows(crm, rows, list_name):
    """Import contacts from dict rows (csv.DictReader). Express consent is kept ONLY when the row says
    consent=express AND gives consent_date and consent_source; everyone else comes in with no consent."""
    counts = {"created": 0, "updated": 0, "invalid": 0, "with_consent": 0}
    for row in rows:
        try:
            existed = crm.find_contact(row.get("email"))
            cid = crm.upsert_contact(row.get("email"), first_name=row.get("first_name"),
                                     last_name=row.get("last_name"), phone=row.get("phone"))
        except ValueError:
            counts["invalid"] += 1
            continue
        counts["updated" if existed else "created"] += 1
        for tag in filter(None, (t.strip() for t in (row.get("tags") or "").split(";"))):
            crm.add_tag(cid, tag)
        if (row.get("consent") or "").strip().lower() == "express" and row.get("consent_date") and row.get("consent_source"):
            crm.grant_consent(cid, "express",
                              source=f"import:{list_name}: {row['consent_source']} ({row['consent_date']})")
            counts["with_consent"] += 1
    return counts
