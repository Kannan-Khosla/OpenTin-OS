import { randomUUID } from "node:crypto";

export const GST_INTAKE_LIMITS = Object.freeze({ documents: 2000, aliases: 10000, textBytes: 256 * 1024, outputBytes: 32 * 1024 * 1024, cells: 100000 });
const sourceFields = ["path", "name", "mime", "size", "digest", "kind", "text", "tables", "warnings", "pages", "parentPath"];
const storedFields = [...sourceFields, "id", "aliases", "decision", "reason", "reviewed", "entryIds", "bankRowIds", "importedAt", "actor", "review"];
const decisions = ["pending", "included", "supporting", "excluded", "duplicate"];
const kinds = ["text", "csv", "qif", "spreadsheet", "archive", "pdf", "image", "unsupported"];
export function intakeFail(message, status = 400) { throw Object.assign(new Error(message), { status, code: "GST_VALIDATION" }); }
export function intakeFields(value, allowed, label = "intake") {
  if (!value || typeof value !== "object" || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) intakeFail(`${label} must be an object.`);
  if (Object.keys(value).some(key => !allowed.includes(key))) intakeFail(`Unknown ${label} field.`);
}
export function intakeId(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(value)) intakeFail("Invalid intake identifier.");
  return value;
}
function text(value, maximum, label, required = false) {
  if (typeof value !== "string" || value.includes("\0") || Buffer.byteLength(value, "utf8") > maximum || (required && !value.trim())) intakeFail(`Invalid intake ${label}.`);
  return value;
}
export function intakePath(value) {
  text(value, 4000, "relative path", true);
  if (value.includes("\\") || value.startsWith("/") || /^[A-Za-z]:/.test(value) || value.split("/").some(part => !part || part === "." || part === "..") || /[\u0000-\u001f\u007f]/.test(value)) intakeFail("Invalid intake relative path.");
  return value;
}
function list(value, maximum, label) {
  if (!Array.isArray(value)) intakeFail(`Intake ${label} must be an array.`);
  if (value.length > maximum) intakeFail(`Intake ${label} capacity exceeded.`, 409);
  return value;
}
function warnings(value) { return list(value, 1000, "warnings").map(item => text(item, 4000, "warning", true)); }
function positive(value, label, zero = false) { if (!Number.isSafeInteger(value) || value < (zero ? 0 : 1)) intakeFail(`Invalid intake ${label}.`); }
function document(value, budget, stored = false) {
  intakeFields(value, stored ? storedFields : sourceFields, "document");
  intakePath(value.path); text(value.name, 4000, "name", true);
  if (/[\\/\u0000-\u001f\u007f]/.test(value.name)) intakeFail("Invalid intake name.");
  text(value.mime, 200, "MIME", true);
  if (!/^[\w.+-]+\/[\w.+-]+$/.test(value.mime)) intakeFail("Invalid intake MIME.");
  positive(value.size, "size", true);
  if (value.size > 512 * 1024 * 1024) intakeFail("Intake source capacity exceeded.", 409);
  if (!kinds.includes(value.kind)) intakeFail("Invalid intake kind.");
  text(value.text, GST_INTAKE_LIMITS.textBytes, "text"); warnings(value.warnings);
  if (value.digest === null) {
    if (value.kind !== "unsupported" || !value.warnings.some(message => /fail|unreadable|corrupt/i.test(message))) intakeFail("Unreadable intake requires an explicit failure warning.");
  } else if (typeof value.digest !== "string" || !/^[a-f0-9]{64}$/.test(value.digest)) intakeFail("Invalid intake SHA-256 digest.");
  if (Object.hasOwn(value, "parentPath")) intakePath(value.parentPath);
  for (const table of list(value.tables, 2000, "tables")) {
    intakeFields(table, ["name", "rows"], "table"); text(table.name, 4000, "table name", true);
    let last = 0;
    for (const row of list(table.rows, 10000, "table rows")) {
      intakeFields(row, ["number", "values", "formulas"], "table row"); positive(row.number, "row number");
      if (row.number <= last) intakeFail("Intake row numbers must be increasing."); last = row.number;
      list(row.values, GST_INTAKE_LIMITS.cells, "cells"); budget.cells += row.values.length;
      if (budget.cells > GST_INTAKE_LIMITS.cells) intakeFail("Intake cell capacity exceeded.", 409);
      for (const value of row.values) if (value !== null) text(value, GST_INTAKE_LIMITS.textBytes, "cell");
      const indices = new Set();
      for (const index of list(row.formulas, row.values.length, "formula columns")) {
        if (!Number.isSafeInteger(index) || index < 0 || index >= row.values.length || indices.has(index)) intakeFail("Invalid intake formula column.");
        indices.add(index);
      }
    }
  }
  let pageNumber = 0;
  if (Object.hasOwn(value, "pages")) for (const page of list(value.pages, 100, "pages")) {
    intakeFields(page, ["number", "text", "method", "warnings"], "page"); positive(page.number, "page number");
    if (page.number <= pageNumber || !["text", "ocr", "none"].includes(page.method)) intakeFail("Invalid intake page.");
    pageNumber = page.number; text(page.text, GST_INTAKE_LIMITS.textBytes, "page text"); warnings(page.warnings);
  }
  if (stored) {
    intakeId(value.id);
    if (!decisions.includes(value.decision) || typeof value.reviewed !== "boolean") intakeFail("Invalid intake review decision.");
    text(value.reason, 4000, "review reason");
    if (value.decision === "pending" ? value.reviewed || value.review : value.reviewed !== true || !value.review || !value.reason.trim()) intakeFail("Intake decisions require an attributed explicit operator review.");
    for (const key of ["entryIds", "bankRowIds"]) ids(value[key]);
    for (const alias of list(value.aliases, GST_INTAKE_LIMITS.aliases, "aliases")) {
      intakeFields(alias, ["path", "name", "parentPath"], "alias"); intakePath(alias.path); text(alias.name, 4000, "alias name", true);
      if (Object.hasOwn(alias, "parentPath")) intakePath(alias.parentPath);
    }
    if (!value.aliases.some(alias => alias.path === value.path && alias.name === value.name && alias.parentPath === value.parentPath) ||
        new Set(value.aliases.map(alias => JSON.stringify([alias.path, alias.name, alias.parentPath]))).size !== value.aliases.length) intakeFail("Intake original alias provenance is missing or repeated.");
    for (const identity of [value.actor, ...(value.review ? [value.review.actor] : [])]) {
      intakeFields(identity, ["id", "displayName"], "actor"); intakeId(identity.id); text(identity.displayName, 4000, "actor name");
    }
    if (typeof value.importedAt !== "string" || !Number.isFinite(Date.parse(value.importedAt))) intakeFail("Invalid intake import time.");
    if (value.review) {
      intakeFields(value.review, ["actor", "at"], "review");
      if (typeof value.review.at !== "string" || !Number.isFinite(Date.parse(value.review.at))) intakeFail("Invalid intake review time.");
    }
  }
  return value;
}
function ids(value) {
  list(value, 20000, "record links"); value.forEach(intakeId);
  if (new Set(value).size !== value.length) intakeFail("Duplicate intake record links.");
  return value;
}
export function validateGstIntakeDocuments(documents, { stored = false } = {}) {
  const budget = { cells: 0 };
  list(documents, GST_INTAKE_LIMITS.documents, "documents").forEach(value => document(value, budget, stored));
  if (Buffer.byteLength(JSON.stringify(documents), "utf8") > GST_INTAKE_LIMITS.outputBytes) intakeFail("Intake extraction capacity exceeded (32 MiB).", 409);
  if (stored && (new Set(documents.map(item => item.id)).size !== documents.length || documents.reduce((total, item) => total + item.aliases.length, 0) > GST_INTAKE_LIMITS.aliases)) intakeFail("Intake identity or alias capacity exceeded.", 409);
  return documents;
}
export function appendGstIntake(file, documents, { actor, at }) {
  validateGstIntakeDocuments(documents);
  if (!documents.length) intakeFail("Intake extraction must account for its source.");
  const saved = file.intakeDocuments ||= [];
  for (const source of documents) {
    const alias = { path: source.path, name: source.name, ...(source.parentPath ? { parentPath: source.parentPath } : {}) };
    const repeated = source.digest && saved.find(item => item.digest === source.digest);
    if (repeated) {
      if (!repeated.aliases.some(item => item.path === alias.path && item.parentPath === alias.parentPath && item.name === alias.name)) repeated.aliases.push(alias);
      if (repeated.decision === "pending" || !repeated.reviewed) {
        const failedRetry = source.kind === "unsupported" || [...source.warnings, ...(source.pages || []).flatMap(page => page.warnings)].some(warning => /fail|timed?\s*out|timeout|could not|unreadable|unavailable|corrupt/i.test(warning)) || source.pages?.some(page => page.method === "none");
        const usableFacts = repeated.text.trim() || repeated.tables.some(table => table.rows.length) || repeated.pages?.some(page => page.text.trim());
        const retryFacts = source.text.trim() || source.tables.some(table => table.rows.length) || source.pages?.some(page => page.text.trim());
        if (usableFacts && (failedRetry || !retryFacts)) repeated.warnings = [...new Set([...repeated.warnings, ...source.warnings, ...(source.pages || []).flatMap(page => page.warnings)])];
        else {
          for (const key of ["mime", "kind", "text", "tables", "warnings"]) repeated[key] = structuredClone(source[key]);
          if (Object.hasOwn(source, "pages")) repeated.pages = structuredClone(source.pages);
          else delete repeated.pages;
        }
      }
    } else saved.push({ ...structuredClone(source), id: randomUUID(), aliases: [alias], decision: "pending", reason: "", reviewed: false, entryIds: [], bankRowIds: [], importedAt: at, actor });
  }
  validateGstIntakeDocuments(saved, { stored: true });
}
export function reviewGstIntake(file, body, { actor, at, entryIds, bankRowIds }) {
  intakeId(body.documentId);
  const document = (file.intakeDocuments || []).find(item => item.id === body.documentId);
  if (!document) intakeFail("Intake document not found in this GST file.", 404);
  if (!decisions.slice(1).includes(body.decision) || body.reviewed !== true) intakeFail("An explicit reviewed intake decision is required.");
  const reason = text(body.reason, 4000, "review reason", true).trim();
  ids(entryIds); ids(bankRowIds);
  if (["included", "duplicate"].includes(body.decision) && entryIds.length + bankRowIds.length === 0) intakeFail("Included or duplicate intake must link represented records in this GST file.");
  if (["supporting", "excluded"].includes(body.decision) && entryIds.length + bankRowIds.length > 0) intakeFail("Supporting or excluded intake cannot create financial records.");
  for (const [links, records] of [[entryIds, file.entries], [bankRowIds, file.bankRows]]) {
    const present = new Set(records.map(item => item.id));
    if (links.some(id => !present.has(id))) intakeFail("Linked intake record not found in this GST file.", 404);
  }
  Object.assign(document, { decision: body.decision, reason, reviewed: true, entryIds, bankRowIds, review: { actor, at } });
}
export function gstIntakeIssues(file) {
  const documents = file.intakeDocuments || [];
  validateGstIntakeDocuments(documents, { stored: true });
  const issues = [], entryIds = new Set((file.entries || []).map(item => item.id)), bankRowIds = new Set((file.bankRows || []).map(item => item.id));
  const add = (code, message, document) => issues.push({ code, message, documentId: document.id });
  const resolved = document => document.decision !== "pending" && document.reviewed === true && Boolean(document.reason?.trim()) &&
    (!["included", "duplicate"].includes(document.decision) || document.entryIds.length + document.bankRowIds.length > 0) &&
    document.entryIds.every(id => entryIds.has(id)) && document.bankRowIds.every(id => bankRowIds.has(id));
  for (const document of documents) {
    if (!resolved(document)) add(document.decision === "pending" || !document.reviewed ? "intake_pending" : "intake_link_missing", "Resolve intake review and verify every linked source or bank record.", document);
    if (document.kind === "archive") {
      const paths = new Set(document.aliases.map(alias => alias.path));
      const children = documents.filter(child => child.aliases.some(alias => paths.has(alias.parentPath)));
      if (children.some(child => !resolved(child))) add("intake_archive_unresolved", "Account for every archive member before approval.", document);
    }
  }
  return issues;
}
