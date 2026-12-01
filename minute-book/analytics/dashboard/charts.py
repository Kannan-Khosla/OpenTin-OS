"""Server-rendered charts: plain HTML bars and inline SVG lines. No chart library, no network calls.

Single-series charts only (one accent hue), so there's no categorical palette to
keep colourblind-safe. Every chart has a table twin in the template, and every
mark carries a data-tip that static/app.js shows on hover and keyboard focus.
"""
import json
import math
from datetime import date

from markupsafe import Markup, escape


def nice_max(value: float) -> float:
    """Round up to a clean axis maximum: 1, 2, 2.5, 5 or 10 times a power of ten."""
    if value <= 0:
        return 1
    power = 10 ** math.floor(math.log10(value))
    for step in (1, 2, 2.5, 5, 10):
        if value <= step * power:
            return step * power
    return 10 * power


def short_day(d: date) -> str:
    return f"{d.strftime('%b')} {d.day}"


def hbar(rows: list[tuple[str, float]], fmt, unit_label: str = "", emphasis: str | None = None) -> Markup:
    """Ranked list: rank, label, value and share on one line, a thin bar under it (sized against the top row)."""
    if not rows:
        return Markup('<p class="empty-note">No rows in this period.</p>')
    top = max(v for _, v in rows) or 1
    total = sum(v for _, v in rows if v > 0) or 0
    out = ['<ol class="rank">']
    for i, (label, value) in enumerate(rows, 1):
        width = 0 if value <= 0 else max(1.0, 100 * value / top)
        share = f"{value / total:.0%}" if total and value >= 0 else ""
        tip = f"{label}: {fmt(value)}{(' ' + unit_label) if unit_label else ''}" + (f" ({share} of total)" if share else "")
        muted = " is-muted" if emphasis is not None and label != emphasis else ""
        out.append(
            f'<li class="rank-row{muted}" tabindex="0" data-tip="{escape(tip)}">'
            f'<span class="rank-n">{i}</span><span class="rank-label">{escape(label)}</span>'
            f'<span class="rank-value">{escape(fmt(value))}</span>'
            f'<span class="rank-share">{escape(share)}</span>'
            f'<span class="rank-bar" aria-hidden="true"><span style="width:{width:.2f}%"></span></span></li>'
        )
    out.append("</ol>")
    return Markup("".join(out))


