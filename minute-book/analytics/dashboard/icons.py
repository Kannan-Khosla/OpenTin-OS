"""One icon set for the whole app: 24-unit line icons, 1.75 stroke, round caps. Inline SVG, no font, no network."""
from markupsafe import Markup, escape

_P = {  # name -> SVG inner markup (stroke inherits currentColor)
    "home": '<path d="M3.5 10.2 12 3.5l8.5 6.7V19a1.5 1.5 0 0 1-1.5 1.5h-4.5v-6h-5v6H5A1.5 1.5 0 0 1 3.5 19z"/>',
    "trend": '<path d="m3.5 16.5 5.5-5.5 4 4 7.5-7.5"/><path d="M15 7.5h5.5V13"/>',
    "users": '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20v-1a4.5 4.5 0 0 1 4.5-4.5h4A4.5 4.5 0 0 1 15.5 19v1"/><path d="M16 4.6a3.5 3.5 0 0 1 0 6.8M18.5 14.6a4.5 4.5 0 0 1 3 4.4v1"/>',
    "search": '<circle cx="11" cy="11" r="6.5"/><path d="m20.5 20.5-4.8-4.8"/>',
    "funnel": '<path d="M3.5 4.5h17l-6.5 8v6l-4 2v-8z"/>',
    "map": '<path d="M9 4.5 3.5 6.5v13l5.5-2 6 2 5.5-2v-13l-5.5 2z"/><path d="M9 4.5v13M15 6.5v13"/>',
    "dollar": '<path d="M12 2.5v19"/><path d="M16.5 6H10a3 3 0 0 0 0 6h4a3 3 0 0 1 0 6H6.5"/>',
    "bag": '<path d="M6 7.5h12l1 13H5z"/><path d="M9 10V7a3 3 0 0 1 6 0v3"/>',
    "user": '<circle cx="12" cy="8" r="4"/><path d="M4.5 20.5v-1A5 5 0 0 1 9.5 14.5h5a5 5 0 0 1 5 5v1"/>',
    "box": '<path d="m3.5 7.5 8.5-4 8.5 4v9l-8.5 4-8.5-4z"/><path d="m3.5 7.5 8.5 4 8.5-4M12 11.5v9"/>',
    "mail": '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3.5 7 8.5 6 8.5-6"/>',
    "send": '<path d="M21 3 10.5 13.5"/><path d="m21 3-6.5 18-4-7.5-7.5-4z"/>',
    "flow": '<rect x="3" y="3" width="7" height="6" rx="1.5"/><rect x="14" y="15" width="7" height="6" rx="1.5"/><path d="M10 6h3a4.5 4.5 0 0 1 4.5 4.5V15"/>',
    "template": '<rect x="3.5" y="3.5" width="17" height="17" rx="2"/><path d="M3.5 9h17M9.5 9v11.5"/>',
    "contacts": '<rect x="4" y="3" width="16" height="18" rx="2"/><circle cx="12" cy="10" r="3"/><path d="M7.5 17.5a4.5 4.5 0 0 1 9 0"/>',
    "results": '<path d="M3.5 20.5h17"/><path d="M7 16.5v-5M12 16.5v-10M17 16.5V9"/>',
    "plug": '<path d="M9 2.5v5M15 2.5v5"/><path d="M6.5 7.5h11V11a5.5 5.5 0 0 1-11 0z"/><path d="M12 16.5v5"/>',
    "book": '<path d="M5 4.5A1.5 1.5 0 0 1 6.5 3H19v15H6.5A1.5 1.5 0 0 0 5 19.5z"/><path d="M5 19.5A1.5 1.5 0 0 0 6.5 21H19"/>',
    "activity": '<path d="M21 12h-4l-3 8-4-16-3 8H3"/>',
    "plus": '<path d="M12 5v14M5 12h14"/>',
    "chevron-down": '<path d="m6 9 6 6 6-6"/>',
    "chevron-right": '<path d="m9 6 6 6-6 6"/>',
    "check": '<path d="M5 12.5 10 17.5 19.5 7"/>',
    "check-circle": '<circle cx="12" cy="12" r="9"/><path d="m8 12.3 2.8 2.8 5.2-5.6"/>',
    "x": '<path d="M6 6l12 12M18 6 6 18"/>',
    "alert": '<path d="M12 9v4.5M12 17.2v.1"/><path d="M10.3 4.2 2.6 17.8A2 2 0 0 0 4.3 20.8h15.4a2 2 0 0 0 1.7-3L13.7 4.2a2 2 0 0 0-3.4 0z"/>',
    "info": '<circle cx="12" cy="12" r="9"/><path d="M12 16.5v-5M12 7.8v.1"/>',
    "na": '<circle cx="12" cy="12" r="8.5"/><path d="m6 18 12-12"/>',
    "up": '<path d="M12 19V5.5M6 11.5l6-6 6 6"/>',
    "down": '<path d="M12 5v13.5M6 12.5l6 6 6-6"/>',
    "flat": '<path d="M5 12h14"/>',
    "refresh": '<path d="M20 11.5A8 8 0 1 0 17.6 17"/><path d="M20.5 4.5v5h-5"/>',
    "sun": '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4"/>',
    "moon": '<path d="M20 14.5A8.5 8.5 0 1 1 9.5 4 6.5 6.5 0 0 0 20 14.5z"/>',
    "clock": '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
    "lock": '<rect x="5" y="10.5" width="14" height="10" rx="2"/><path d="M8.5 10.5V7a3.5 3.5 0 0 1 7 0v3.5"/>',
    "shield": '<path d="M12 21s7.5-3.5 7.5-9.5V5.5L12 3 4.5 5.5v6C4.5 17.5 12 21 12 21z"/><path d="m9 12 2.2 2.2L15.5 10"/>',
    "eye": '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.8"/>',
    "copy": '<rect x="8.5" y="8.5" width="12" height="12" rx="2"/><path d="M15.5 8.5V5a1.5 1.5 0 0 0-1.5-1.5H5A1.5 1.5 0 0 0 3.5 5v9A1.5 1.5 0 0 0 5 15.5h3.5"/>',
    "trash": '<path d="M4 7h16M10 11v6M14 11v6"/><path d="M6 7l1 13h10l1-13M9 7V4h6v3"/>',
    "arrow-up": '<path d="M12 18V6M7 11l5-5 5 5"/>',
    "arrow-down": '<path d="M12 6v12M7 13l5 5 5-5"/>',
    "desktop": '<rect x="2.5" y="4" width="19" height="12.5" rx="1.5"/><path d="M8.5 20.5h7M12 16.5v4"/>',
    "phone": '<rect x="7" y="2.5" width="10" height="19" rx="2"/><path d="M11 18.5h2"/>',
    "zap": '<path d="M13 2.5 4.5 13.5H12l-1 8 8.5-11H12z"/>',
    "hourglass": '<path d="M6.5 3h11M6.5 21h11"/><path d="M7.5 3v3.5a4.5 4.5 0 0 0 9 0V3M7.5 21v-3.5a4.5 4.5 0 0 1 9 0V21"/>',
    "split": '<path d="M12 3v6"/><path d="M12 9c0 4-6 4-6 8v4M12 9c0 4 6 4 6 8v4"/>',
    "tag": '<path d="M3.5 12.2V4.5a1 1 0 0 1 1-1h7.7l8.3 8.3a1.5 1.5 0 0 1 0 2.1l-6.3 6.3a1.5 1.5 0 0 1-2.1 0z"/><circle cx="8" cy="8" r="1.4"/>',
    "edit": '<path d="M4 20h4L19.5 8.5a2.1 2.1 0 0 0-3-3L5 17z"/><path d="m14.5 7.5 3 3"/>',
    "stop": '<rect x="5" y="5" width="14" height="14" rx="2.5"/>',
    "external": '<path d="M14 4h6v6M20 4l-9 9"/><path d="M18 14v5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 4 19V7.5A1.5 1.5 0 0 1 5.5 6H10"/>',
    "list": '<path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r=".6"/><circle cx="4.5" cy="12" r=".6"/><circle cx="4.5" cy="18" r=".6"/>',
    "inbox": '<path d="M3 13.5 5.5 5h13l2.5 8.5V19a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 19z"/><path d="M3 13.5h5l1.5 2.5h5l1.5-2.5h5"/>',
    "import": '<path d="M12 3.5v11m0 0 4-4m-4 4-4-4"/><path d="M4 15.5v4h16v-4"/>',
    "calendar": '<rect x="3.5" y="5" width="17" height="15.5" rx="2"/><path d="M3.5 10h17M8 3v4M16 3v4"/>',
    "target": '<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="4.5"/><circle cx="12" cy="12" r=".8"/>',
    "sparkle": '<path d="M12 3.5 13.8 10 20.5 12l-6.7 2L12 20.5 10.2 14 3.5 12l6.7-2z"/>',
    "image": '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><circle cx="9" cy="9.5" r="1.6"/><path d="m4 18 5.5-5.5 4 4 2.5-2.5 4.5 4.5"/>',
    "type": '<path d="M5 6.5V4.5h14v2M12 4.5v15M9 19.5h6"/>',
    "button": '<rect x="3" y="8" width="18" height="8" rx="4"/><path d="M8 12h8"/>',
    "divider": '<path d="M3.5 12h17"/><path d="M8 6.5h8M8 17.5h8" opacity=".45"/>',
    "heading": '<path d="M6 4.5v15M18 4.5v15M6 12h12"/>',
    "menu": '<path d="M4 7h16M4 12h16M4 17h16"/>',
}


def icon(name: str, cls: str = "ico", label: str | None = None) -> Markup:
    """Inline SVG. Decorative unless a label is given (then it's an image with that name)."""
    body = _P.get(name, _P["info"])
    a11y = f'role="img" aria-label="{escape(label)}"' if label else 'aria-hidden="true" focusable="false"'
    return Markup(
        f'<svg class="{escape(cls)}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" '
        f'stroke-linecap="round" stroke-linejoin="round" {a11y}>{body}</svg>'
    )


NAMES = frozenset(_P)
