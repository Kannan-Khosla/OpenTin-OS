"""Fill the pinned CRA working copy and append bounded preparation provenance."""
import hashlib
import io
import json
from pathlib import Path
import sys
from xml.sax.saxutils import escape

from pypdf import PdfReader, PdfWriter
from pypdf.generic import NameObject, TextStringObject
from reportlab.lib import colors
from reportlab.lib.styles import getSampleStyleSheet
from reportlab.pdfbase.pdfmetrics import stringWidth
from reportlab.platypus import SimpleDocTemplate, Paragraph, Spacer

ROOT = Path(__file__).resolve().parent / "forms"
LINES = ["101", "103", "104", "105", "106", "107", "108", "109", "110", "111", "112", "113A", "205", "405", "113B", "113C", "114", "115"]


class PdfTextError(ValueError):
    """The fixed CRA/Helvetica fonts cannot reproduce text faithfully."""


def printable_text(value):
    text = str(value)
    # Both the CRA field font and provenance fonts use WinAnsiEncoding.
    try:
        text.encode("cp1252")
    except UnicodeEncodeError:
        raise PdfTextError("Unsupported PDF text") from None
    if any(ord(char) < 32 or 127 <= ord(char) < 160 or char == "\xad" for char in text):
        raise PdfTextError("Unsupported PDF text layout control")
    return text


def qualified_name(field):
    parts = []
    while field:
        if "/T" in field:
            parts.insert(0, str(field["/T"]))
        parent = field.get("/Parent")
        field = parent.get_object() if parent else None
    return ".".join(parts)


def strip_active(obj, seen):
    obj = obj.get_object() if hasattr(obj, "get_object") else obj
    if id(obj) in seen:
        return
    seen.add(id(obj))
    if isinstance(obj, dict):
        for key in ("/XFA", "/JS", "/JavaScript", "/AA", "/A", "/OpenAction", "/CO"):
            obj.pop(NameObject(key), None)
        for value in obj.values():
            strip_active(value, seen)
    elif isinstance(obj, list):
        for value in obj:
            strip_active(value, seen)


