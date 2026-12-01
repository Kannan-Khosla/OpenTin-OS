import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { renderGstReport } from "../server/gst-reports.mjs";

const pdf = await import("../server/gst-pdf.mjs").catch(() => ({}));
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const lines = { "101": 15000, "103": 748, "104": 1, "105": 749, "106": 525, "107": 2, "108": 527, "109": 222, "110": 10, "111": 20, "112": 30, "113A": 192, "205": 30, "405": 40, "113B": 70, "113C": 262, "114": 0, "115": 262 };
function bundle(approved = true) {
  const actor = { id: "owner", displayName: "Synthetic Owner" };
  const file = { id: "file-1", revision: 3, status: approved ? "approved" : "draft", profile: { businessName: "Synthetic Alberta Inc.", gstNumber: "123456789RT0001", periodStart: "2025-01-01", periodEnd: "2025-12-31", intendedFilingDate: "2026-11-01" }, entries: [], adjustments: [], accounts: [], bankRows: [], matches: [], events: [] };
  const snapshot = { file, calculation: { lines: { ...lines }, revenueCents: 14950, issues: [], rulesVersion: "historical-reviewed-rules" }, reconciliation: { issues: [], accounts: [], bankRows: [], entries: [], totals: {} }, documents: [], asOfDate: "2026-10-28", approvedAt: approved ? "2026-10-28T18:00:00.000Z" : null, approvedBy: approved ? actor : null };
  const value = { snapshot, snapshotJson: "", documents: [], approval: approved ? { id: "approval-1", fileId: file.id, revision: 3, sourceRevision: 2, rulesVersion: snapshot.calculation.rulesVersion, approvedAt: snapshot.approvedAt, actor } : null };
  return refresh(value);
}
function refresh(value) { value.snapshotJson = JSON.stringify(value.snapshot); if (value.approval) value.approval.digest = sha(value.snapshotJson); return value; }
function inspect(body) {
  const result = spawnSync(process.env.OPENTIN_GST_PYTHON || "python3", ["-c", `import sys,json,io
from pypdf import PdfReader
r=PdfReader(io.BytesIO(sys.stdin.buffer.read()))
def name(o):
 parts=[]
 while o:
  if '/T' in o: parts.insert(0,str(o['/T']))
  o=o.get('/Parent'); o=o.get_object() if o else None
 return '.'.join(parts)
widgets=[]
for p in r.pages:
 for ref in p.get('/Annots',[]):
  w=ref.get_object()
  if w.get('/Subtype')=='/Widget':
   normal=w.get('/AP',{}).get('/N'); normal=normal.get_object() if normal else None
   widgets.append({'name':name(w),'value':str(w.get('/V', w.get('/Parent',{}).get_object().get('/V','') if w.get('/Parent') else '')),'appearance':normal.get_data().decode('latin1') if normal is not None else ''})
seen=set(); active=[]
def visit(o):
 if hasattr(o,'get_object'): o=o.get_object()
 if id(o) in seen:return
 seen.add(id(o))
 if isinstance(o,dict):
  for k,v in o.items():
   if k in ['/XFA','/JS','/JavaScript','/AA','/A','/OpenAction','/CO']:active.append(k)
   visit(v)
 elif isinstance(o,list):
  for v in o:visit(v)
visit(r.trailer['/Root'])
print(json.dumps({'fields':{k:str(v.get('/V','')) for k,v in r.get_fields().items() if v.get('/FT')=='/Tx'},'widgets':widgets,'active':active,'pages':len(r.pages),'text':'\\n'.join(p.extract_text() or '' for p in r.pages)}))`], { input: body, maxBuffer: 4 * 1024 * 1024 });
  assert.equal(result.status, 0, result.stderr.toString());
  return JSON.parse(result.stdout);
}
async function render(value) { assert.equal(typeof pdf.renderGstPdf, "function", "native PDF renderer is required"); return pdf.renderGstPdf(value); }

test("native PDF bundles the unchanged official CRA source and pinned source manifest", async () => {
  const source = await readFile(new URL("../server/forms/cra-gst-working-copy.json", import.meta.url)).catch(() => null);
  assert.ok(source, "bundled official template source manifest is required");
  const manifest = JSON.parse(source);
  assert.equal(manifest.url, "https://www.canada.ca/content/dam/cra-arc/migration/cra-arc/tx/bsnss/tpcs/gst-tps/bspsbch/rtrns/wrkngcp-eng.pdf");
  assert.equal(manifest.sha256, "a03f518bbf2b9a3ee3d1d7f0d26684f0ce0ded8613c45b60aa0a3775e286b640");
  assert.equal(sha(await readFile(new URL("../server/forms/cra-gst-working-copy.pdf", import.meta.url))), manifest.sha256);
});

