"""Number and date formatting shared by the pages and charts."""
from datetime import date


def fmt_value(value, unit: str) -> str:
    if unit == "ratio":
        return f"{value:.1%}"
    if unit == "cad":
        return f"${value:,.0f}" if value >= 1000 else f"${value:,.2f}"
    if unit == "position":
        return f"{value:.1f}"
    if isinstance(value, float) and not value.is_integer():
        return f"{value:,.1f}"
    return f"{value:,.0f}"


def fmt_day(d: date | None) -> str:
    return f"{d.strftime('%b')} {d.day}, {d.year}" if d else "never"
