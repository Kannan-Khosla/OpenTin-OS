import { createHash, randomUUID } from "node:crypto";
import { GST_RULES_VERSION, calculateGstReturn, normalizeGstEntry } from "./gst-calculations.mjs";
import { normalizeGstAccount, normalizeGstBankRow, normalizeGstMatch, reconcileGst } from "./gst-reconciliation.mjs";
import { previewGstCsv } from "./gst-csv.mjs";
import { appendGstIntake, reviewGstIntake } from "./gst-intake.mjs";
import { validateReceiptFile } from "./receipts.mjs";

const defaults = Object.freeze({ province: "AB", method: "regular", periodStart: "2025-01-01", periodEnd: "2025-12-31" });
const attestationKeys = ["recordsComplete", "taxTreatmentReviewed", "priorClaimsChecked", "adjustmentsReviewed", "bankAccountsComplete"];
const clearAttestations = () => Object.fromEntries(attestationKeys.map(key => [key, false]));
const hash = data => createHash("sha256").update(data).digest("hex");
const canonical = value => (value || "").trim().toLowerCase();
const dateFormatter = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Edmonton", year: "numeric", month: "2-digit", day: "2-digit" });
// Snapshot results repeat source records; cap their serialized payload separately from the 16 MiB current file.
const limits = { files: 50, approvals: 50, events: 10000, fileBytes: 16 * 1024 * 1024, snapshotBytes: 64 * 1024 * 1024, documents: 500, documentBytes: 32 * 1024 * 1024, entries: 10000, bankRows: 20000 };
const documentColumns = "id,file_id AS fileId,name,mime,size,digest,created_at AS createdAt,actor";
const approvalColumns = "id,file_id AS fileId,revision,source_revision AS sourceRevision,rules_version AS rulesVersion,digest,approved_at AS approvedAt,actor";

function fail(message, status = 400) { throw Object.assign(new Error(message), { status, code: "GST_VALIDATION" }); }
function fields(value, allowed, label = "request") {
  if (!value || typeof value !== "object" || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail(`${label} must be an object.`);
  for (const key of Object.keys(value)) if (!allowed.includes(key)) fail(`Unknown ${label} field: ${key}.`);
}
function identifier(value, label = "ID") {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(value)) fail(`${label} must be a valid opaque identifier.`);
  return value;
}
function revision(value) { if (!Number.isSafeInteger(value) || value <= 0) fail("revision must be a positive safe integer."); }
function actorIdentity(actor) { return { id: identifier(actor.id, "Actor ID"), displayName: typeof actor.displayName === "string" ? actor.displayName.slice(0, 4000) : actor.id }; }
function authorize(actor, ownerOnly = false) {
  if (!actor || actor.disabled || !(ownerOnly ? ["owner"] : ["owner", "bookkeeper"]).includes(actor.role)) fail("An enabled authorized account is required.", 403);
  return actorIdentity(actor);
}
function json(value, maximum, label) {
  const serialized = JSON.stringify(value);
  if (Buffer.byteLength(serialized, "utf8") > maximum) fail(`${label} capacity exceeded.`, 409);
  return serialized;
}
function metadata(row) { return { ...row, actor: JSON.parse(row.actor) }; }
function duplicateKey(kind, row) {
  return kind === "entries" ? canonical(row.party) && canonical(row.documentNumber) ? JSON.stringify([row.kind, canonical(row.party), canonical(row.documentNumber)]) : null : JSON.stringify([row.accountId, row.date, canonical(row.reference)]);
}
function unique(records, kind) {
  const seen = new Set();
  for (const row of records) {
    const key = duplicateKey(kind, row);
    if (key && seen.has(key)) fail(`Duplicate ${kind === "entries" ? "source kind/party/document number" : "account/date/reference statement movement"}.`, 409);
    if (key) seen.add(key);
  }
}