test("native PDF fills identity, YYYYMMDD period and every frozen return line in canonical fields and widgets", async () => {
  const value = bundle(), output = await render(value), result = inspect(output.body);
  assert.equal(output.mime, "application/pdf"); assert.equal(output.filename, "gst-file-1-r3-approval-1.pdf"); assert.equal(output.body.subarray(0, 5).toString(), "%PDF-");
  const expected = { "Name[0]": "Synthetic Alberta Inc.", "BusinessNumber_RT1[0]": "123456789", "BusinessNumber_RT[0]": "RT", "BusinessNumber_RT2[0]": "0001", "FromDate[0]": "20250101", "ToDate[0]": "20251231", "DueDate[0]": "" };
  for (const [line, cents] of Object.entries(lines)) expected[`Amount_Line${line}[0]`] = line === "101" ? "150" : (cents / 100).toFixed(2);
  assert.equal(result.widgets.length, 25);
  for (const [short, amount] of Object.entries(expected)) {
    const canonical = Object.entries(result.fields).filter(([key]) => key.endsWith("." + short));
    assert.equal(canonical.length, 1, short); assert.equal(canonical[0][1], amount, short);
    const widgets = result.widgets.filter(w => w.name.endsWith("." + short));
    assert.equal(widgets.length, 1, short); assert.equal(widgets[0].value, amount, short); assert.ok(widgets[0].appearance.length > 0, short);
    if (/^Amount_/.test(short)) assert.ok(widgets[0].appearance.includes(amount), short + " appearance contains the frozen amount");
  }
  assert.deepEqual(result.active, []);
  assert.match(result.text, /Do not use this working copy to file your return or to make payments/);
  for (const fact of ["Prepared - Not submitted", "approval-1", value.approval.digest, "historical-reviewed-rules", "2026-10-28", "Source revision", "Due date left blank", "supporting ZIP"]) assert.ok(result.text.includes(fact), fact);
});

test("draft PDF keeps unknown figures blank and clearly lists bounded blockers", async () => {
  const value = bundle(false); value.snapshot.file.profile = {}; value.snapshot.calculation.lines["105"] = null;
  value.snapshot.calculation.issues = Array.from({ length: 105 }, (_, i) => ({ code: `block-${i}`, message: `Synthetic blocker ${i}` })); refresh(value);
  const result = inspect((await render(value)).body);
  assert.match(result.text, /DRAFT - Not ready for filing - Not submitted/); assert.match(result.text, /105 unresolved blockers/); assert.match(result.text, /Showing first 100 of 105/);
  assert.match(result.text, /Synthetic blocker 99/); assert.doesNotMatch(result.text, /Synthetic blocker 100/);
  assert.equal(Object.entries(result.fields).find(([key]) => key.endsWith(".Amount_Line105[0]"))[1], "");
});

test("native PDF escapes hostile text and preserves historical cents deterministically without mutation", async () => {
  const value = bundle(); value.snapshot.file.profile.businessName = 'Synthetic (A) \\ B <script>& "';
  value.snapshot.approvedBy.displayName = '<b>Literal approver</b> (A) \\ &'; value.approval.actor = { ...value.snapshot.approvedBy };
  value.snapshot.calculation.lines["109"] = -Number.MAX_SAFE_INTEGER; value.snapshot.calculation.lines["114"] = Number.MAX_SAFE_INTEGER; refresh(value);
  const before = structuredClone(value), first = await render(value), second = await render(value), result = inspect(first.body);
  assert.deepEqual(first, second); assert.deepEqual(value, before);
  assert.equal(Object.entries(result.fields).find(([key]) => key.endsWith(".Name[0]"))[1], value.snapshot.file.profile.businessName);
  assert.equal(Object.entries(result.fields).find(([key]) => key.endsWith(".Amount_Line109[0]"))[1], "-90071992547409.91");
  assert.equal(Object.entries(result.fields).find(([key]) => key.endsWith(".Amount_Line114[0]"))[1], "90071992547409.91");
  assert.ok(result.text.includes(value.snapshot.approvedBy.displayName)); assert.deepEqual(result.active, []);
});

test("PDF shares strict snapshot, approval and evidence integrity checks before rendering", async () => {
  assert.equal(typeof pdf.renderGstPdf, "function", "native PDF renderer is required");
  const changed = bundle(); changed.snapshot.file.profile.businessName = "Changed"; await assert.rejects(render(changed), /integrity|snapshot/i);
  const digest = bundle(); digest.approval.digest = "0".repeat(64); await assert.rejects(render(digest), /digest|integrity/i);
  const evidence = bundle(); evidence.documents = [{ id: "doc-1", data: Buffer.from("wrong") }]; await assert.rejects(render(evidence), /document|integrity/i);
});

