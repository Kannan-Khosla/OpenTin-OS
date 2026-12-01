export { parseGstMoney, formatGstMoney } from "../server/gst-money.mjs";
import { parseGstMoney, formatGstMoney } from "../server/gst-money.mjs";
export const gstDefaults = {
  province: "AB",
  method: "regular",
  currency: "CAD",
  periodStart: "2025-01-01",
  periodEnd: "2025-12-31",
};
export const sourceKinds = {
  sale: "Sale",
  purchase: "Purchase / expense",
  sales_credit: "Sales credit note",
  purchase_credit: "Purchase credit note",
  other_revenue: "Other revenue",
};
export const taxCodes = {
  "": "Choose tax classification",
  gst5: "GST 5%",
  zero_rated: "Zero-rated",
  exempt: "Exempt",
  outside_scope: "Outside scope",
  reviewed_other: "Other reviewed calculation",
};
export const adjustmentKinds = {
  manual: "Manual addition",
  prior_itc: "Prior-period ITC",
  pre_registration_itc: "Pre-registration ITC",
  special_asset_itc: "Special asset ITC",
  bad_debt_writeoff: "Bad-debt writeoff",
  bad_debt_recovery: "Bad-debt recovery",
  instalment: "Instalment",
  rebate: "Rebate application",
  real_property: "Real property",
  self_assessment: "Self-assessment",
};
export const adjustmentLines = {
  manual: ["104", "107"],
  prior_itc: ["106"],
  pre_registration_itc: ["106"],
  special_asset_itc: ["106"],
  bad_debt_writeoff: ["107"],
  bad_debt_recovery: ["104"],
  instalment: ["110"],
  rebate: ["111"],
  real_property: ["205"],
  self_assessment: ["405"],
};
export const attestations = {
  recordsComplete: "All historical source records are complete and checked.",
  taxTreatmentReviewed:
    "Tax classifications, tax points and eligibility have been reviewed.",
  priorClaimsChecked:
    "Prior returns and claims were checked to prevent duplicate claims.",
  adjustmentsReviewed:
    "All adjustments and special calculations have been reviewed.",
  bankAccountsComplete:
    "All bank and credit-card accounts, statements and settlement explanations are complete.",
};
export const moneyText = (cents) =>
  cents == null ? "Unknown" : `CAD ${formatGstMoney(cents)}`;
export const optionalDecimal = (cents) =>
  cents == null ? "" : formatGstMoney(cents);