export async function initializeGst(db) {
  await db.transaction(async () => {
    await db.exec(`CREATE TABLE IF NOT EXISTS gst_files (
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL, status TEXT NOT NULL,
      gst_number TEXT NOT NULL, business_name TEXT NOT NULL, period_start TEXT NOT NULL, period_end TEXT NOT NULL,
      file_json TEXT NOT NULL, current_approval_id TEXT, restored_review_required INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS gst_files_coverage ON gst_files(gst_number,status,period_start,period_end);
    CREATE TABLE IF NOT EXISTS gst_documents (
      id TEXT PRIMARY KEY, file_id TEXT NOT NULL REFERENCES gst_files(id), name TEXT NOT NULL,
      mime TEXT NOT NULL, size INTEGER NOT NULL, digest TEXT NOT NULL,
      data ${db.dialect === "postgres" ? "BYTEA" : "BLOB"} NOT NULL, created_at TEXT NOT NULL, actor TEXT NOT NULL,
      UNIQUE(file_id,digest)
    );
    CREATE INDEX IF NOT EXISTS gst_documents_file ON gst_documents(file_id);
    CREATE TABLE IF NOT EXISTS gst_approvals (
      id TEXT PRIMARY KEY, file_id TEXT NOT NULL REFERENCES gst_files(id), revision INTEGER NOT NULL,
      source_revision INTEGER NOT NULL, rules_version TEXT NOT NULL, digest TEXT NOT NULL,
      snapshot_json TEXT NOT NULL, approved_at TEXT NOT NULL, actor TEXT NOT NULL,
      UNIQUE(file_id,revision)
    );
    CREATE INDEX IF NOT EXISTS gst_approvals_file ON gst_approvals(file_id);`);
  });
}

