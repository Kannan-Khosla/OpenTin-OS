"""Signature checks for inbound webhooks, and signed unsubscribe links.

- WooCommerce: X-WC-Webhook-Signature = base64(HMAC-SHA256(raw body, webhook secret)).
- Resend: webhooks are signed with Svix (svix-id, svix-timestamp, svix-signature headers).
- Our own forms/booking plugins: X-CRM-Signature = "sha256=" + hex HMAC-SHA256(raw body).
- Twilio (inbound SMS): X-Twilio-Signature = base64(HMAC-SHA1(full URL + each POST param name+value,
  params sorted by name), auth token).
"""
import base64
import binascii
import hashlib
import hmac

from .errors import SignatureError

SVIX_TOLERANCE_SECONDS = 300


def _need(secret, name):
    if not secret:
        raise SignatureError(f"{name} secret is not configured, so the request can't be verified")


def woo_signature(secret, body):
    return base64.b64encode(hmac.new(secret.encode(), body, hashlib.sha256).digest()).decode()


def verify_woo(secret, body, header):
    _need(secret, "WooCommerce")
    if not header:
        raise SignatureError("missing X-WC-Webhook-Signature header")
    if not hmac.compare_digest(woo_signature(secret, body), header.strip()):
        raise SignatureError("WooCommerce signature does not match")


def inbound_signature(secret, body):
    return "sha256=" + hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()


def verify_inbound(secret, body, header):
    _need(secret, "Inbound")
    if not header:
        raise SignatureError("missing X-CRM-Signature header")
    if not hmac.compare_digest(inbound_signature(secret, body), header.strip()):
        raise SignatureError("X-CRM-Signature does not match")


def svix_signature(secret, msg_id, timestamp, body):
    """The "v1,<base64>" signature Svix would send for this message."""
    raw = secret[len("whsec_"):] if secret.startswith("whsec_") else secret
    try:
        key = base64.b64decode(raw, validate=True)
    except (binascii.Error, ValueError):
        raise SignatureError("webhook secret is not valid base64") from None
    signed = f"{msg_id}.{timestamp}.".encode() + body
    return "v1," + base64.b64encode(hmac.new(key, signed, hashlib.sha256).digest()).decode()


def verify_svix(secret, msg_id, timestamp, body, header, now, tolerance=SVIX_TOLERANCE_SECONDS):
    _need(secret, "Resend webhook")
    if not (msg_id and timestamp and header):
        raise SignatureError("missing svix-id / svix-timestamp / svix-signature headers")
    try:
        sent_at = int(timestamp)
    except ValueError:
        raise SignatureError("svix-timestamp is not a number") from None
    if abs(now - sent_at) > tolerance:
        raise SignatureError("svix-timestamp is too old or in the future (possible replay)")
    expected = svix_signature(secret, msg_id, timestamp, body).split(",", 1)[1]
    for part in header.split():  # several signatures can be sent during secret rotation
        version, _, signature = part.partition(",")
        if version == "v1" and hmac.compare_digest(signature, expected):
            return
    raise SignatureError("svix signature does not match")


def twilio_signature(auth_token, url, params):
    """The X-Twilio-Signature Twilio would send for a POST to `url` with form params `params`
    ({name: value} or {name: [values]}). The URL is the full one Twilio called, query string included."""
    signed = url
    for name in sorted(params or {}):
        values = params[name]
        for value in (sorted(set(values)) if isinstance(values, (list, tuple)) else [values]):
            signed += f"{name}{value}"
    return base64.b64encode(hmac.new(auth_token.encode(), signed.encode("utf-8"), hashlib.sha1).digest()).decode()


def verify_twilio(auth_token, url, params, signature):
    _need(auth_token, "Twilio")
    if not signature:
        raise SignatureError("missing X-Twilio-Signature header")
    expected = twilio_signature(auth_token, url, params)
    if not hmac.compare_digest(expected.encode(), signature.strip().encode("utf-8", errors="replace")):
        raise SignatureError("X-Twilio-Signature does not match")


def unsub_token(secret, contact_id):
    mac = hmac.new(secret.encode(), f"unsub:{contact_id}".encode(), hashlib.sha256).digest()[:16]
    return f"{contact_id}.{base64.urlsafe_b64encode(mac).decode().rstrip('=')}"


def read_unsub_token(secret, token):
    """Contact id from an unsubscribe token, or SignatureError if it was tampered with."""
    head, _, _ = (token or "").partition(".")
    if not head.isdigit():
        raise SignatureError("unsubscribe link is not valid")
    if not hmac.compare_digest(unsub_token(secret, int(head)), token):
        raise SignatureError("unsubscribe link is not valid")
    return int(head)
