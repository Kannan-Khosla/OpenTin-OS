import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { formatGstMoney } from "./gst-calculations.mjs";

const MAX_PACKAGE_BYTES = 128 * 1024 * 1024;
const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024;
const PREVIEW_LIMIT = 100;
const mimeExtensions = { "application/pdf": "pdf", "image/jpeg": "jpg", "image/png": "png" };
const lineLabels = [
  ["101", "Sales and other revenue — standard whole-dollar amount"],
  ["103", "GST/HST collected or collectible"],
  ["104", "Adjustments added to net tax"],
  ["105", "Total GST/HST and adjustments (103 + 104)"],
  ["106", "Eligible input tax credits"],
  ["107", "Adjustments deducted from net tax"],
  ["108", "Total ITCs and adjustments (106 + 107)"],
  ["109", "Net tax (105 − 108)"],
  ["110", "Instalments and other annual filer payments"],
  ["111", "Permitted rebates — application prepared, not submitted"],
  ["112", "Total other credits (110 + 111)"],
  ["113A", "Balance (109 − 112)"],
  ["205", "GST/HST due on real property"],
  ["405", "Other GST/HST to self-assess"],
  ["113B", "Total other debits (205 + 405)"],
  ["113C", "Balance (113A + 113B)"],
  ["114", "Refund claimed"],
  ["115", "Amount owing"]
];
const worksheetCalculations = new Set(["112", "113A", "113B", "113C"]);
const notice = "This working copy is not an official CRA submission file. No CRA e-file transmission or software certification is provided. Transfer reviewed figures to the appropriate filing service. Prepared — Not submitted.";
const sha = value => createHash("sha256").update(value).digest("hex");
function fail(message, code = "GST_REPORT_INTEGRITY", status = 409) { throw Object.assign(new Error(message), { code, status }); }
function capacity() { fail("GST portable package capacity exceeded (128 MiB).", "GST_REPORT_CAPACITY"); }
function opaque(value, label) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(value)) fail(`GST report ${label} must be a safe opaque identifier.`);
  return value;
}
function money(value) { return value === null ? "Unavailable — review blocker" : formatGstMoney(value); }
function lineAmount(snapshot, line) {
  const amount = snapshot.calculation.lines[line];
  if (line !== "101") return money(amount);
  if (!Number.isSafeInteger(amount) || amount % 100 !== 0) fail("GST snapshot standard line 101 must be whole dollars in integer cents.");
  return String(BigInt(amount) / 100n);
}
function documentPath(document) {
  if (!Object.hasOwn(mimeExtensions, document.mime)) fail("GST document MIME is unsupported in portable evidence.");
  const extension = mimeExtensions[document.mime];
  return `documents/${opaque(document.id, "document ID")}.${extension}`;
}

