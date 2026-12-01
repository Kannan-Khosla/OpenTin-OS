import { normalizeGstEntry } from "./gst-calculations.mjs";

const MAX = BigInt(Number.MAX_SAFE_INTEGER);
const ACCOUNT_FIELDS = new Set(["id", "name", "type", "periodStart", "periodEnd", "openingCents", "closingCents"]);
const BANK_FIELDS = new Set(["id", "accountId", "date", "reference", "description", "amountCents", "classification", "reason", "reviewed"]);
const MATCH_FIELDS = new Set(["bankRowId", "allocations"]);
const ALLOCATION_FIELDS = new Set(["entryId", "amountCents"]);
const absolute = value => value < 0n ? -value : value;
const canonical = value => (value || "").trim().toLowerCase();
const sourceSign = kind => ["sale", "other_revenue", "purchase_credit"].includes(kind) ? 1n : -1n;

function invalid(message) { throw Object.assign(new Error(message), { status: 400, code: "GST_VALIDATION" }); }
function object(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) invalid(`${label} must be an object.`);
}
function fields(input, allowed, label) {
  object(input, label);
  for (const key of Object.keys(input)) if (!allowed.has(key)) invalid(`Unknown ${label} field: ${key}.`);
}
function identifier(value, label) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(value)) invalid(`${label} must be an opaque identifier of 1 to 100 letters, digits, underscores or hyphens.`);
  return value;
}
function text(value, label, required = false) {
  if (typeof value !== "string" || value.length > 4000 || value.includes("\0") || (required && !value.trim())) invalid(`${label} must be ${required ? "nonempty " : ""}text of at most 4000 characters.`);
  return value.trim();
}
function date(value, label) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(`${value}T00:00:00Z`)) || new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value) invalid(`${label} must be a valid YYYY-MM-DD date.`);
  return value;
}
function cents(value, label) {
  if (!Number.isSafeInteger(value)) invalid(`${label} must be signed safe integer cents.`);
  return value;
}

export function normalizeGstAccount(input) {
  fields(input, ACCOUNT_FIELDS, "account");
  const result = { name: text(input.name, "name", true), type: input.type, periodStart: date(input.periodStart, "periodStart"), periodEnd: date(input.periodEnd, "periodEnd"), openingCents: cents(input.openingCents, "openingCents"), closingCents: cents(input.closingCents, "closingCents") };
  if (!["bank", "credit_card"].includes(result.type)) invalid("Account type must be bank or credit_card.");
  if (result.periodStart > result.periodEnd) invalid("Account periodStart must not follow periodEnd.");
  if (Object.hasOwn(input, "id")) result.id = identifier(input.id, "id");
  return result;
}

export function normalizeGstBankRow(input) {
  fields(input, BANK_FIELDS, "bank row");
  const result = { accountId: identifier(input.accountId, "accountId"), date: date(input.date, "date"), reference: text(input.reference, "reference", true), amountCents: cents(input.amountCents, "amountCents"), classification: Object.hasOwn(input, "classification") ? input.classification : "unresolved" };
  if (!["unresolved", "personal", "transfer", "non_gst"].includes(result.classification)) invalid("Unsupported bank classification.");
  if (Object.hasOwn(input, "id")) result.id = identifier(input.id, "id");
  for (const key of ["description", "reason"]) if (Object.hasOwn(input, key)) result[key] = text(input[key], key);
  if (Object.hasOwn(input, "reviewed")) {
    if (typeof input.reviewed !== "boolean") invalid("reviewed must be boolean.");
    result.reviewed = input.reviewed;
  }
  return result;
}

export function normalizeGstMatch(input) {
  fields(input, MATCH_FIELDS, "match");
  if (!Array.isArray(input.allocations) || input.allocations.length > 10000) invalid("allocations must be an array of at most 10000 items.");
  return { bankRowId: identifier(input.bankRowId, "bankRowId"), allocations: input.allocations.map(allocation => {
    fields(allocation, ALLOCATION_FIELDS, "allocation");
    return { entryId: identifier(allocation.entryId, "entryId"), amountCents: cents(allocation.amountCents, "amountCents") };
  }) };
}