export function percentBps(value) {
  const bps = parseGstMoney(value);
  if (bps > 10000)
    throw new Error(
      "Commercial use must be from 0 to 100 percent with up to two decimal places.",
    );
  return bps;
}
const entryMoney = [
  "net",
  "tax",
  "otherTax",
  "gross",
  "reportableTax",
  "reviewedItc",
  "creditTaxPreviouslyAccounted",
  "creditOriginalTax",
  "creditOriginalGross",
  "creditItcPreviouslyClaimed",
  "creditRevenue",
  "unclaimedCreditReduction",
];
export function entryForm(entry = {}) {
  const value = {
    kind: "sale",
    businessPercent: "",
    taxCode: "",
    settlementType: "unresolved",
    specialCase: "",
    expenseCategory: "",
    ...entry,
  };
  for (const key of entryMoney) {
    value[key] = optionalDecimal(entry[`${key}Cents`]);
    delete value[`${key}Cents`];
  }
  // The accounted-tax boolean and amount have distinct input names.
  value.creditTaxPreviouslyAccountedAmount = optionalDecimal(
    entry.creditTaxPreviouslyAccountedCents,
  );
  value.creditTaxPreviouslyAccounted =
    entry.creditTaxPreviouslyAccounted === true;
  value.businessPercent =
    entry.businessUseBps == null ? "" : formatGstMoney(entry.businessUseBps);
  delete value.businessUseBps;
  return value;
}
export function entryPayload(value) {
  const result = {};
  const fields = [
    "id",
    "kind",
    "taxDate",
    "documentDate",
    "documentNumber",
    "party",
    "description",
    "taxCode",
    "expenseCategory",
    "supplierGstNumber",
    "buyerName",
    "paymentTerms",
    "evidenceId",
    "evidenceReference",
    "evidenceVerified",
    "taxPointConfirmed",
    "taxReviewed",
    "reviewReason",
    "specialCase",
    "specialCaseReviewed",
    "creditReference",
    "creditOriginalDate",
    "creditTaxPreviouslyAccounted",
    "settlementType",
    "settlementReason",
    "settlementReviewed",
  ];
  for (const key of fields)
    if (value[key] !== undefined && value[key] !== "") result[key] = value[key];
  for (const key of entryMoney.filter(
    (key) => key !== "creditTaxPreviouslyAccounted",
  )) {
    if (
      ["net", "tax", "otherTax", "gross"].includes(key) ||
      (value[key] !== undefined && value[key] !== "")
    )
      result[`${key}Cents`] = parseGstMoney(value[key]);
  }
  if (value.creditTaxPreviouslyAccountedAmount)
    result.creditTaxPreviouslyAccountedCents = parseGstMoney(
      value.creditTaxPreviouslyAccountedAmount,
    );
  if (value.businessPercent)
    result.businessUseBps = percentBps(value.businessPercent);
  if (
    BigInt(result.netCents) +
      BigInt(result.taxCents) +
      BigInt(result.otherTaxCents) !==
    BigInt(result.grossCents)
  )
    throw new Error("Recorded gross must equal net + GST/HST + other tax.");
  return result;
}
export function profilePayload(value) {
  const types = {
    businessName: "string",
    gstNumber: "string",
    province: "string",
    method: "string",
    currency: "string",
    periodStart: "string",
    periodEnd: "string",
    reportingFrequency: "string",
    registrationDate: "string",
    intendedFilingDate: "string",
    periodConfirmed: "boolean",
    originalReturnConfirmed: "boolean",
    ordinaryBusinessConfirmed: "boolean",
  };
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  )
    throw new Error("GST profile must be an object.");
  const result = {};
  for (const [key, supplied] of Object.entries(value)) {
    if (!Object.hasOwn(types, key))
      throw new Error(`Unknown GST profile field: ${key}.`);
    if (supplied === undefined) continue;
    // Explicit blanks clear saved facts; omitted fields leave them unchanged.
    const clear = typeof supplied === "string" && supplied.trim() === "";
    if (!clear && typeof supplied !== types[key])
      throw new Error(`${key} must be ${types[key]}.`);
    result[key] = supplied;
  }
  return result;
}
function sessionExpired(response) {
  if (response.status === 401)
    window.dispatchEvent(new Event("minute-book-session-expired"));
}
async function failure(response) {
  sessionExpired(response);
  let data;
  try {
    data = await response.json();
  } catch {
    /* HTTP status remains useful for a non-JSON error. */
  }
  return Object.assign(
    new Error(
      data?.error ||
        (response.status === 401
          ? "Your session expired. Sign in again."
          : response.status === 403
            ? "Your account cannot perform this GST action."
            : `GST request failed (${response.status}). Try again.`),
    ),
    { status: response.status },
  );
}
export async function gstRequest(path, body, { signal, binary = false } = {}) {
  const response = await fetch(
    `/api/gst/${path}`,
    body === undefined
      ? { cache: "no-store", signal }
      : {
          method: "POST",
          headers: {
            "Content-Type": binary
              ? "application/octet-stream"
              : "application/json",
            "X-Minute-Book": "1",
          },
          body: binary ? body : JSON.stringify(body),
          signal,
        },
  );
  if (!response.ok) throw await failure(response);
  return response.json();
}
export async function gstDownload(path, filename, current = () => true) {
  const response = await fetch(`/api/gst/${path}`, { cache: "no-store" });
  if (!response.ok) throw await failure(response);
  const blob = await response.blob();
  if (!current()) return;
  if (!blob.size) throw new Error("The GST download was empty. Try again.");
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
export function readFile(file, mode = "text") {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () =>
      reject(new Error("This file could not be read. Choose it again."));
    reader.onload = () => resolve(reader.result);
    if (mode === "base64") reader.readAsDataURL(file);
    else reader.readAsText(file, "UTF-8");
  });
}
export function sourceLabel(entry) {
  return `${sourceKinds[entry.kind] || entry.kind} · ${entry.party || "Unnamed party"} · ${entry.documentNumber || "No reference"} · ${moneyText(entry.grossCents)}`;
}
export const sourceDirection = (entry) =>
  ["sale", "other_revenue", "purchase_credit"].includes(entry.kind) ? 1 : -1;