export function checkedBundle(bundle, format) {
  if (!bundle || typeof bundle.snapshotJson !== "string" || !bundle.snapshot || !Array.isArray(bundle.documents)) fail("GST report requires an exportFiles snapshot bundle.");
  const snapshotBytes = Buffer.byteLength(bundle.snapshotJson, "utf8");
  if (snapshotBytes > MAX_SNAPSHOT_BYTES) fail("GST report snapshot capacity exceeded (64 MiB).", "GST_REPORT_CAPACITY");
  // Reject an oversized source set before hashing it or allocating any final package.
  if (format === "zip" && bundle.documents.reduce((total, document) => total + (Buffer.isBuffer(document.data) ? document.data.length : 0), snapshotBytes) > MAX_PACKAGE_BYTES) capacity();
  let parsed;
  try { parsed = JSON.parse(bundle.snapshotJson); } catch { fail("GST snapshot JSON integrity check failed."); }
  if (!isDeepStrictEqual(parsed, bundle.snapshot)) fail("GST snapshot object and exact JSON integrity check failed.");
  const { snapshot, approval } = bundle, { file, calculation, reconciliation } = snapshot;
  if (!file || !calculation || !reconciliation || !Array.isArray(snapshot.documents) || !Array.isArray(calculation.issues) || !Array.isArray(reconciliation.issues)) fail("GST snapshot report shape is incomplete.");
  opaque(file.id, "file ID");
  if (!Number.isSafeInteger(file.revision) || file.revision < 1) fail("GST snapshot revision is invalid.");
  for (const key of ["entries", "adjustments", "accounts", "bankRows", "matches", "events"]) if (!Array.isArray(file[key])) fail(`GST snapshot ${key} must be an array.`);
  for (const key of ["accounts", "bankRows", "entries"]) if (!Array.isArray(reconciliation[key])) fail(`GST snapshot reconciliation ${key} must be an array.`);
  for (const [line] of lineLabels) lineAmount(snapshot, line);
  money(calculation.revenueCents);
  if (approval) {
    opaque(approval.id, "approval ID");
    if (sha(bundle.snapshotJson) !== approval.digest) fail("GST approval snapshot digest integrity check failed.");
    if (file.status !== "approved" || approval.fileId !== file.id || approval.revision !== file.revision || approval.rulesVersion !== calculation.rulesVersion || approval.approvedAt !== snapshot.approvedAt || !isDeepStrictEqual(approval.actor, snapshot.approvedBy)) fail("GST approval metadata and snapshot integrity check failed.");
  } else if (approval !== null || file.status !== "draft" || snapshot.approvedAt !== null || snapshot.approvedBy !== null) fail("GST draft snapshot must have null approval facts.");
  if (bundle.documents.length !== snapshot.documents.length) fail("GST document metadata count integrity check failed.");
  const expected = new Map(snapshot.documents.map(document => [document.id, document]));
  if (expected.size !== snapshot.documents.length) fail("GST document IDs must be unique.");
  const seen = new Set();
  for (const document of bundle.documents) {
    const { data, ...metadata } = document;
    documentPath(document);
    if (seen.has(document.id) || document.fileId !== file.id || !isDeepStrictEqual(metadata, expected.get(document.id)) || !Buffer.isBuffer(data) || data.length !== document.size || sha(data) !== document.digest) fail("GST evidence digest or metadata integrity check failed.");
    seen.add(document.id);
  }
  return snapshot;
}

