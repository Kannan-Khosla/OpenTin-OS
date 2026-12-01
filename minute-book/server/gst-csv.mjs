import { createHash } from "node:crypto";
import { normalizeGstEntry, parseGstMoney } from "./gst-calculations.mjs";
import { normalizeGstBankRow } from "./gst-reconciliation.mjs";

const MONEY = {
  net: "netCents", tax: "taxCents", otherTax: "otherTaxCents", gross: "grossCents",
  reportableTax: "reportableTaxCents", reviewedItc: "reviewedItcCents", creditTaxPreviouslyAccountedAmount: "creditTaxPreviouslyAccountedCents",
  creditOriginalTax: "creditOriginalTaxCents", creditOriginalGross: "creditOriginalGrossCents", creditItcPreviouslyClaimed: "creditItcPreviouslyClaimedCents",
  creditRevenue: "creditRevenueCents", unclaimedCreditReduction: "unclaimedCreditReductionCents"
};
const BOOLEANS = new Set(["evidenceVerified", "taxPointConfirmed", "taxReviewed", "specialCaseReviewed", "creditTaxPreviouslyAccounted", "settlementReviewed", "reviewed"]);
const HEADERS = {
  entries: ["kind", "taxDate", "documentDate", "documentNumber", "party", "description", "net", "tax", "otherTax", "gross", "taxCode", "reportableTax", "businessUseBps", "expenseCategory", "reviewedItc", "supplierGstNumber", "buyerName", "paymentTerms", "evidenceId", "evidenceReference", "evidenceVerified", "taxPointConfirmed", "taxReviewed", "reviewReason", "specialCase", "specialCaseReviewed", "creditReference", "creditTaxPreviouslyAccounted", "creditTaxPreviouslyAccountedAmount", "creditOriginalTax", "creditOriginalGross", "creditOriginalDate", "creditItcPreviouslyClaimed", "creditRevenue", "unclaimedCreditReduction", "settlementType", "settlementReason", "settlementReviewed"],
  bank: ["account", "date", "reference", "description", "amount", "classification", "reason", "reviewed"]
};
const REQUIRED = { entries: ["kind", "net", "tax", "otherTax", "gross"], bank: ["account", "date", "reference", "amount"] };
const RECORD_LIMIT = { entries: 10000, bank: 20000 };
const canonical = value => typeof value === "string" ? value.trim().toLowerCase() : "";

function invalid(message, row) { throw Object.assign(new Error(message), { status: 400, code: "GST_VALIDATION", ...(row ? { row } : {}) }); }
function checkKind(kind) { if (!Object.hasOwn(HEADERS, kind)) invalid("CSV kind must be entries or bank."); }

export function gstCsvTemplate(kind) {
  checkKind(kind);
  return `${HEADERS[kind].join(",")}\r\n`;
}

function parseCsv(original, kind) {
  const csv = original.startsWith("\uFEFF") ? original.slice(1) : original;
  const records = [];
  let row = [], field = "", state = "start";
  const finishField = () => {
    if (row.length >= HEADERS[kind].length) invalid(`CSV exceeds the ${HEADERS[kind].length}-column limit.`, records.length + 1);
    row.push(field); field = ""; state = "start";
  };
  const finishRecord = () => {
    if (records.length >= RECORD_LIMIT[kind] + 1) invalid(`CSV exceeds the ${RECORD_LIMIT[kind]} ${kind} record capacity.`, records.length + 1);
    finishField(); records.push(row); row = [];
  };
  for (let index = 0; index < csv.length; index++) {
    const char = csv[index];
    if (state === "quoted") {
      if (char === '"') {
        if (csv[index + 1] === '"') { field += '"'; index++; }
        else state = "closed";
      } else field += char;
    } else if (char === ",") finishField();
    else if (char === "\n" || char === "\r") {
      finishRecord();
      if (char === "\r" && csv[index + 1] === "\n") index++;
    } else if (char === '"' && state === "start") state = "quoted";
    else {
      if (char === '"' || state === "closed") invalid("Malformed CSV quoting.", records.length + 1);
      field += char; state = "plain";
    }
  }
  if (state === "quoted") invalid("Unterminated CSV quoted field.", records.length + 1);
  if (row.length || state !== "start") finishRecord();
  return records;
}