export async function createGst({ database: db, audit, clock = () => new Date() }) {
  if (typeof audit !== "function") throw new Error("GST storage requires an audit function.");
  await initializeGst(db);
  function time() {
    const now = clock();
    if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new Error("GST clock must return a valid Date.");
    return { at: now.toISOString(), asOfDate: dateFormatter.format(now) };
  }
  async function load(fileId) {
    identifier(fileId, "File ID");
    const row = await db.prepare("SELECT * FROM gst_files WHERE id=?").get(fileId);
    if (!row) fail("GST file not found.", 404);
    return { row, file: JSON.parse(row.file_json) };
  }
  async function documents(fileId) { return (await db.prepare(`SELECT ${documentColumns} FROM gst_documents WHERE file_id=? ORDER BY created_at,id`).all(fileId)).map(metadata); }
  async function approvals(fileId) { return (await db.prepare(`SELECT ${approvalColumns} FROM gst_approvals WHERE file_id=? ORDER BY revision,id`).all(fileId)).map(metadata); }
  async function approved(fileId, approvalId) {
    identifier(approvalId, "Approval ID");
    const row = await db.prepare(`SELECT ${approvalColumns},snapshot_json AS snapshotJson FROM gst_approvals WHERE id=? AND file_id=?`).get(approvalId, fileId);
    if (!row) fail("GST approval not found in this file.", 404);
    if (hash(row.snapshotJson) !== row.digest) fail("GST approval snapshot digest integrity check failed.", 409);
    const { snapshotJson, ...info } = row, snapshot = JSON.parse(snapshotJson);
    if (snapshot.file?.id !== fileId || snapshot.file?.revision !== row.revision || snapshot.file?.status !== "approved") fail("GST approval snapshot ownership or revision integrity check failed.", 409);
    return { snapshot, snapshotJson, approval: metadata(info) };
  }
  async function detail(loaded, currentTime = time()) {
    const { row, file } = loaded;
    const frozen = file.status === "approved" ? await approved(file.id, row.current_approval_id) : null;
    return { file, calculation: frozen ? frozen.snapshot.calculation : calculateGstReturn(file, { asOfDate: currentTime.asOfDate }), reconciliation: frozen ? frozen.snapshot.reconciliation : reconcileGst(file), documents: await documents(file.id), approvals: await approvals(file.id), asOfDate: frozen ? frozen.snapshot.asOfDate : currentTime.asOfDate, restoredReviewRequired: Boolean(row.restored_review_required), ...(frozen ? { currentApprovalId: row.current_approval_id } : {}) };
  }
  function validateFile(file, currentTime) {
    for (const key of ["entries", "bankRows", "events"]) if (file[key].length > limits[key]) fail(`GST ${key} capacity exceeded (${limits[key]}).`, 409);
    unique(file.entries, "entries"); unique(file.bankRows, "bank");
    calculateGstReturn(file, { asOfDate: currentTime.asOfDate });
    return json(file, limits.fileBytes, "GST file (16 MiB)");
  }
  async function checkEvidence(file) {
    const ids = new Set((await documents(file.id)).map(document => document.id));
    for (const entry of file.entries) if (entry.evidenceId && !ids.has(entry.evidenceId)) fail("Evidence document does not belong to this GST file.", 404);
  }
  async function checkedDocument(fileId, document) {
    const row = await db.prepare(`SELECT ${documentColumns},data FROM gst_documents WHERE file_id=? AND id=?`).get(fileId, document.id);
    if (!row) fail("Evidence document not found in this GST file.", 404);
    const data = Buffer.from(row.data), { data: ignored, ...stored } = row;
    if (data.length !== document.size || hash(data) !== document.digest || JSON.stringify(metadata(stored)) !== JSON.stringify(document)) fail("GST evidence digest or metadata integrity check failed.", 409);
    return { ...document, data };
  }
  async function checkedDocuments(fileId, list) {
    if (list.length > limits.documents || list.reduce((n, doc) => n + doc.size, 0) > limits.documentBytes) fail("GST evidence capacity exceeded (500 files / 32 MiB).", 409);
    const result = [];
    for (const document of list) result.push(await checkedDocument(fileId, document));
    return result;
  }
  async function persist(loaded, action, facts, actor, currentTime) {
    const { row, file } = loaded;
    file.revision++; file.updatedAt = currentTime.at;
    file.events.push({ action, actor: actorIdentity(actor), at: currentTime.at, revision: file.revision, ...facts });
    await checkEvidence(file);
    const fileJson = validateFile(file, currentTime);
    const update = await db.prepare("UPDATE gst_files SET revision=?,status=?,gst_number=?,business_name=?,period_start=?,period_end=?,file_json=?,current_approval_id=?,restored_review_required=?,updated_at=? WHERE id=? AND revision=?").run(file.revision, file.status, file.profile.gstNumber || "", file.profile.businessName || "", file.profile.periodStart || "", file.profile.periodEnd || "", fileJson, row.current_approval_id || null, row.restored_review_required, file.updatedAt, file.id, row.revision);
    if (update.changes !== 1) fail("GST file revision changed; reload before saving.", 409);
    await audit(action, { fileId: file.id, revision: file.revision, ...facts }, actor);
  }
  function checkCurrent(loaded, requested, allowApproved = false) {
    if (loaded.file.revision !== requested) fail("GST file revision changed; reload before saving.", 409);
    if (!allowApproved && loaded.file.status !== "draft") fail("Reopen the approved GST file before editing.", 409);
  }
  async function mutate(fileId, body, actor, allowed, action, operation, options = {}) {
    authorize(actor, options.ownerOnly); fields(body, ["revision", ...allowed]); revision(body.revision); identifier(fileId, "File ID");
    return db.transaction(async () => {
      const loaded = await load(fileId), currentTime = time();
      if (options.repeat && await options.repeat(loaded)) return detail(loaded, currentTime);
      checkCurrent(loaded, body.revision, options.allowApproved);
      loaded.file.attestations = clearAttestations();
      const facts = await operation(loaded, currentTime);
      if (facts === null) return detail(await load(fileId), currentTime);
      await persist(loaded, action, facts || {}, actor, currentTime);
      return detail(loaded, currentTime);
    });
  }
  function upsert(file, key, value) {
    if (Object.hasOwn(value, "id")) {
      identifier(value.id, "Item ID");
      const index = file[key].findIndex(record => record.id === value.id);
      if (index < 0) fail("Item not found in this GST file.", 404);
      file[key][index] = value;
    } else { value.id = randomUUID(); file[key].push(value); }
    return value.id;
  }
  function removeAllocations(file, predicate) {
    let count = 0;
    file.matches = file.matches.flatMap(match => {
      const allocations = match.allocations.filter(allocation => { if (predicate(match, allocation)) { count++; return false; } return true; });
      return allocations.length ? [{ ...match, allocations }] : [];
    });
    return count;
  }
  async function state() {
    return db.transaction(async () => ({ files: (await db.prepare("SELECT id,business_name AS businessName,period_start AS periodStart,period_end AS periodEnd,status,revision,updated_at AS updatedAt FROM gst_files ORDER BY updated_at DESC,id").all()).map(row => ({ ...row })), defaults: { ...defaults }, rulesVersion: GST_RULES_VERSION }));
  }
  async function create(body, actor) {
    authorize(actor); fields(body, ["profile"]);
    return db.transaction(async () => {
      if (Number((await db.prepare("SELECT COUNT(*) AS count FROM gst_files").get()).count) >= limits.files) fail("GST historical file capacity exceeded (50).", 409);
      const currentTime = time(), file = { id: randomUUID(), revision: 1, status: "draft", profile: { ...defaults, currency: "CAD" }, entries: [], accounts: [], bankRows: [], matches: [], adjustments: [], attestations: clearAttestations(), events: [], createdAt: currentTime.at, updatedAt: currentTime.at };
      fields(body.profile, ["businessName", "gstNumber", "province", "method", "currency", "periodStart", "periodEnd", "reportingFrequency", "periodConfirmed", "registrationDate", "intendedFilingDate", "originalReturnConfirmed", "ordinaryBusinessConfirmed"], "profile");
      file.profile = normalizedProfile({ ...file.profile, ...body.profile });
      file.events.push({ action: "gst.file.create", actor: actorIdentity(actor), at: currentTime.at, revision: 1 });
      const fileJson = validateFile(file, currentTime);
      await db.prepare("INSERT INTO gst_files(id,revision,status,gst_number,business_name,period_start,period_end,file_json,current_approval_id,restored_review_required,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(file.id, 1, "draft", file.profile.gstNumber || "", file.profile.businessName || "", file.profile.periodStart || "", file.profile.periodEnd || "", fileJson, null, 0, file.createdAt, file.updatedAt);
      await audit("gst.file.create", { fileId: file.id, revision: 1 }, actor);
      return detail({ file, row: { revision: 1, current_approval_id: null, restored_review_required: 0 } }, currentTime);
    });
  }
  function normalizedProfile(profile) {
    return Object.fromEntries(Object.entries(profile)
      .filter(([, value]) => typeof value !== "string" || value.trim() !== "")
      .map(([key, value]) => [key, typeof value === "string" ? key === "gstNumber" ? value.replaceAll(/\s/g, "").toUpperCase() : value.trim() : value]));
  }
  function saveProfile(fileId, body, actor) {
    return mutate(fileId, body, actor, ["profile"], "gst.profile.save", ({ file }) => {
      fields(body.profile, ["businessName", "gstNumber", "province", "method", "currency", "periodStart", "periodEnd", "reportingFrequency", "periodConfirmed", "registrationDate", "intendedFilingDate", "originalReturnConfirmed", "ordinaryBusinessConfirmed"], "profile");
      file.profile = normalizedProfile({ ...file.profile, ...body.profile });
      return {};
    });
  }
  function saveEntry(fileId, body, actor) { return mutate(fileId, body, actor, ["entry"], "gst.entry.save", ({ file }) => ({ entryId: upsert(file, "entries", normalizeGstEntry(body.entry)) })); }
  function saveAccount(fileId, body, actor) {
    return mutate(fileId, body, actor, ["account"], "gst.account.save", ({ file }) => {
      const value = normalizeGstAccount(body.account);
      if (file.accounts.some(item => item.name === value.name && item.id !== value.id)) fail("Account names must be unique.", 409);
      return { accountId: upsert(file, "accounts", value) };
    });
  }
  function saveBankRow(fileId, body, actor) {
    return mutate(fileId, body, actor, ["row"], "gst.bank-row.save", ({ file }) => {
      const value = normalizeGstBankRow(body.row);
      if (!file.accounts.some(item => item.id === value.accountId)) fail("Statement account not found in this GST file.", 404);
      return { bankRowId: upsert(file, "bankRows", value) };
    });
  }
  function saveMatch(fileId, body, actor) {
    return mutate(fileId, body, actor, ["match"], "gst.match.save", ({ file }) => {
      const match = normalizeGstMatch(body.match);
      if (!file.bankRows.some(row => row.id === match.bankRowId) || match.allocations.some(allocation => !file.entries.some(entry => entry.id === allocation.entryId))) fail("Match source or bank movement not found in this GST file.", 404);
      file.matches = file.matches.filter(item => item.bankRowId !== match.bankRowId);
      if (match.allocations.length) file.matches.push(match);
      const affectedSources = new Set(match.allocations.map(allocation => allocation.entryId));
      const invalid = reconcileGst(file).issues.find(issue => (issue.bankRowId === match.bankRowId || affectedSources.has(issue.entryId)) && ["duplicate_allocation", "allocation_direction_mismatch", "bank_allocation_direction_mismatch", "bank_overallocated", "source_overallocated"].includes(issue.code));
      if (invalid) fail(invalid.message, 409);
      return { bankRowId: match.bankRowId, allocationCount: match.allocations.length };
    });
  }
  function saveAdjustment(fileId, body, actor) {
    return mutate(fileId, body, actor, ["adjustment"], "gst.adjustment.save", ({ file }) => {
      fields(body.adjustment, ["id", "line", "kind", "amountCents", "date", "reference", "reason", "evidenceReference", "reviewed", "eligibilityConfirmed", "originalPeriodEnd", "claimDeadline", "previouslyClaimed", "rebateForm", "applicationPrepared", "originalGrossCents", "originalTaxCents", "affectedGrossCents"], "adjustment");
      if (Object.hasOwn(body.adjustment, "id")) identifier(body.adjustment.id, "Adjustment ID");
      const value = Object.fromEntries(Object.entries(body.adjustment).map(([key, item]) => [key, typeof item === "string" ? item.trim() : item]));
      return { adjustmentId: upsert(file, "adjustments", value) };
    });
  }
  function saveAttestations(fileId, body, actor) {
    return mutate(fileId, body, actor, ["attestations"], "gst.attestations.save", ({ file }) => {
      fields(body.attestations, attestationKeys, "attestations");
      for (const [key, value] of Object.entries(body.attestations)) { if (typeof value !== "boolean") fail(`${key} must be boolean.`); file.attestations[key] = value; }
      return {};
    });
  }
  function deleteItem(key, label) {
    return async (fileId, itemId, body, actor) => {
      identifier(itemId, "Item ID");
      return mutate(fileId, body, actor, [], `gst.${label}.delete`, ({ file }) => {
        if (!file[key].some(item => item.id === itemId)) fail("Item not found in this GST file.", 404);
        if (key === "accounts" && file.bankRows.some(row => row.accountId === itemId)) fail("Delete the account's statement rows before deleting its account.", 409);
        file[key] = file[key].filter(item => item.id !== itemId);
        const removedAllocations = key === "entries" ? removeAllocations(file, (match, allocation) => allocation.entryId === itemId) : key === "bankRows" ? removeAllocations(file, match => match.bankRowId === itemId) : 0;
        return { itemId, removedAllocations };
      });
    };
  }
  async function importPreview(fileId, body, actor) {
    authorize(actor); fields(body, ["revision", "kind", "csv"]); revision(body.revision);
    return db.transaction(async () => { const loaded = await load(fileId); checkCurrent(loaded, body.revision); return previewGstCsv({ kind: body.kind, csv: body.csv, file: loaded.file }); });
  }
  async function importCommit(fileId, body, actor) {
    fields(body, ["revision", "kind", "csv", "digest"]);
    if (!["entries", "bank"].includes(body.kind) || typeof body.csv !== "string" || Buffer.byteLength(body.csv, "utf8") > 3 * 1024 * 1024 || typeof body.digest !== "string" || !/^[a-f0-9]{64}$/.test(body.digest) || hash(`${body.kind}\0${body.csv}`) !== body.digest) fail("CSV kind, size or content digest is invalid.");
    return mutate(fileId, body, actor, ["kind", "csv", "digest"], "gst.import.commit", ({ file }) => {
      const preview = previewGstCsv({ kind: body.kind, csv: body.csv, file });
      if (preview.errors.length || preview.duplicates.length) fail("CSV has errors or duplicates; correct the entire batch before commit.");
      file[body.kind === "entries" ? "entries" : "bankRows"].push(...preview.rows.map(row => ({ ...row, id: randomUUID() })));
      return { kind: body.kind, digest: body.digest, rowCount: preview.rows.length };
    }, { repeat: ({ file }) => file.events.some(event => event.action === "gst.import.commit" && event.kind === body.kind && event.digest === body.digest) });
  }
  function saveDocument(fileId, body, actor) {
    return mutate(fileId, body, actor, ["name", "mime", "base64"], "gst.document.save", async ({ file }, currentTime) => {
      const checked = validateReceiptFile({ name: body.name, mime: body.mime, base64: body.base64 });
      const list = await documents(file.id);
      if (list.some(document => document.digest === checked.digest)) return null;
      if (list.length >= limits.documents || list.reduce((total, document) => total + document.size, 0) + checked.size > limits.documentBytes) fail("GST evidence capacity exceeded (500 files / 32 MiB).", 409);
      const documentId = randomUUID();
      await db.prepare("INSERT INTO gst_documents(id,file_id,name,mime,size,digest,data,created_at,actor) VALUES(?,?,?,?,?,?,?,?,?)").run(documentId, file.id, checked.name, checked.mime, checked.size, checked.digest, checked.data, currentTime.at, JSON.stringify(actorIdentity(actor)));
      return { documentId, digest: checked.digest };
    });
  }
  function commitIntake(fileId, body, actor) {
    identifier(body?.uploadId, "Upload ID");
    return mutate(fileId, body, actor, ["uploadId", "documents"], "gst.intake.commit", ({ file }, currentTime) => {
      appendGstIntake(file, body.documents, { actor: actorIdentity(actor), at: currentTime.at });
      return { uploadId: body.uploadId, documentCount: body.documents.length };
    }, { repeat: ({ file }) => file.events.some(event => event.action === "gst.intake.commit" && event.uploadId === body.uploadId) });
  }
  function reviewIntake(fileId, body, actor) {
    return mutate(fileId, body, actor, ["documentId", "decision", "reason", "entries", "bankRows", "entryIds", "bankRowIds", "reviewed"], "gst.intake.review", ({ file }, currentTime) => {
      for (const key of ["entries", "bankRows", "entryIds", "bankRowIds"]) if (Object.hasOwn(body, key) && (!Array.isArray(body[key]) || body[key].length > 10000)) fail("Intake review batch capacity or shape is invalid.");
      if (body.decision !== "included" && ((body.entries?.length || 0) + (body.bankRows?.length || 0))) fail("Only included review can create financial records.");
      const entries = (body.entries || []).map(normalizeGstEntry), bankRows = (body.bankRows || []).map(normalizeGstBankRow);
      if ([...entries, ...bankRows].some(value => Object.hasOwn(value, "id"))) fail("New intake records must not supply IDs; link existing records explicitly.");
      if (bankRows.some(value => !file.accounts.some(account => account.id === value.accountId))) fail("Statement account not found in this GST file.", 404);
      const entryIds = [...(body.entryIds || []), ...entries.map(value => upsert(file, "entries", value))];
      const bankRowIds = [...(body.bankRowIds || []), ...bankRows.map(value => upsert(file, "bankRows", value))];
      reviewGstIntake(file, body, { actor: actorIdentity(actor), at: currentTime.at, entryIds, bankRowIds });
      return { documentId: body.documentId, decision: body.decision, entryCount: entryIds.length, bankRowCount: bankRowIds.length };
    });
  }
  async function snapshot(file, currentTime, approvedAt = null, approvedBy = null) {
    const list = await documents(file.id); await checkEvidence(file); await checkedDocuments(file.id, list);
    return { file, calculation: calculateGstReturn(file, { asOfDate: currentTime.asOfDate }), reconciliation: reconcileGst(file), documents: list, asOfDate: currentTime.asOfDate, approvedAt, approvedBy };
  }
  function approve(fileId, body, actor) {
    return mutate(fileId, body, actor, [], "gst.file.approve", async (loaded, currentTime) => {
      const { file, row } = loaded;
      if (row.restored_review_required) fail("Explicitly reopen and review the restored GST file before approving.", 409);
      if ((await approvals(file.id)).length >= limits.approvals) fail("GST approval capacity exceeded (50).", 409);
      // Attestations are the explicitly reviewed draft facts; approval does not revoke them.
      file.attestations = JSON.parse(row.file_json).attestations;
      const prepared = await snapshot(file, currentTime, currentTime.at, actorIdentity(actor));
      if (prepared.calculation.issues.length || prepared.reconciliation.issues.length) fail("Resolve all GST calculation, reconciliation, evidence and review issues before approval.", 409);
      const overlap = await db.prepare("SELECT id FROM gst_files WHERE id<>? AND gst_number=? AND status='approved' AND period_start<=? AND period_end>=?").get(file.id, file.profile.gstNumber, file.profile.periodEnd, file.profile.periodStart);
      if (overlap) fail("Another current approved GST file overlaps this account and period.", 409);
      const approvalId = randomUUID(), sourceRevision = file.revision;
      file.status = "approved"; row.current_approval_id = approvalId;
      // Persist the post-approval file first, then freeze that exact revision including its event.
      await persist(loaded, "gst.file.approve", { approvalId }, actor, currentTime);
      const frozen = { ...prepared, file }, snapshotJson = json(frozen, limits.snapshotBytes, "GST approval snapshot (64 MiB)");
      await db.prepare("INSERT INTO gst_approvals(id,file_id,revision,source_revision,rules_version,digest,snapshot_json,approved_at,actor) VALUES(?,?,?,?,?,?,?,?,?)").run(approvalId, file.id, file.revision, sourceRevision, GST_RULES_VERSION, hash(snapshotJson), snapshotJson, currentTime.at, JSON.stringify(actorIdentity(actor)));
      return null;
    }, { ownerOnly: true });
  }
  function reopen(fileId, body, actor) {
    return mutate(fileId, body, actor, ["reason"], "gst.file.reopen", ({ file, row }) => {
      if (typeof body.reason !== "string" || !body.reason.trim() || body.reason.length > 4000 || body.reason.includes("\0")) fail("A reopen review reason of 1 to 4000 characters is required.");
      if (file.status !== "approved" && !row.restored_review_required) fail("Only approved or restored GST files can be reopened.", 409);
      file.status = "draft"; row.current_approval_id = null; row.restored_review_required = 0;
      return { reason: body.reason.trim() };
    }, { ownerOnly: true, allowApproved: true });
  }
  function get(fileId) { return db.transaction(async () => detail(await load(fileId))); }
  function calculate(fileId) { return db.transaction(async () => calculateGstReturn((await load(fileId)).file, { asOfDate: time().asOfDate })); }
  async function getDocument(fileId, documentId) {
    identifier(documentId, "Document ID");
    return db.transaction(async () => {
      await load(fileId); const document = (await documents(fileId)).find(item => item.id === documentId);
      if (!document) fail("Evidence document not found in this GST file.", 404);
      return checkedDocument(fileId, document);
    });
  }
  function approvedSnapshot(fileId, approvalId) { return db.transaction(async () => { await load(fileId); return approved(fileId, approvalId); }); }
  async function exportFiles(fileId, options = {}) {
    fields(options, ["approvalId"]);
    if (Object.hasOwn(options, "approvalId")) identifier(options.approvalId, "Approval ID");
    return db.transaction(async () => {
      const loaded = await load(fileId), approvalId = options.approvalId || (loaded.file.status === "approved" ? loaded.row.current_approval_id : null);
      const frozen = approvalId ? await approved(fileId, approvalId) : null;
      const value = frozen?.snapshot || await snapshot(loaded.file, time());
      return { snapshot: value, snapshotJson: frozen?.snapshotJson || json(value, limits.snapshotBytes, "GST draft snapshot (64 MiB)"), documents: await checkedDocuments(fileId, value.documents), approval: frozen?.approval || null };
    });
  }
  return { state, get, create, commitIntake, reviewIntake, saveProfile, saveEntry, importPreview, importCommit, saveAccount, saveBankRow, saveMatch, saveAdjustment, saveAttestations, saveDocument, approve, reopen, deleteEntry: deleteItem("entries", "entry"), deleteAccount: deleteItem("accounts", "account"), deleteBankRow: deleteItem("bankRows", "bank-row"), deleteAdjustment: deleteItem("adjustments", "adjustment"), getDocument, calculate, approvedSnapshot, exportFiles };
}