function provenance(bundle) {
  const { snapshot, approval } = bundle;
  return [
    ["Status", approval ? "Prepared — Not submitted" : "DRAFT — Not ready for filing — Not submitted"],
    ["File ID", snapshot.file.id], ["Revision", snapshot.file.revision],
    ["As of date", snapshot.asOfDate], ["Rules version", snapshot.calculation.rulesVersion],
    ["Approval ID", approval?.id ?? "None — draft"], ["Source revision", approval?.sourceRevision ?? "None — draft"],
    ["Snapshot SHA-256", approval?.digest ?? sha(bundle.snapshotJson)],
    ["Approved at", snapshot.approvedAt ?? "None — draft"],
    ["Approver", snapshot.approvedBy?.displayName ?? "None — draft"], ["Approver ID", snapshot.approvedBy?.id ?? "None — draft"]
  ];
}
function issues(snapshot) {
  const calculation = snapshot.calculation.issues, reconciliation = snapshot.reconciliation.issues;
  return {
    total: calculation.length + reconciliation.length,
    visible: [...calculation.slice(0, PREVIEW_LIMIT).map(issue => ({ ...issue, area: "calculation" })), ...reconciliation.slice(0, Math.max(0, PREVIEW_LIMIT - calculation.length)).map(issue => ({ ...issue, area: "reconciliation" }))]
  };
}
function escape(value) { return String(value ?? "").replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]); }
function table(caption, headers, rows) {
  return `<div class="table-wrap"><table><caption>${escape(caption)}</caption><thead><tr>${headers.map(header => `<th scope="col">${escape(header)}</th>`).join("")}</tr></thead><tbody>${rows.map(row => `<tr>${row.map(cell => `<td>${escape(cell)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
}
function previewNotice(count) { return count > PREVIEW_LIMIT ? `<p>Showing first ${PREVIEW_LIMIT} of ${count}. The exact snapshot and portable CSV ledgers retain all records.</p>` : ""; }
function intakeHtml(file) {
  const aliases = (file.intakeDocuments || []).flatMap(document => document.aliases.map(alias => ({ document, alias })));
  if (!aliases.length) return "";
  const rows = aliases.slice(0, PREVIEW_LIMIT).map(({ document, alias }) => [document.id, alias.path, alias.parentPath, document.digest, document.decision, document.reason, document.entryIds.join("; "), document.bankRowIds.join("; ")]);
  return `<h2>Document intake provenance</h2><p>Temporary uploads were discarded. Operators retain original source bytes; extracted facts and SHA-256 references follow.</p>${previewNotice(aliases.length)}${table("Intake source aliases", ["Document", "Path", "Parent", "SHA-256", "Decision", "Review reason", "Source records", "Bank rows"], rows)}`;
}
function html(bundle) {
  const { snapshot, approval } = bundle, { file, calculation, reconciliation } = snapshot, profile = file.profile;
  const blockers = issues(snapshot), shown = blockers.visible;
  const lineRows = lineLabels.map(([line, label]) => `<tr data-line="${line}"><th scope="row">${line}</th><td>${escape(label)}${worksheetCalculations.has(line) ? "<small>Worksheet calculation — not a promised NETFILE entry field</small>" : ""}</td><td class="amount">${escape(lineAmount(snapshot, line))}</td><td>${line === "101" ? "CAD whole dollars" : "CAD"}</td></tr>`).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>GST/HST working copy — ${escape(profile.businessName || "Draft business")}</title><style>
  :root{--prepared:#117956;color-scheme:light;color:#09182b;background:#f5f7fa;font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;line-height:1.5}*{box-sizing:border-box}body{margin:0}main{max-width:1080px;margin:32px auto;padding:32px;background:white;border-top:6px solid #154fea}h1,h2{color:#052a44;line-height:1.2}h1{font-size:1.8rem}h2{margin-top:2rem;font-size:1.2rem}.brand{color:#154fea;font-weight:700;letter-spacing:.08em}.status{padding:12px 16px;background:#f5f7fa;border-left:4px solid ${approval ? "var(--prepared)" : "#154fea"};font-weight:700}p,dd,td{overflow-wrap:anywhere}dl{display:grid;grid-template-columns:minmax(130px,1fr) minmax(0,3fr);gap:8px 16px}dt{font-weight:600}dd{margin:0;font-variant-numeric:tabular-nums}.table-wrap{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:.9rem}caption{text-align:left;font-weight:650;color:#052a44;padding:12px 0}th,td{text-align:left;vertical-align:top;border-bottom:1px solid #d8dee7;padding:10px 8px}thead{background:#f5f7fa}.amount{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}small{display:block;font-size:.8rem;color:#052a44}.notice{border-top:1px solid #d8dee7;padding-top:16px;font-size:.9rem}li{margin-bottom:8px}code{overflow-wrap:anywhere}@media(max-width:600px){main{margin:0;padding:20px 12px}h1{font-size:1.4rem}dl{grid-template-columns:1fr;gap:2px}dd{margin-bottom:10px}th,td{padding:8px 5px}}@media print{:root{background:white}main{max-width:none;margin:0;padding:0;border-top:3px solid #154fea}.table-wrap{overflow:visible}thead{display:table-header-group}tr{break-inside:avoid}h2,caption{break-after:avoid}.status{border:1px solid #052a44}body{font-size:10pt}@page{margin:15mm}}
  </style></head><body><main><div class="brand">OPENTIN · ACCOUNTING</div><h1>2025 GST/HST return working copy</h1><p class="status">${approval ? "Prepared — Not submitted" : "DRAFT — Not ready for filing — Not submitted"}</p><h2>${escape(profile.businessName || "Business name required")}</h2><p>GST account: ${escape(profile.gstNumber || "Required")} · ${escape(profile.periodStart || "Period start required")} to ${escape(profile.periodEnd || "Period end required")} · Province: ${escape(profile.province || "Required")} · Method: ${escape(profile.method || "Required")} · ${escape(profile.currency || "Required")}</p><dl>${provenance(bundle).map(([key, value]) => `<dt>${escape(key)}</dt><dd>${escape(value)}</dd>`).join("")}</dl>
  <h2>Readiness review</h2><p>${blockers.total} unresolved blocker${blockers.total === 1 ? "" : "s"}.${approval ? " Reviewed frozen approval." : " Owner approval is required before using this draft for filing preparation."}</p>${previewNotice(blockers.total)}${shown.length ? `<ol>${shown.map(issue => `<li><strong>${escape(issue.area)} / ${escape(issue.code)}</strong>: ${escape(issue.message)}${issue.entryId ? ` (source ${escape(issue.entryId)})` : ""}${issue.bankRowId ? ` (bank row ${escape(issue.bankRowId)})` : ""}${issue.accountId ? ` (account ${escape(issue.accountId)})` : ""}</li>`).join("")}</ol>` : ""}
  <h2>Return worksheet</h2><p>Exact revenue (CAD): <strong>${escape(money(calculation.revenueCents))}</strong>. The standard line 101 amount is separately rounded to the nearest whole dollar. Tax and ITC lines retain cents.</p><div class="table-wrap"><table><caption>GST/HST lines — frozen as of ${escape(snapshot.asOfDate)}</caption><thead><tr><th scope="col">Line</th><th scope="col">Description</th><th scope="col">Amount</th><th scope="col">Unit</th></tr></thead><tbody>${lineRows}</tbody></table></div>
  <h2>Statement reconciliation</h2>${table("Exact reconciliation totals", ["Measure", "CAD"], Object.entries(reconciliation.totals).map(([key, value]) => [key, money(value)]))}${previewNotice(reconciliation.accounts.length)}${table("Statement accounts", ["Account", "Opening", "Movements", "Closing", "Expected closing", "Variance"], reconciliation.accounts.slice(0, PREVIEW_LIMIT).map(account => [account.name, money(account.openingCents), money(account.movementCents), money(account.closingCents), money(account.expectedClosingCents), money(account.varianceCents)]))}
  <h2>Source records</h2><p>${file.entries.length} source records. Original recorded amounts drive settlement; the worksheet retains reviewed tax amounts.</p>${previewNotice(file.entries.length)}${table("Source preview (CAD)", ["Source", "Date", "Party", "Document", "Recorded gross", "Settlement", "Retained original reference"], file.entries.slice(0, PREVIEW_LIMIT).map(entry => [entry.id, entry.taxDate, entry.party, entry.documentNumber, money(entry.grossCents), entry.settlementType, entry.evidenceReference]))}
  ${intakeHtml(file)}
  <h2>Evidence</h2><p>${snapshot.documents.length} uploaded original documents. The portable package includes the selected snapshot's originals and per-source retained-original references.</p>${previewNotice(snapshot.documents.length)}${table("Uploaded evidence", ["Document ID", "Original name", "SHA-256"], snapshot.documents.slice(0, PREVIEW_LIMIT).map(document => [document.id, document.name, document.digest]))}<p class="notice">${escape(notice)}</p></main></body></html>`;
}

function csvCell(value, numeric = false) {
  if (value === undefined || value === null) return "";
  const text = String(value);
  if (numeric) return text;
  const protectedText = /^[\s\u0000-\u001f]*[=+@-]/u.test(text) ? "'" + text : text;
  return `"${protectedText.replaceAll('"', '""')}"`;
}
function csvRows(headers, rows, numericColumns = []) {
  const numeric = new Set(numericColumns);
  return [headers.map(header => csvCell(header)).join(","), ...rows.map(row => headers.map(header => csvCell(row[header], numeric.has(header))).join(","))].join("\r\n") + "\r\n";
}
function worksheetCsv(bundle) {
  const snapshot = bundle.snapshot, blockers = issues(snapshot);
  const rows = provenance(bundle).map(([label, value]) => ({ section: "provenance", label, value }));
  rows.push({ section: "notice", label: "Working copy limits", value: notice });
  rows.push({ section: "revenue", label: "Exact revenue excluding GST/HST/PST", amount: money(snapshot.calculation.revenueCents), unit: "CAD" });
  for (const [line, label] of lineLabels) rows.push({ section: "line", line, label, amount: lineAmount(snapshot, line), unit: line === "101" ? "CAD whole dollars" : "CAD", value: worksheetCalculations.has(line) ? "Worksheet calculation — not a promised NETFILE entry field" : "" });
  rows.push({ section: "readiness", label: "Unresolved blockers", value: blockers.total });
  if (blockers.total > PREVIEW_LIMIT) rows.push({ section: "readiness", label: `Showing first ${PREVIEW_LIMIT} of ${blockers.total}`, value: "Exact snapshot retains all blockers" });
  for (const issue of blockers.visible) rows.push({ section: "issue", label: `${issue.area} / ${issue.code}`, value: `${issue.message}${issue.entryId ? ` (source ${issue.entryId})` : ""}${issue.bankRowId ? ` (bank row ${issue.bankRowId})` : ""}${issue.accountId ? ` (account ${issue.accountId})` : ""}` });
  for (const document of snapshot.file.intakeDocuments || []) for (const alias of document.aliases) rows.push({ section: "intake", label: alias.path, value: JSON.stringify({ parentPath: alias.parentPath, digest: document.digest, decision: document.decision, reason: document.reason, entryIds: document.entryIds, bankRowIds: document.bankRowIds }) });
  return csvRows(["section", "line", "label", "amount", "unit", "value"], rows, ["amount"]);
}

const entryFields = "id kind taxDate documentDate documentNumber party description netCents taxCents otherTaxCents grossCents taxCode reportableTaxCents businessUseBps expenseCategory reviewedItcCents supplierGstNumber buyerName paymentTerms evidenceId evidenceReference evidenceVerified taxPointConfirmed taxReviewed reviewReason specialCase specialCaseReviewed creditReference creditTaxPreviouslyAccounted creditTaxPreviouslyAccountedCents creditOriginalTaxCents creditOriginalGrossCents creditOriginalDate creditItcPreviouslyClaimedCents creditRevenueCents unclaimedCreditReductionCents settlementType settlementReason settlementReviewed signedGrossCents allocatedCents remainingCents".split(" ");
const adjustmentFields = "id line kind amountCents date reference reason evidenceReference reviewed eligibilityConfirmed originalPeriodEnd claimDeadline previouslyClaimed rebateForm applicationPrepared originalGrossCents originalTaxCents affectedGrossCents".split(" ");
function ledger(fields, records) {
  const header = field => field.endsWith("Cents") ? field.slice(0, -5) : field;
  const rows = records.map(record => Object.fromEntries(fields.map(field => [header(field), field.endsWith("Cents") && record[field] !== undefined ? money(record[field]) : record[field]])));
  return csvRows(fields.map(header), rows, fields.filter(field => field.endsWith("Cents") || field.endsWith("Bps")).map(header));
}
function evidenceCsv(bundle) {
  const { snapshot } = bundle, rows = [];
  for (const document of snapshot.documents) rows.push({ type: "uploaded_document", documentId: document.id, originalName: document.name, mime: document.mime, size: document.size, digest: document.digest, archivePath: documentPath(document), verified: true, createdAt: document.createdAt, actorId: document.actor?.id, actorName: document.actor?.displayName });
  const documents = new Map(snapshot.documents.map(document => [document.id, document]));
  for (const source of snapshot.file.entries) {
    const facts = { entryId: source.id, documentNumber: source.documentNumber, party: source.party, taxDate: source.taxDate, verified: source.evidenceVerified === true };
    if (source.evidenceId) {
      const document = documents.get(source.evidenceId);
      if (!document) fail("GST source evidence document is absent from its selected snapshot.");
      rows.push({ ...facts, type: "source_document", documentId: document.id, digest: document.digest, archivePath: documentPath(document) });
    }
    if (source.evidenceReference) rows.push({ ...facts, type: "retained_original", evidenceReference: source.evidenceReference });
  }
  for (const adjustment of snapshot.file.adjustments) if (adjustment.evidenceReference) rows.push({ type: "adjustment_reference", adjustmentId: adjustment.id, documentNumber: adjustment.reference, taxDate: adjustment.date, evidenceReference: adjustment.evidenceReference, verified: adjustment.reviewed === true && adjustment.eligibilityConfirmed === true });
  return csvRows(["type", "entryId", "adjustmentId", "documentId", "documentNumber", "party", "taxDate", "evidenceReference", "verified", "originalName", "mime", "size", "digest", "archivePath", "createdAt", "actorId", "actorName"], rows, ["size"]);
}

const crcTable = Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ value >>> 1 : value >>> 1;
  return value >>> 0;
});
function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) crc = crcTable[(crc ^ byte) & 255] ^ crc >>> 8;
  return (crc ^ 0xffffffff) >>> 0;
}
function zip(entries) {
  let length = 22;
  const names = new Set();
  for (const entry of entries) {
    if (names.has(entry.name) || !/^(?:[a-z-]+\.(?:json|html|csv)|documents\/[A-Za-z0-9_-]{1,100}\.(?:pdf|jpg|png))$/.test(entry.name)) fail("GST archive entry path is invalid or duplicated.");
    names.add(entry.name);
    entry.nameBytes = Buffer.from(entry.name, "utf8");
    length += 30 + 46 + entry.nameBytes.length * 2 + entry.data.length;
    if (length > MAX_PACKAGE_BYTES) capacity();
  }
  if (entries.length > 65535) capacity();
  const body = Buffer.alloc(length); let offset = 0;
  for (const entry of entries) {
    entry.offset = offset; entry.crc = crc32(entry.data);
    body.writeUInt32LE(0x04034b50, offset); body.writeUInt16LE(20, offset + 4); body.writeUInt16LE(0x0800, offset + 6);
    body.writeUInt16LE(33, offset + 12); body.writeUInt32LE(entry.crc, offset + 14);
    body.writeUInt32LE(entry.data.length, offset + 18); body.writeUInt32LE(entry.data.length, offset + 22); body.writeUInt16LE(entry.nameBytes.length, offset + 26);
    offset += 30; offset += entry.nameBytes.copy(body, offset); offset += entry.data.copy(body, offset);
  }
  const centralOffset = offset;
  for (const entry of entries) {
    body.writeUInt32LE(0x02014b50, offset); body.writeUInt16LE(20, offset + 4); body.writeUInt16LE(20, offset + 6); body.writeUInt16LE(0x0800, offset + 8);
    body.writeUInt16LE(33, offset + 14); body.writeUInt32LE(entry.crc, offset + 16);
    body.writeUInt32LE(entry.data.length, offset + 20); body.writeUInt32LE(entry.data.length, offset + 24); body.writeUInt16LE(entry.nameBytes.length, offset + 28); body.writeUInt32LE(entry.offset, offset + 42);
    offset += 46; offset += entry.nameBytes.copy(body, offset);
  }
  const centralLength = offset - centralOffset;
  body.writeUInt32LE(0x06054b50, offset); body.writeUInt16LE(entries.length, offset + 8); body.writeUInt16LE(entries.length, offset + 10); body.writeUInt32LE(centralLength, offset + 12); body.writeUInt32LE(centralOffset, offset + 16);
  return body;
}
function portable(bundle) {
  const { snapshot } = bundle, { file, reconciliation } = snapshot, entries = []; let projected = 22;
  const add = (name, value) => {
    projected += 76 + Buffer.byteLength(name) * 2 + (Buffer.isBuffer(value) ? value.length : Buffer.byteLength(value, "utf8"));
    if (projected > MAX_PACKAGE_BYTES) capacity();
    entries.push({ name, data: Buffer.isBuffer(value) ? value : Buffer.from(value, "utf8") });
  };
  add("snapshot.json", bundle.snapshotJson);
  add("approval.json", JSON.stringify(bundle.approval));
  add("worksheet.html", html(bundle));
  add("return-lines.csv", worksheetCsv(bundle));
  const settlement = new Map(reconciliation.entries.map(entry => [entry.id, entry]));
  add("entries.csv", ledger(entryFields, file.entries.map(entry => {
    const result = settlement.get(entry.id);
    return { ...entry, signedGrossCents: result?.signedGrossCents ?? null, allocatedCents: result?.allocatedCents ?? null, remainingCents: result?.remainingCents ?? null };
  })));
  add("adjustments.csv", ledger(adjustmentFields, file.adjustments));
  add("accounts.csv", ledger("id name type periodStart periodEnd openingCents closingCents movementCents expectedClosingCents varianceCents".split(" "), reconciliation.accounts));
  add("bank-rows.csv", ledger("id accountId date reference description amountCents classification reason reviewed allocatedCents remainingCents".split(" "), reconciliation.bankRows));
  add("match-allocations.csv", ledger(["bankRowId", "entryId", "amountCents"], file.matches.flatMap(match => match.allocations.map(allocation => ({ bankRowId: match.bankRowId, ...allocation })))));
  add("evidence-index.csv", evidenceCsv(bundle));
  if (file.intakeDocuments) add("intake-index.csv", csvRows(["documentId", "path", "parentPath", "digest", "decision", "reason", "entryIds", "bankRowIds"], file.intakeDocuments.flatMap(document => document.aliases.map(alias => ({ documentId: document.id, path: alias.path, parentPath: alias.parentPath, digest: document.digest, decision: document.decision, reason: document.reason, entryIds: document.entryIds.join("; "), bankRowIds: document.bankRowIds.join("; ") })))));
  add("audit-provenance.json", JSON.stringify({ fileId: file.id, revision: file.revision, status: file.status, asOfDate: snapshot.asOfDate, rulesVersion: snapshot.calculation.rulesVersion, approvedAt: snapshot.approvedAt, approvedBy: snapshot.approvedBy, approval: bundle.approval, attestations: file.attestations, events: file.events }));
  for (const document of bundle.documents) add(documentPath(document), document.data);
  return zip(entries);
}

export function renderGstReport(bundle, format) {
  if (!["html", "csv", "json", "zip"].includes(format)) fail("GST report format must be html, csv, json or zip.", "GST_VALIDATION", 400);
  const snapshot = checkedBundle(bundle, format);
  const body = format === "zip" ? portable(bundle) : Buffer.from(format === "json" ? bundle.snapshotJson : format === "html" ? html(bundle) : worksheetCsv(bundle), "utf8");
  const mime = { html: "text/html; charset=utf-8", csv: "text/csv; charset=utf-8", json: "application/json; charset=utf-8", zip: "application/zip" }[format];
  return { body, mime, filename: `gst-${snapshot.file.id}-r${snapshot.file.revision}-${bundle.approval ? opaque(bundle.approval.id, "approval ID") : "draft"}.${format}` };
}