function duplicateKey(kind, row) {
  if (kind === "bank") return JSON.stringify([row.accountId, row.date, canonical(row.reference)]);
  if (!canonical(row.party) || !canonical(row.documentNumber)) return null;
  return JSON.stringify([row.kind, canonical(row.party), canonical(row.documentNumber)]);
}

function convertRow(kind, headers, cells, file) {
  const values = Object.fromEntries(headers.map((key, index) => [key, cells[index]]));
  for (const key of REQUIRED[kind]) if (values[key] === "") invalid(`Required financial field ${key} is empty.`);
  const input = {};
  for (const [key, value] of Object.entries(values)) {
    if (value === "") continue;
    if (kind === "entries" && Object.hasOwn(MONEY, key)) input[MONEY[key]] = parseGstMoney(value);
    else if (key === "amount") input.amountCents = parseGstMoney(value, { signed: true });
    else if (BOOLEANS.has(key)) {
      if (!/^(true|false|1|0)$/i.test(value)) invalid(`${key} must explicitly be true/false or 1/0.`);
      input[key] = /^(true|1)$/i.test(value);
    } else if (key === "businessUseBps") {
      if (!/^\d{1,5}$/.test(value)) invalid("businessUseBps must be integer basis points from 0 to 10000.");
      input[key] = Number(value);
    } else if (key === "account") {
      const accounts = (file.accounts || []).filter(account => account.id === value || account.name === value);
      if (accounts.length !== 1) invalid("account must resolve to an exact unique account name or ID.");
      input.accountId = accounts[0].id;
    } else input[key] = value;
  }
  return kind === "entries" ? normalizeGstEntry(input) : normalizeGstBankRow(input);
}

export function previewGstCsv({ kind, csv, file }) {
  checkKind(kind);
  if (typeof csv !== "string") invalid("CSV must be a UTF-8 string.");
  if (!file || typeof file !== "object" || Array.isArray(file)) invalid("CSV preview requires a filing file.");
  for (const key of ["entries", "bankRows", "accounts"]) if (file[key] !== undefined && !Array.isArray(file[key])) invalid(`${key} must be an array.`);
  const result = { kind, digest: createHash("sha256").update(`${kind}\0`).update(csv, "utf8").digest("hex"), rows: [], duplicates: [], errors: [], revision: file.revision };
  const error = (row, message) => result.errors.push({ row, message });
  if (Buffer.byteLength(csv, "utf8") > 3 * 1024 * 1024) { error(1, "CSV exceeds the 3 MiB UTF-8 byte limit."); return result; }
  let records;
  try { records = parseCsv(csv, kind); }
  catch (failure) { error(failure.row || 1, failure.message); return result; }
  if (!records.length) { error(1, "CSV header is required."); return result; }
  const [headers, ...data] = records, seenHeaders = new Set();
  for (const [index, header] of headers.entries()) {
    if (!HEADERS[kind].includes(header)) error(1, `Unknown CSV header at column ${index + 1}.`);
    if (seenHeaders.has(header)) error(1, `Duplicate CSV header at column ${index + 1}.`);
    seenHeaders.add(header);
  }
  for (const header of REQUIRED[kind]) if (!seenHeaders.has(header)) error(1, `Required financial CSV header ${header} is missing.`);
  if (result.errors.length) return result;
  const current = (kind === "entries" ? file.entries : file.bankRows) || [], limit = RECORD_LIMIT[kind];
  if (current.length + data.length > limit) { error(1, `Import exceeds the ${limit} ${kind} record capacity.`); return result; }
  const keys = new Set(current.map(row => duplicateKey(kind, row)).filter(Boolean));
  for (let index = 0; index < data.length; index++) {
    const recordNumber = index + 2, cells = data[index];
    if (cells.length !== headers.length) { error(recordNumber, "CSV record has a different field count from its header."); continue; }
    try {
      const row = convertRow(kind, headers, cells, file), key = duplicateKey(kind, row);
      if (key && keys.has(key)) result.duplicates.push({ row: recordNumber, message: `Duplicate ${kind === "entries" ? "source kind/party/document number" : "account/date/reference statement movement"}; correct deliberately before committing.` });
      if (key) keys.add(key);
      result.rows.push(row);
    } catch (failure) { error(recordNumber, failure.message); }
  }
  return result;
}