test("PDF capacity rejects oversized printable summaries before starting a worker", async () => {
  const value = bundle(false); value.snapshot.calculation.issues = [{ code: "long", message: "x".repeat(512 * 1024) }]; refresh(value);
  await assert.rejects(render(value), error => error.code === "GST_REPORT_CAPACITY" && error.status === 409);
});

test("PDF rendering limits concurrent workers and releases slots after completion", async () => {
  const first = render(bundle()), second = render(bundle());
  await assert.rejects(render(bundle()), error => error.code === "GST_PDF_BUSY" && error.status === 503);
  await Promise.all([first, second]);
  assert.equal((await render(bundle())).mime, "application/pdf");
});

test("PDF worker startup failure is explicit and releases its slot", async () => {
  const previous = process.env.OPENTIN_GST_PYTHON;
  process.env.OPENTIN_GST_PYTHON = "/nonexistent-synthetic-gst-python";
  try { await assert.rejects(render(bundle()), error => error.code === "GST_PDF_RENDER" && error.status === 503 && /could not start/.test(error.message)); }
  finally { if (previous === undefined) delete process.env.OPENTIN_GST_PYTHON; else process.env.OPENTIN_GST_PYTHON = previous; }
  assert.equal((await render(bundle())).mime, "application/pdf");
});

for (const character of ["李", "Ł"]) for (const area of ["business name", "approver", "blocker"]) {
  test(`PDF rejects unsupported ${character} in ${area} without changing the snapshot`, async () => {
    const value = bundle();
    if (area === "business name") value.snapshot.file.profile.businessName = `Synthetic ${character} Inc.`;
    else if (area === "approver") value.snapshot.approvedBy.displayName = `Synthetic ${character} Owner`;
    else value.snapshot.calculation.issues = [{ code: "review", message: `Synthetic ${character} blocker` }];
    refresh(value); const before = structuredClone(value);
    await assert.rejects(render(value), error => error.code === "GST_PDF_TEXT" && error.status === 409 && /HTML, CSV or JSON/.test(error.message) && !error.message.includes(character));
    assert.deepEqual(value, before);
    assert.equal((await render(bundle())).mime, "application/pdf");
  });
}

for (const [label, control] of [["LF", "\n"], ["CR", "\r"], ["tab", "\t"]]) {
  test(`PDF rejects internal ${label} in a one-line business name instead of clipping it`, async () => {
    const value = bundle(); value.snapshot.file.profile.businessName = `Synthetic${control}Second line`; refresh(value);
    const before = structuredClone(value);
    await assert.rejects(render(value), error => error.code === "GST_PDF_TEXT" && error.status === 409);
    assert.deepEqual(value, before);
  });
}

test("PDF preserves supported French accents in identity appearances and provenance", async () => {
  const value = bundle(); value.snapshot.file.profile.businessName = "Éléonore Québec Inc."; value.snapshot.approvedBy.displayName = "François Émile"; refresh(value);
  const result = inspect((await render(value)).body), widget = result.widgets.find(item => item.name.endsWith(".Name[0]"));
  assert.equal(widget.value, value.snapshot.file.profile.businessName);
  assert.ok(widget.appearance.includes(value.snapshot.file.profile.businessName));
  assert.ok(result.text.includes(value.snapshot.approvedBy.displayName));
});

test("rejected PDF text remains exact in HTML, CSV and JSON fallback exports", async () => {
  const value = bundle(); value.snapshot.file.profile.businessName = "Synthetic 李 Ł Inc."; value.snapshot.approvedBy.displayName = "Synthetic 李 Ł Owner"; refresh(value);
  const before = structuredClone(value), fallback = Object.fromEntries(["html", "csv", "json"].map(format => [format, renderGstReport(value, format).body]));
  await assert.rejects(render(value), error => error.code === "GST_PDF_TEXT" && error.status === 409);
  for (const format of ["html", "csv", "json"]) {
    assert.deepEqual(renderGstReport(value, format).body, fallback[format]);
    assert.ok(fallback[format].toString().includes(value.snapshot.approvedBy.displayName), format);
  }
  assert.ok(fallback.html.toString().includes(value.snapshot.file.profile.businessName));
  assert.equal(JSON.parse(fallback.json).file.profile.businessName, value.snapshot.file.profile.businessName);
  assert.deepEqual(value, before);
});

test("PDF gives a clear text-fit error for names too long for the widget and releases the worker", async () => {
  for (const length of [200, 4000]) {
    const value = bundle(); value.snapshot.file.profile.businessName = "W".repeat(length); refresh(value); const before = structuredClone(value);
    await assert.rejects(render(value), error => error.code === "GST_PDF_TEXT" && error.status === 409 && /HTML, CSV or JSON/.test(error.message));
    assert.deepEqual(value, before);
  }
  const recovered = await Promise.all([render(bundle()), render(bundle())]);
  assert.ok(recovered.every(output => output.mime === "application/pdf"));
});
