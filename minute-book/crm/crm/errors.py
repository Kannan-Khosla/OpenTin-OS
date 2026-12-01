"""Errors shared across the CRM package."""


class ConfigError(Exception):
    """The install is misconfigured (missing setting, unknown template, bad snapshot)."""


class SignatureError(Exception):
    """An inbound webhook or link failed its signature check."""


class ProviderError(Exception):
    """The email provider rejected or failed a request."""