def render(data):
    manifest = json.loads((ROOT / "cra-gst-working-copy.json").read_text(encoding="utf-8"))
    template = (ROOT / "cra-gst-working-copy.pdf").read_bytes()
    if len(template) != manifest["bytes"] or hashlib.sha256(template).hexdigest() != manifest["sha256"]:
        raise ValueError("CRA template integrity check failed")
    reader = PdfReader(io.BytesIO(template))
    writer = PdfWriter()
    writer.clone_document_from_reader(reader)
    strip_active(writer.root_object, set())
    profile = data["profile"]
    number = profile.get("gstNumber", "")
    values = {"Name[0]": profile.get("businessName", ""), "BusinessNumber_RT1[0]": number[:9], "BusinessNumber_RT[0]": "RT", "BusinessNumber_RT2[0]": number[11:], "FromDate[0]": profile.get("periodStart", "").replace("-", ""), "ToDate[0]": profile.get("periodEnd", "").replace("-", ""), "DueDate[0]": ""}
    values.update({f"Amount_Line{line}[0]": data["lines"][line] for line in LINES})
    values = {name: printable_text(value) for name, value in values.items()}
    for label, value in data["facts"]:
        printable_text(f"{label}: {value}")
    for issue in data["blockers"]:
        printable_text(issue)
    printable_text(data["status"])
    expected = {}

    def fill_tree(ref):
        field = ref.get_object()
        if field.get("/T") in values and field.get("/FT") == "/Tx":
            value = values[field["/T"]]
            field[NameObject("/V")] = TextStringObject(value)
            field[NameObject("/DV")] = TextStringObject(value)
            expected[qualified_name(field)] = value
        for child in field.get("/Kids", []):
            fill_tree(child)

    for ref in writer.root_object["/AcroForm"]["/Fields"]:
        fill_tree(ref)
    if len(expected) != len(values):
        raise ValueError("CRA canonical field set is incomplete")
    widgets = []
    for page in writer.pages:
        for ref in page.get("/Annots", []):
            field = ref.get_object()
            if field.get("/Subtype") != "/Widget":
                continue
            name = qualified_name(field)
            if name not in expected:
                raise ValueError("Unexpected CRA page widget")
            value = expected[name]
            field[NameObject("/V")] = TextStringObject(value)
            field[NameObject("/DV")] = TextStringObject(value)
            rect = field["/Rect"]
            width = float(rect[2]) - float(rect[0]) - 4
            size = min(8, width / max(1, stringWidth(value, "Helvetica-Bold", 1)))
            if size < 4:
                raise PdfTextError("CRA field text does not fit")
            field[NameObject("/DA")] = TextStringObject(f"/HeBo {size:.3f} Tf 0 0 0.502 rg")
            widgets.append(field)
    # The source already attaches its page widgets to the canonical field tree;
    # update both representations without reattaching duplicate fields.
    writer.update_page_form_field_values(None, expected, auto_regenerate=False)
    if len(widgets) != len(values):
        raise ValueError("CRA widget set is incomplete")

    buffer = io.BytesIO()
    styles = getSampleStyleSheet()
    styles["BodyText"].fontSize = 9
    styles["BodyText"].leading = 13
    styles["BodyText"].textColor = colors.HexColor("#09182b")
    content = [Paragraph("OpenTin GST/HST preparation provenance", styles["Title"]), Paragraph(escape(data["status"]), styles["Heading2"])]

    def paragraph(text):
        content.append(Paragraph(escape(str(text)), styles["BodyText"]))

    paragraph("The preceding page is the CRA working copy for your records. It is not a submission or payment. OpenTin has not submitted this return.")
    paragraph("Due date left blank: the intended filing date is not a CRA due date.")
    paragraph("Download the separate supporting ZIP for the exact snapshot, ledgers, reconciliation and available evidence. This PDF is a separate working-copy download.")
    content.append(Spacer(1, 10))
    for label, value in data["facts"]:
        paragraph(f"{label}: {value}")
    content.append(Spacer(1, 10))
    paragraph(f"{data['blockerCount']} unresolved blockers.")
    if data["blockerCount"] > len(data["blockers"]):
        paragraph(f"Showing first {len(data['blockers'])} of {data['blockerCount']}. All blockers remain in the exact JSON and supporting ZIP.")
    for issue in data["blockers"]:
        paragraph(issue)
    content.append(Spacer(1, 10))
    paragraph("Official blank template source: " + manifest["url"])
    paragraph("Official blank template SHA-256: " + manifest["sha256"])

    def page_number(canvas, doc):
        if doc.page > 20:
            raise ValueError("GST PDF exceeds 20 provenance pages")
        canvas.setFont("Helvetica", 8)
        canvas.drawString(42, 25, f"OpenTin preparation provenance - page {doc.page}")

    SimpleDocTemplate(buffer, pagesize=(612, 792), leftMargin=42, rightMargin=42, topMargin=36, bottomMargin=42, invariant=1, title="OpenTin GST/HST preparation provenance").build(content, onFirstPage=page_number, onLaterPages=page_number)
    for page in PdfReader(buffer).pages:
        writer.add_page(page)
    writer.add_metadata({"/Title": "GST/HST Return Working Copy - OpenTin preparation", "/Producer": "OpenTin GST preparation"})
    output = io.BytesIO()
    writer.write(output)
    result = output.getvalue()
    if len(result) > 8 * 1024 * 1024:
        raise ValueError("GST PDF output capacity exceeded")
    # Reopen the serialized form: appearance and field-tree agreement is required.
    reopened = PdfReader(io.BytesIO(result))
    fields = reopened.get_fields()
    for name, value in expected.items():
        if str(fields[name].get("/V", "")) != value:
            raise ValueError("CRA canonical value mismatch")
    count = 0
    for page in reopened.pages:
        for ref in page.get("/Annots", []):
            field = ref.get_object()
            if field.get("/Subtype") == "/Widget":
                count += 1
                if str(field.get("/V", "")) != expected[qualified_name(field)] or not field["/AP"]["/N"].get_object().get_data():
                    raise ValueError("CRA widget value or appearance mismatch")
    if count != len(values):
        raise ValueError("CRA serialized widgets incomplete")
    return result


if __name__ == "__main__":
    raw = sys.stdin.buffer.read(512 * 1024 + 1)
    if len(raw) > 512 * 1024:
        raise ValueError("GST PDF summary capacity exceeded")
    try:
        output = render(json.loads(raw))
    except PdfTextError:
        sys.exit(65)
    sys.stdout.buffer.write(output)