def columns(points: list[tuple[date, float]], fmt, series_name: str, marks: list[tuple[date, str]] | None = None) -> Markup:
    """Daily columns with a hairline grid. Hover or arrow keys pick a day (static/app.js).

    marks: (day, what shipped) pairs, drawn as dashed lines so results can be read against shipped work."""
    if not points:
        return Markup('<p class="empty-note">No days in this period.</p>')
    w, h = 720, 240
    left, right, top, bottom = 40, 8, 12, 28
    pw, ph = w - left - right, h - top - bottom
    ymax = nice_max(max(v for _, v in points))
    n = len(points)
    slot = pw / n
    bw = max(2.0, min(22.0, slot * 0.62))

    def y(v):
        return top + ph - ph * v / ymax

    grid, labels, bars, data = [], [], [], []
    for k in range(5):
        v = ymax * k / 4
        gy = y(v)
        grid.append(f'<line class="grid{" base" if k == 0 else ""}" x1="{left}" x2="{w - right}" y1="{gy:.1f}" y2="{gy:.1f}"/>')
        labels.append(f'<text class="tick" x="{left - 8}" y="{gy + 4:.1f}" text-anchor="end">{escape(fmt(v))}</text>')
    for i, (d, v) in enumerate(points):
        cx = left + slot * i + slot / 2
        by = y(v)
        hgt = max(0.0, top + ph - by)
        if v > 0:
            hgt = max(hgt, 1.5)
            by = top + ph - hgt
        bars.append(f'<rect class="col" x="{cx - bw / 2:.1f}" y="{by:.1f}" width="{bw:.1f}" height="{hgt:.1f}" rx="2"/>')
        data.append([round(cx, 1), round(by, 1), short_day(d), fmt(v)])
    for i in sorted({0, n // 2, n - 1}):
        cx = left + slot * i + slot / 2
        anchor = "start" if i == 0 and n > 1 else ("end" if i == n - 1 and n > 1 else "middle")
        tx = cx - bw / 2 if anchor == "start" else (cx + bw / 2 if anchor == "end" else cx)
        labels.append(f'<text class="tick" x="{tx:.1f}" y="{h - 8}" text-anchor="{anchor}">{escape(short_day(points[i][0]))}</text>')
    flags = []
    index = {d: i for i, (d, _) in enumerate(points)}
    for d, label in sorted(marks or []):
        if d in index:
            cx = left + slot * index[d] + slot / 2
            tip = f"{short_day(d)}: {label}"
            flags.append(f'<g class="mark" tabindex="0" role="note" aria-label="{escape(tip)}" data-tip="{escape(tip)}">'
                         f'<line x1="{cx:.1f}" x2="{cx:.1f}" y1="{top + 4}" y2="{top + ph:.1f}"/>'
                         f'<circle cx="{cx:.1f}" cy="{top + 4}" r="4"/></g>')
    return Markup(
        f'<svg class="chart chart-columns" viewBox="0 0 {w} {h}" role="img" tabindex="0" '
        f'aria-label="{escape(series_name)} per day, {escape(short_day(points[0][0]))} to {escape(short_day(points[-1][0]))}. Use the arrow keys to read each day." '
        f'data-series="{escape(series_name)}" data-points="{escape(json.dumps(data))}">'
        + "".join(grid) + '<g class="cols">' + "".join(bars) + "</g>" + "".join(labels)
        + f'<rect class="hit" x="{left}" y="{top}" width="{pw}" height="{ph}"/>'
        + "".join(flags)
        + "</svg>"
    )


def line(points: list[tuple[date, float]], fmt, series_name: str) -> Markup:
    """Single-series line with a 10% area wash, end dot and a crosshair tooltip (static/app.js)."""
    if not points:
        return Markup('<p class="empty-note">No days in this period.</p>')
    w, h = 640, 220
    left, right, top, bottom = 48, 20, 14, 30
    pw, ph = w - left - right, h - top - bottom
    ymax = nice_max(max(v for _, v in points))
    n = len(points)

    def x(i):
        return left + (pw * i / (n - 1) if n > 1 else pw / 2)

    def y(v):
        return top + ph - ph * v / ymax

    coords = [(x(i), y(v)) for i, (_, v) in enumerate(points)]
    path = " ".join(f"{'M' if i == 0 else 'L'}{cx:.1f},{cy:.1f}" for i, (cx, cy) in enumerate(coords))
    area = f"{path} L{coords[-1][0]:.1f},{top + ph:.1f} L{coords[0][0]:.1f},{top + ph:.1f} Z"
    grid, labels = [], []
    for k in range(5):
        v = ymax * k / 4
        gy = y(v)
        grid.append(f'<line class="grid{" base" if k == 0 else ""}" x1="{left}" x2="{w - right}" y1="{gy:.1f}" y2="{gy:.1f}"/>')
        labels.append(f'<text class="tick" x="{left - 8}" y="{gy + 4:.1f}" text-anchor="end">{escape(fmt(v))}</text>')
    for i in sorted({0, n // 2, n - 1}):
        anchor = "start" if i == 0 else ("end" if i == n - 1 else "middle")
        labels.append(f'<text class="tick" x="{x(i):.1f}" y="{h - 8}" text-anchor="{anchor}">{escape(short_day(points[i][0]))}</text>')
    data = [[round(cx, 1), round(cy, 1), short_day(d), fmt(v)] for (cx, cy), (d, v) in zip(coords, points)]
    ex, ey = coords[-1]
    return Markup(
        f'<svg class="chart linechart" viewBox="0 0 {w} {h}" role="img" tabindex="0" '
        f'aria-label="{escape(series_name)} per day, {escape(short_day(points[0][0]))} to {escape(short_day(points[-1][0]))}" '
        f'data-series="{escape(series_name)}" data-points="{escape(json.dumps(data))}">'
        + "".join(grid)
        + f'<path class="area" d="{area}"/><path class="line" d="{path}"/>'
        + f'<circle class="enddot" cx="{ex:.1f}" cy="{ey:.1f}" r="4"/>'
        + "".join(labels)
        + f'<line class="crosshair" x1="0" x2="0" y1="{top}" y2="{top + ph}"/>'
        + '<circle class="hoverdot" r="4" cx="-10" cy="-10"/>'
        + f'<rect class="hit" x="{left}" y="{top}" width="{pw}" height="{ph}"/>'
        + "</svg>"
    )


def funnel(steps, fmt) -> Markup:
    """steps: list of (label, metric). Bars are sized against the first available step."""
    first = next((m.value for _, m in steps if m.status == "available"), None)
    out = ['<ol class="funnel">']
    prev, prev_label, gap = None, None, False
    for i, (label, m) in enumerate(steps, 1):
        if m.status == "available":
            share = m.value / first if first else 0
            width = 0 if m.value <= 0 else max(1.0, 100 * share)
            if not prev:
                step_rate = "Start"
            elif gap:  # the step just before is unavailable: compare with the last step that has a figure
                step_rate = f"{m.value / prev:.0%} of {prev_label.lower()}"
            else:
                step_rate = f"{m.value / prev:.0%} of previous step"
            tip = f"{label}: {fmt(m.value)} ({share:.0%} of sessions)"
            out.append(
                f'<li class="funnel-row" tabindex="0" data-tip="{escape(tip)}">'
                f'<span class="rank-n">{i}</span><span class="rank-label">{escape(label)}</span>'
                f'<span class="rank-value">{escape(fmt(m.value))}</span>'
                f'<span class="funnel-rate">{escape(step_rate)}</span>'
                f'<span class="funnel-bar" aria-hidden="true"><span style="width:{width:.2f}%"></span></span></li>'
            )
            prev, prev_label, gap = m.value, label, False
        else:
            out.append(
                f'<li class="funnel-row is-unavailable" tabindex="0" data-tip="{escape(label)}: no figure yet">'
                f'<span class="rank-n">{i}</span><span class="rank-label">{escape(label)}</span>'
                f'<span class="rank-value na-inline">No figure yet</span>'
                f'<span class="funnel-rate">{escape(m.summary)}</span>'
                f'<span class="funnel-bar is-empty" aria-hidden="true"></span></li>'
            )
            gap = True
    out.append("</ol>")
    return Markup("".join(out))


def meter(have: int, total: int) -> Markup:
    share = have / total if total else 0
    return Markup(
        f'<div class="meter" role="meter" aria-valuemin="0" aria-valuemax="{total}" aria-valuenow="{have}">'
        f'<span class="meter-fill" style="width:{100 * share:.1f}%"></span></div>'
    )