export function reconcileGst(file) {
  object(file, "file");
  const issues = [];
  const add = (code, message, refs = {}) => issues.push({ code, message, ...refs });
  const safe = (value, label, refs = {}) => {
    if (value > MAX || value < -MAX) { add("unsafe_reconciliation_total", `${label} exceeds safe integer cents.`, refs); return null; }
    return Number(value);
  };
  const normalizeRows = (key, normalize, issueCode) => {
    const inputs = file[key] === undefined ? [] : file[key];
    if (!Array.isArray(inputs)) { add("invalid_reconciliation_file", `${key} must be an array.`); return []; }
    return inputs.map((input, index) => {
      try { return normalize(input); }
      catch (error) { add(issueCode, `${key} record ${index + 1}: ${error.message}`); return null; }
    }).filter(Boolean);
  };
  const accounts = normalizeRows("accounts", normalizeGstAccount, "invalid_account");
  const bankRows = normalizeRows("bankRows", normalizeGstBankRow, "invalid_bank_row");
  const entries = normalizeRows("entries", normalizeGstEntry, "invalid_source");
  const matches = normalizeRows("matches", normalizeGstMatch, "invalid_match");
  const indexRecords = (records, missingCode, duplicateCode, refKey) => {
    const index = new Map();
    for (const row of records) {
      if (!row.id) add(missingCode, "A saved record requires an ID.");
      else if (index.has(row.id)) add(duplicateCode, `Duplicate ID: ${row.id}.`, { [refKey]: row.id });
      else index.set(row.id, row);
    }
    return index;
  };
  const accountById = indexRecords(accounts, "account_id_required", "duplicate_account_id", "accountId");
  const bankById = indexRecords(bankRows, "bank_row_id_required", "duplicate_bank_row_id", "bankRowId");
  const entryById = indexRecords(entries, "source_id_required", "duplicate_source_id", "entryId");
  const duplicateKeys = (records, key, code, message) => {
    const seen = new Set();
    for (const row of records) {
      const value = key(row);
      if (!value) continue;
      if (seen.has(value)) add(code, message);
      seen.add(value);
    }
  };
  duplicateKeys(accounts, row => row.name, "duplicate_account_name", "Account names must be unique for exact CSV resolution.");
  duplicateKeys(bankRows, row => JSON.stringify([row.accountId, row.date, canonical(row.reference)]), "duplicate_bank_row", "Duplicate account/date/reference statement movement.");
  duplicateKeys(entries, row => row.party && row.documentNumber ? JSON.stringify([row.kind, canonical(row.party), canonical(row.documentNumber)]) : "", "duplicate_source", "Duplicate source kind/party/document number.");
  if (file.attestations?.bankAccountsComplete !== true) add("bank_completeness_required", "Confirm all relevant bank and credit-card statements are included.");
  let periodValid = false;
  try {
    date(file.profile?.periodStart, "periodStart"); date(file.profile?.periodEnd, "periodEnd");
    periodValid = file.profile.periodStart <= file.profile.periodEnd;
  } catch { /* Incomplete setup remains a draft blocker. */ }
  if (!periodValid) add("reporting_period_required", "A valid reporting period is required for statement coverage.");
  const movement = new Map(accounts.map(row => [row, 0n]));
  for (const row of bankRows) {
    const account = accountById.get(row.accountId);
    if (!account) add("missing_account", `Statement account ${row.accountId} does not exist.`, { bankRowId: row.id });
    else {
      movement.set(account, movement.get(account) + BigInt(row.amountCents));
      if (row.date < account.periodStart || row.date > account.periodEnd) add("bank_row_outside_statement", "Statement movement date lies outside its account period.", { bankRowId: row.id, accountId: account.id });
    }
  }
  const sourceAllocated = new Map(entries.map(row => [row, 0n]));
  const sourceMagnitude = new Map(entries.map(row => [row, 0n]));
  const bankAllocated = new Map(bankRows.map(row => [row, 0n]));
  const matchedRows = new Set();
  for (const match of matches) {
    if (matchedRows.has(match.bankRowId)) add("duplicate_bank_match", "A bank row has more than one allocation list.", { bankRowId: match.bankRowId });
    matchedRows.add(match.bankRowId);
    const bankRow = bankById.get(match.bankRowId), seen = new Set();
    if (!bankRow) add("missing_bank_row", "An allocation list references a missing statement movement.", { bankRowId: match.bankRowId });
    for (const allocation of match.allocations) {
      const refs = { bankRowId: match.bankRowId, entryId: allocation.entryId }, amount = BigInt(allocation.amountCents);
      if (seen.has(allocation.entryId)) add("duplicate_allocation", "A source occurs more than once in a bank row's allocation list.", refs);
      seen.add(allocation.entryId);
      const source = entryById.get(allocation.entryId);
      if (!source) add("missing_source", "An allocation references a missing source entry.", refs);
      else {
        if (amount !== 0n && (amount > 0n ? 1n : -1n) !== sourceSign(source.kind)) add("allocation_direction_mismatch", "Allocation sign must follow the source's original cash direction.", refs);
        sourceAllocated.set(source, sourceAllocated.get(source) + amount);
        sourceMagnitude.set(source, sourceMagnitude.get(source) + absolute(amount));
      }
      if (bankRow) bankAllocated.set(bankRow, bankAllocated.get(bankRow) + amount);
    }
  }
  const accountResults = accounts.map(account => {
    const refs = { accountId: account.id }, movements = movement.get(account), expected = BigInt(account.openingCents) + movements, variance = BigInt(account.closingCents) - expected;
    if (periodValid && (account.periodStart > file.profile.periodStart || account.periodEnd < file.profile.periodEnd)) add("statement_period_incomplete", "The account statement must cover the full reporting period.", refs);
    if (variance !== 0n) add("statement_balance_mismatch", "Opening balance plus all statement movements must equal closing balance.", refs);
    return { ...account, movementCents: safe(movements, "Account movements", refs), expectedClosingCents: safe(expected, "Expected closing balance", refs), varianceCents: safe(variance, "Statement variance", refs) };
  });
  const bankResults = bankRows.map(row => {
    const refs = { bankRowId: row.id }, amount = BigInt(row.amountCents), allocated = bankAllocated.get(row), remaining = amount - allocated;
    if (allocated !== 0n && ((allocated > 0n) !== (amount > 0n) || amount === 0n)) add("bank_allocation_direction_mismatch", "Net allocations must follow the bank movement's direction.", refs);
    if (absolute(allocated) > absolute(amount)) add("bank_overallocated", "Net allocations exceed the bank movement.", refs);
    if (remaining !== 0n && !(row.classification !== "unresolved" && row.reviewed === true && row.reason)) add("bank_remainder_unresolved", "Unallocated bank movement requires a reviewed personal/transfer/non-GST reason.", refs);
    return { ...row, allocatedCents: safe(allocated, "Bank allocations", refs), remainingCents: safe(remaining, "Bank remainder", refs) };
  });
  const entryResults = entries.map(entry => {
    const refs = { entryId: entry.id }, gross = BigInt(entry.grossCents) * sourceSign(entry.kind), allocated = sourceAllocated.get(entry), remaining = gross - allocated;
    if (sourceMagnitude.get(entry) > BigInt(entry.grossCents)) add("source_overallocated", "Allocations exceed the source's original recorded gross.", refs);
    if (remaining !== 0n && !(["unpaid", "cash", "outside_period", "noncash"].includes(entry.settlementType) && entry.settlementReviewed === true && entry.settlementReason)) add("source_settlement_required", "Unallocated source amount requires an explicit reviewed settlement explanation.", refs);
    return { ...entry, signedGrossCents: Number(gross), allocatedCents: safe(allocated, "Source allocations", refs), remainingCents: safe(remaining, "Source remainder", refs) };
  });
  const sum = (records, get) => records.reduce((total, row) => total + get(row), 0n);
  const movementTotal = sum(bankRows, row => BigInt(row.amountCents)), bankAllocatedTotal = sum(bankRows, row => bankAllocated.get(row));
  const sourceGrossTotal = sum(entries, row => BigInt(row.grossCents) * sourceSign(row.kind)), sourceAllocatedTotal = sum(entries, row => sourceAllocated.get(row));
  const totals = Object.fromEntries(Object.entries({ openingCents: sum(accounts, row => BigInt(row.openingCents)), closingCents: sum(accounts, row => BigInt(row.closingCents)), movementCents: movementTotal, bankAllocatedCents: bankAllocatedTotal, bankRemainingCents: movementTotal - bankAllocatedTotal, sourceGrossCents: sourceGrossTotal, sourceAllocatedCents: sourceAllocatedTotal, sourceRemainingCents: sourceGrossTotal - sourceAllocatedTotal }).map(([key, value]) => [key, safe(value, key)]));
  return { issues, accounts: accountResults, bankRows: bankResults, entries: entryResults, totals };
}
