import { gstIntakeIssues } from "./gst-intake.mjs";
import { parseGstMoney, formatGstMoney } from "./gst-money.mjs";
export { parseGstMoney, formatGstMoney } from "./gst-money.mjs";
const MAX_CENTS = BigInt(Number.MAX_SAFE_INTEGER);
const ENTRY_MONEY = new Set(["netCents", "taxCents", "otherTaxCents", "grossCents", "reportableTaxCents", "reviewedItcCents", "creditItcPreviouslyClaimedCents", "creditRevenueCents", "unclaimedCreditReductionCents", "creditOriginalTaxCents", "creditOriginalGrossCents", "creditTaxPreviouslyAccountedCents"]);
const ENTRY_BOOLEANS = new Set(["evidenceVerified", "taxPointConfirmed", "taxReviewed", "specialCaseReviewed", "creditTaxPreviouslyAccounted", "settlementReviewed"]);
const ENTRY_STRINGS = new Set(["id", "documentNumber", "party", "description", "supplierGstNumber", "buyerName", "paymentTerms", "evidenceId", "evidenceReference", "reviewReason", "creditReference", "settlementReason"]);
const ENTRY_ENUMS = {
  kind: ["sale", "purchase", "sales_credit", "purchase_credit", "other_revenue"],
  taxCode: ["gst5", "zero_rated", "exempt", "outside_scope", "reviewed_other"],
  expenseCategory: ["operating", "meals", "capital", "vehicle", "ineligible", "reviewed_other"],
  settlementType: ["unresolved", "unpaid", "cash", "outside_period", "noncash"],
  specialCase: ["", "none", "tax_break_2025", "pre_registration", "prior_itc", "capital", "vehicle", "real_property", "simplified_digital_supplier", "deposit", "gift_certificate", "conditional_sale", "cross_year_credit", "other"]
};
const ENTRY_FIELDS = new Set([...ENTRY_MONEY, ...ENTRY_BOOLEANS, ...ENTRY_STRINGS, ...Object.keys(ENTRY_ENUMS), "taxDate", "documentDate", "creditOriginalDate", "businessUseBps"]);

function invalid(message) { throw Object.assign(new Error(message), { status: 400, code: "GST_VALIDATION" }); }
function object(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) invalid(`${label} must be an object.`);
}
function knownFields(value, fields, label) {
  object(value, label);
  for (const field of Object.keys(value)) if (!fields.has(field)) invalid(`Unknown ${label} field: ${field}.`);
}
function safe(value, label = "Amount") {
  const result = typeof value === "bigint" ? value : BigInt(value);
  if (result > MAX_CENTS || result < -MAX_CENTS) invalid(`${label} exceeds safe integer cents.`);
  return Number(result);
}
function cents(value, label, signed = false) {
  if (!Number.isSafeInteger(value) || (!signed && value < 0)) invalid(`${label} must be ${signed ? "signed " : "nonnegative "}safe integer cents.`);
  return value;
}
function textValue(value, label) {
  if (typeof value !== "string" || value.length > 4000 || /[\u0000]/.test(value)) invalid(`${label} must be text of at most 4000 characters.`);
  return value.trim();
}
function boolean(value, label) { if (typeof value !== "boolean") invalid(`${label} must be boolean.`); return value; }
function identifier(value, label, allowEmpty = false) {
  if (typeof value !== "string" || (!/^[A-Za-z0-9_-]{1,100}$/.test(value) && !(allowEmpty && value === ""))) invalid(`${label} must be an opaque identifier of 1 to 100 letters, digits, underscores or hyphens.`);
  return value;
}
function dateValue(value, label) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(`${value}T00:00:00Z`)) || new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value) invalid(`${label} must be a valid YYYY-MM-DD date.`);
  return value;
}

export function normalizeGstEntry(input) {
  knownFields(input, ENTRY_FIELDS, "entry");
  if (!ENTRY_ENUMS.kind.includes(input.kind)) invalid("Entry kind is required and must be supported.");
  const result = {};
  for (const [field, value] of Object.entries(input)) {
    if (ENTRY_MONEY.has(field)) result[field] = cents(value, field);
    else if (ENTRY_BOOLEANS.has(field)) result[field] = boolean(value, field);
    else if (field === "id" || field === "evidenceId") result[field] = identifier(value, field, field === "evidenceId");
    else if (ENTRY_STRINGS.has(field)) result[field] = textValue(value, field);
    else if (field === "taxDate" || field === "documentDate" || field === "creditOriginalDate") result[field] = dateValue(value, field);
    else if (field === "businessUseBps") {
      if (!Number.isInteger(value) || value < 0 || value > 10000) invalid("businessUseBps must be integer basis points from 0 to 10000.");
      result[field] = value;
    } else {
      if (!ENTRY_ENUMS[field].includes(value)) invalid(`Unsupported ${field}.`);
      result[field] = value;
    }
  }
  for (const field of ["netCents", "taxCents", "otherTaxCents", "grossCents"]) cents(result[field], field);
  if (safe(BigInt(result.netCents) + BigInt(result.taxCents) + BigInt(result.otherTaxCents)) !== result.grossCents) invalid("grossCents must equal netCents + taxCents + otherTaxCents.");
  return result;
}

export const GST_RULES_VERSION = "ab-regular-cad-2025-v1";
const FILE_FIELDS = new Set(["id", "revision", "status", "profile", "entries", "accounts", "bankRows", "matches", "adjustments", "attestations", "events", "createdAt", "updatedAt", "intakeDocuments"]);
const PROFILE_FIELDS = new Set(["businessName", "gstNumber", "province", "method", "currency", "periodStart", "periodEnd", "reportingFrequency", "periodConfirmed", "registrationDate", "intendedFilingDate", "originalReturnConfirmed", "ordinaryBusinessConfirmed"]);
const ATTESTATIONS = new Set(["recordsComplete", "taxTreatmentReviewed", "priorClaimsChecked", "adjustmentsReviewed", "bankAccountsComplete"]);
const LINE_KEYS = ["101", "103", "104", "105", "106", "107", "108", "109", "110", "111", "112", "113A", "205", "405", "113B", "113C", "114", "115"];

function roundRatio(numerator, denominator) {
  const sign = numerator < 0n ? -1n : 1n, absolute = numerator * sign;
  return safe(sign * ((absolute + denominator / 2n) / denominator));
}
function sum(...values) { return safe(values.reduce((total, value) => total + BigInt(value), 0n)); }
function issue(list, code, message, entryId) { list.push({ code, message, ...(entryId ? { entryId } : {}) }); }
function normalizeProfile(input = {}) {
  knownFields(input, PROFILE_FIELDS, "profile");
  const result = Object.fromEntries(Object.entries(input).map(([key, value]) => [key, key.endsWith("Confirmed") ? boolean(value, key) : key.endsWith("Date") || key === "periodStart" || key === "periodEnd" ? dateValue(value, key) : textValue(value, key)]));
  if (result.reportingFrequency && !["annual", "quarterly", "monthly", "custom"].includes(result.reportingFrequency)) invalid("Unsupported reportingFrequency.");
  return result;
}
function evidenceIssues(entry, list) {
  const add = (code, message) => issue(list, code, message, entry.id);
  if (!entry.evidenceVerified || !(entry.evidenceId || entry.evidenceReference)) add("itc_evidence_required", "Claimed ITCs require verified invoice evidence or a verified paper/external reference.");
  if (!entry.party) add("itc_supplier_required", "The supplier name is required for an ITC.");
  if (!entry.documentDate) add("itc_invoice_date_required", "The invoice date is required for an ITC.");
  if (entry.grossCents >= 10000 && !/^\d{9}(?:RT\d{4})?$/.test((entry.supplierGstNumber || "").replaceAll(" ", "").toUpperCase())) add("itc_supplier_registration_required", "Total paid/payable of $100 or more requires supplier GST/HST registration and tax indication.");
  if (entry.grossCents >= 50000) {
    if (!entry.buyerName) add("itc_buyer_required", "Total paid/payable of $500 or more requires the buyer name.");
    if (!entry.description) add("itc_description_required", "Total paid/payable of $500 or more requires a description.");
    if (!entry.paymentTerms) add("itc_payment_terms_required", "Total paid/payable of $500 or more requires payment terms.");
  }
}
function reviewed(entry) { return entry.taxReviewed === true && Boolean(entry.reviewReason); }
function canonicalReference(value) { return (value || "").trim().toLowerCase(); }
function originalSourceKey(entry) { return `${["sale", "other_revenue"].includes(entry.kind) ? "sale" : "purchase"}|${canonicalReference(entry.party)}|${canonicalReference(entry.id || entry.documentNumber)}`; }
function special(entry) { return Boolean(entry.specialCase && entry.specialCase !== "none"); }
function specialReviewed(entry) { return entry.specialCaseReviewed === true && reviewed(entry); }
function sourceTax(entry, sales, list) {
  const add = (code, message) => issue(list, code, message, entry.id);
  if (!entry.taxCode) { add("tax_classification_required", "Choose the supply's tax classification explicitly."); return sales ? entry.taxCents : 0; }
  const expected = special(entry) ? entry.reportableTaxCents : entry.taxCode === "gst5" ? roundRatio(BigInt(entry.netCents) * 5n, 100n) : entry.taxCode === "reviewed_other" ? entry.reportableTaxCents : 0;
  if (special(entry) && (!specialReviewed(entry) || entry.reportableTaxCents === undefined || (!sales && entry.reviewedItcCents === undefined))) add("special_case_review_required", "This special case requires reviewed eligibility facts, a reason and explicit reportable tax/ITC calculations.");
  if (entry.specialCase === "tax_break_2025" && (entry.taxDate < "2024-12-14" || entry.taxDate > "2025-02-15")) add("tax_break_outside_window", "The 2025 tax break requires qualifying supply, payment and delivery within its statutory window; review this tax point.");
  if (expected === undefined || (entry.taxCode === "reviewed_other" && (!reviewed(entry) || !entry.specialCaseReviewed))) add("reviewed_tax_required", "Other tax treatment requires an explicit reviewed tax calculation, reason and special-case review.");
  const floor = sales ? Math.max(expected ?? 0, entry.taxCents) : Math.min(expected ?? 0, entry.taxCents);
  if (entry.taxCents !== expected && !(reviewed(entry) && entry.reportableTaxCents !== undefined)) add("tax_discrepancy", "Recorded tax differs from calculated tax; retain source cash and document the reviewed tax treatment.");
  if (entry.reportableTaxCents !== undefined) {
    if (sales && entry.reportableTaxCents < floor) { add("reportable_tax_understated", "Reportable sales tax cannot omit collectible or already-collected tax; use an evidenced credit adjustment."); return floor; }
    if (!sales && entry.reportableTaxCents > (special(entry) || entry.taxCode === "reviewed_other" ? entry.taxCents : floor)) { add("reportable_tax_overstated", "Purchase tax supporting an ITC cannot exceed recorded tax paid/payable or ordinary legally payable tax."); return floor; }
    if (!reviewed(entry)) add("reviewed_tax_required", "An explicit reportable tax amount requires tax review and a reason.");
    else return entry.reportableTaxCents;
  }
  return floor;
}
function purchaseItc(entry, tax, profile, list) {
  const start = list.length, add = (code, message) => issue(list, code, message, entry.id);
  if (["tax_break_2025", "simplified_digital_supplier"].includes(entry.specialCase)) {
    if (entry.reviewedItcCents > 0) add("itc_prohibited_tax", "Erroneously charged holiday tax and simplified digital-supplier tax cannot be claimed automatically as an ITC.");
    return 0;
  }
  if (entry.specialCase === "prior_itc") { add("prior_itc_adjustment_required", "Prior-period ITCs require an adjustment with original-period, unclaimed-status and deadline history."); return 0; }
  if (entry.expenseCategory === "ineligible" || ["zero_rated", "exempt", "outside_scope"].includes(entry.taxCode)) {
    if (entry.reviewedItcCents > 0) add("itc_prohibited_tax", "This expense/tax classification does not support an automatic ITC.");
    return 0;
  }
  if (special(entry) && (!specialReviewed(entry) || entry.reportableTaxCents === undefined || entry.reviewedItcCents === undefined)) return 0;
  if (entry.taxCode === "reviewed_other" && (!specialReviewed(entry) || entry.reportableTaxCents === undefined)) return 0;
  if (!entry.expenseCategory) add("expense_classification_required", "Choose the purchase expense category explicitly.");
  if (entry.businessUseBps === undefined) add("commercial_use_required", "Confirm commercial use in basis points.");
  if (entry.taxReviewed !== true) add("itc_tax_review_required", "The purchase tax treatment must be reviewed before an ITC is claimed.");
  if (profile.registrationDate && entry.taxDate < profile.registrationDate && !(entry.specialCase === "pre_registration" && specialReviewed(entry))) add("pre_registration_review_required", "A pre-registration purchase requires a separately reviewed eligibility calculation.");
  evidenceIssues(entry, list);
  if (list.length > start) return 0;
  const bps = entry.expenseCategory === "operating" ? entry.businessUseBps <= 1000 ? 0 : entry.businessUseBps >= 9000 ? 10000 : entry.businessUseBps : entry.businessUseBps;
  const ordinaryLimit = roundRatio(BigInt(tax) * BigInt(bps) * BigInt(entry.expenseCategory === "meals" ? 50 : 100), 1000000n);
  if (special(entry) || entry.reviewedItcCents !== undefined || ["capital", "vehicle", "reviewed_other"].includes(entry.expenseCategory)) {
    if (!entry.specialCaseReviewed || !reviewed(entry) || entry.reviewedItcCents === undefined) { add("special_itc_review_required", "Capital, vehicle and other special expenses require an explicit reviewed ITC eligibility calculation."); return 0; }
    if (entry.reviewedItcCents > tax) { add("itc_exceeds_tax", "Reviewed ITC cannot exceed eligible source tax."); return 0; }
    if (!special(entry) && ["operating", "meals"].includes(entry.expenseCategory) && entry.reviewedItcCents > ordinaryLimit) { add("itc_exceeds_ordinary_limit", "An ordinary ITC override cannot bypass commercial-use or meal restrictions; classify and review an applicable exception explicitly."); return ordinaryLimit; }
    return entry.reviewedItcCents;
  }
  return ordinaryLimit;
}

const ADJUSTMENT_LINES = { manual: ["104", "107"], prior_itc: ["106"], pre_registration_itc: ["106"], special_asset_itc: ["106"], bad_debt_writeoff: ["107"], bad_debt_recovery: ["104"], instalment: ["110"], rebate: ["111"], real_property: ["205"], self_assessment: ["405"] };
const ADJUSTMENT_FIELDS = new Set(["id", "line", "kind", "amountCents", "date", "reference", "reason", "evidenceReference", "reviewed", "eligibilityConfirmed", "originalPeriodEnd", "claimDeadline", "previouslyClaimed", "rebateForm", "applicationPrepared", "originalGrossCents", "originalTaxCents", "affectedGrossCents"]);
function normalizeAdjustment(input) {
  knownFields(input, ADJUSTMENT_FIELDS, "adjustment");
  if (!Object.hasOwn(ADJUSTMENT_LINES, input.kind) || !ADJUSTMENT_LINES[input.kind].includes(input.line)) invalid("Unsupported adjustment kind/line combination.");
  const result = {};
  for (const [key, value] of Object.entries(input)) {
    result[key] = key === "id" ? identifier(value, "adjustment id") : key.endsWith("Cents") ? cents(value, key) : ["date", "originalPeriodEnd", "claimDeadline"].includes(key) ? dateValue(value, key) : ["reviewed", "eligibilityConfirmed", "previouslyClaimed", "applicationPrepared"].includes(key) ? boolean(value, key) : textValue(value, key);
  }
  cents(result.amountCents, "adjustment amountCents");
  return result;
}
function adjustmentAmount(adjustment, profile, asOfDate, issues) {
  const start = issues.length, add = (code, message) => issue(issues, code, `${adjustment.reference || adjustment.id || "Adjustment"}: ${message}`);
  if (!adjustment.reference || !adjustment.reason || !adjustment.evidenceReference || adjustment.reviewed !== true || adjustment.eligibilityConfirmed !== true) add("adjustment_review_required", "Every addition requires a source reference, period attribution/reason, evidence and affirmative review of eligibility.");
  if (!adjustment.date || (adjustment.kind !== "instalment" && (adjustment.date < (profile.periodStart || "2025-01-01") || adjustment.date > (profile.periodEnd || "2025-12-31")))) add("adjustment_outside_period", "Confirm an adjustment date attributable to this reporting period.");
  if (adjustment.date > asOfDate) add("adjustment_future_date", "An actual adjustment/payment cannot be evidenced by a future date.");
  if (["prior_itc", "pre_registration_itc"].includes(adjustment.kind)) {
    if (!adjustment.originalPeriodEnd || !adjustment.claimDeadline || adjustment.previouslyClaimed !== false || adjustment.originalPeriodEnd >= (profile.periodStart || "2025-01-01")) add("prior_itc_history_required", "Confirm the earlier original period, applicable claim deadline and that the ITC was not previously claimed.");
    if (adjustment.claimDeadline && (adjustment.claimDeadline < asOfDate || adjustment.claimDeadline < profile.intendedFilingDate)) add("itc_claim_deadline_expired", "The reviewed ITC claim deadline must cover both actual preparation and intended filing.");
  }
  if (adjustment.kind === "rebate" && (!adjustment.rebateForm || adjustment.applicationPrepared !== true)) add("rebate_application_required", "Identify a permitted rebate application and confirm it is prepared; this does not submit it.");
  if (adjustment.kind.startsWith("bad_debt_")) {
    const writeoff = adjustment.kind === "bad_debt_writeoff";
    if (!adjustment.originalGrossCents || adjustment.originalTaxCents === undefined || adjustment.affectedGrossCents === undefined || adjustment.originalTaxCents > adjustment.originalGrossCents || adjustment.affectedGrossCents > adjustment.originalGrossCents || !adjustment.originalPeriodEnd || adjustment.originalPeriodEnd > adjustment.date || adjustment.previouslyClaimed !== !writeoff || (writeoff && !adjustment.claimDeadline)) add("bad_debt_review_required", "Review original tax accounted/remitted, arm's-length debt, actual writeoff/prior deduction history, original period and applicable deadline.");
    else if (roundRatio(BigInt(adjustment.originalTaxCents) * BigInt(adjustment.affectedGrossCents), BigInt(adjustment.originalGrossCents)) !== adjustment.amountCents || (writeoff && (adjustment.claimDeadline < asOfDate || adjustment.claimDeadline < profile.intendedFilingDate))) add("bad_debt_review_required", "Amount must equal the reviewed original-tax × affected-gross ÷ original-gross calculation within the applicable deadline.");
  }
  return issues.length === start ? adjustment.amountCents : 0;
}

function creditAmounts(entry, entries, profile, capacities, issues) {
  const start = issues.length, add = (code, message) => issue(issues, code, message, entry.id), sales = entry.kind === "sales_credit";
  if (!entry.documentNumber || !entry.documentDate || !entry.party || !entry.creditReference || !entry.evidenceVerified || !(entry.evidenceId || entry.evidenceReference) || !reviewed(entry)) add("credit_note_required", "A credit requires prescribed note evidence, original reference, date, party and reviewed tax treatment.");
  if (!entry.taxCode) add("tax_classification_required", "Choose the credit's tax classification explicitly.");
  if ((special(entry) || entry.taxCode === "reviewed_other") && (!specialReviewed(entry) || entry.reportableTaxCents === undefined)) add("special_case_review_required", "A special-case credit requires affirmative eligibility review, a reason and explicit reportable note tax.");
  const canonical = canonicalReference;
  const originals = entries.filter(original => (sales ? ["sale", "other_revenue"].includes(original.kind) : original.kind === "purchase") && canonical(original.party) === canonical(entry.party) && (original.id === entry.creditReference || (original.documentNumber && canonical(original.documentNumber) === canonical(entry.creditReference))));
  let originalTax, originalGross, originalDate, key, original;
  if (originals.length === 1) {
    [original] = originals;
    originalTax = sales ? sourceTax(original, true, []) : original.taxCents;
    originalGross = original.grossCents; originalDate = original.taxDate;
    key = originalSourceKey(original);
    if ((entry.creditOriginalTaxCents !== undefined && entry.creditOriginalTaxCents !== originalTax) || (entry.creditOriginalGrossCents !== undefined && entry.creditOriginalGrossCents !== originalGross) || (entry.creditOriginalDate !== undefined && entry.creditOriginalDate !== originalDate)) add("credit_original_mismatch", "Reviewed original facts conflict with the in-file invoice.");
  } else {
    originalTax = entry.creditOriginalTaxCents; originalGross = entry.creditOriginalGrossCents; originalDate = entry.creditOriginalDate;
    key = `${sales ? "sale" : "purchase"}|${canonical(entry.party)}|${canonical(entry.creditReference)}`;
    if (originals.length > 1 || originalTax === undefined || originalGross === undefined || !originalDate || !specialReviewed(entry)) add("credit_original_required", "Identify one in-file original or explicitly review its original date, gross and tax with supporting evidence.");
  }
  if (originalTax !== undefined && originalGross !== undefined && (originalTax > originalGross || originalDate > entry.taxDate)) add("credit_original_mismatch", "Original tax/gross/date facts are inconsistent with this note.");
  if (originalDate && originalDate < (profile.periodStart || "2025-01-01") && (entry.specialCase !== "cross_year_credit" || !specialReviewed(entry))) add("cross_year_credit_review_required", "Prior-period credits require reviewed cross-year revenue and tax treatment.");
  if (entry.reportableTaxCents !== undefined && entry.reportableTaxCents !== entry.taxCents) add("credit_tax_mismatch", "Credit tax must agree to the recorded, evidenced note tax.");
  const accounted = entry.creditTaxPreviouslyAccountedCents ?? (original ? originalTax : undefined);
  if (sales && (entry.creditTaxPreviouslyAccounted !== true || accounted === undefined || accounted > originalTax)) add("credit_accounted_history_required", "Confirm the amount of original sales tax accounted for in this or an earlier net-tax return.");
  const claimed = entry.creditItcPreviouslyClaimedCents, reduction = entry.unclaimedCreditReductionCents ?? 0;
  if (!sales && (claimed === undefined || claimed + reduction > entry.taxCents)) add("purchase_credit_allocation_invalid", "Previously claimed repayment plus unclaimed reduction cannot exceed the note tax.");
  if (!sales && claimed > 0 && original && original.taxDate >= (profile.periodStart || "2025-01-01") && original.taxDate <= (profile.periodEnd || "2025-12-31")) add("purchase_credit_duplicate_claim", "The original purchase is included in current ITCs; classify its credit as an unclaimed reduction to avoid duplicate claim/repayment.");
  if (!sales && reduction > 0 && !original) add("unclaimed_credit_source_required", "An unclaimed credit reduction must identify the in-file purchase claim being reduced.");
  const capacity = capacities.get(key) || { kind: sales ? "sale" : "purchase", references: new Set([canonical(entry.creditReference), canonical(original?.id), canonical(original?.documentNumber)].filter(Boolean)), tax: originalTax, gross: originalGross, date: originalDate, accounted, usedTax: 0, usedItc: 0, usedRevenue: 0 };
  if (capacity.tax !== originalTax || capacity.gross !== originalGross || capacity.date !== originalDate) add("credit_original_mismatch", "Credit notes disagree on original tax/gross/date for the same original reference.");
  const taxLimit = sales ? Math.min(originalTax ?? 0, accounted ?? 0, capacity.accounted ?? 0) : originalTax ?? 0;
  if (sum(capacity.usedTax, entry.taxCents) > taxLimit) add("credit_exceeds_original_tax", "Aggregate note tax cannot exceed the original accounted/source tax.");
  const revenue = sales ? entry.creditRevenueCents ?? 0 : 0;
  if (revenue > entry.netCents || sum(capacity.usedRevenue, revenue) > (original ? original.netCents : Math.max((originalGross ?? 0) - (originalTax ?? 0), 0))) add("credit_revenue_exceeds_original", "Explicit revenue reductions cannot exceed note/original net revenue.");
  if (!sales && original) {
    const sourceTaxCents = sourceTax(original, false, []), sourceItc = purchaseItc(original, sourceTaxCents, profile, []);
    if (sum(capacity.usedItc, reduction) > sourceItc) add("unclaimed_credit_exceeds_itc", "Unclaimed credit reductions cannot exceed the original eligible current claim.");
    const requiredReduction = sourceTaxCents > 0 ? Math.max(roundRatio(BigInt(sourceItc) * BigInt(sum(capacity.usedTax, entry.taxCents)), BigInt(sourceTaxCents)) - capacity.usedItc, 0) : 0;
    if (reduction < requiredReduction && !(special(entry) && specialReviewed(entry) && entry.reviewedItcCents === reduction)) add("unclaimed_credit_reduction_required", "Reduce the credited eligible portion of this current ITC, or explicitly review and document a different commercial-use allocation.");
  }
  if (issues.length > start) return {};
  capacity.usedTax = sum(capacity.usedTax, entry.taxCents); capacity.usedItc = sum(capacity.usedItc, reduction); capacity.usedRevenue = sum(capacity.usedRevenue, revenue); capacities.set(key, capacity);
  return sales ? { "101": -revenue, "107": entry.taxCents } : { "104": claimed, "106": -reduction };
}

function reviewedBadDebtAmount(adjustment, amount, entries, capacities, issues) {
  const reference = canonicalReference(adjustment.reference);
  const originals = entries.filter(entry => [entry.id, entry.documentNumber].some(value => value && canonicalReference(value) === reference));
  const candidates = [...capacities.entries()].filter(([, capacity]) => capacity.kind === "sale" && capacity.references.has(reference));
  if (originals.length > 1 || candidates.length > 1) { issue(issues, "bad_debt_original_ambiguous", "Bad-debt reference identifies more than one original; supply an unambiguous original source reference."); return 0; }
  const original = originals[0];
  if (original && !["sale", "other_revenue"].includes(original.kind)) { issue(issues, "bad_debt_original_type_unsupported", "Bad-debt original reference identifies a purchase or credit record, rather than an original sale."); return 0; }
  const key = original ? originalSourceKey(original) : candidates[0]?.[0] || `sale|external|${reference}`;
  const tax = original ? sourceTax(original, true, []) : adjustment.originalTaxCents;
  const gross = original?.grossCents ?? adjustment.originalGrossCents;
  const capacity = capacities.get(key) || { kind: "sale", references: new Set([reference, canonicalReference(original?.id), canonicalReference(original?.documentNumber)].filter(Boolean)), tax, gross, date: original?.taxDate, accounted: tax, usedTax: 0, usedItc: 0, usedRevenue: 0 };
  if (capacity.tax !== adjustment.originalTaxCents || capacity.gross !== adjustment.originalGrossCents || (original && !original.taxDate) || (capacity.date && capacity.date > adjustment.originalPeriodEnd)) { issue(issues, "bad_debt_original_mismatch", "Bad-debt original tax/gross/period facts conflict with the invoice or another deduction's reviewed original metadata."); return 0; }
  if (adjustment.kind === "bad_debt_recovery") return amount;
  if (sum(capacity.usedTax, amount) > Math.min(capacity.tax, capacity.accounted ?? capacity.tax)) { issue(issues, "deduction_exceeds_original_tax", "Combined sales-credit and bad-debt deductions exceed the original accounted tax; review the shared original source."); return 0; }
  capacity.usedTax = sum(capacity.usedTax, amount); capacities.set(key, capacity);
  return amount;
}

export function calculateGstReturn(file, { asOfDate } = {}) {
  dateValue(asOfDate, "asOfDate");
  knownFields(file, FILE_FIELDS, "file");
  if (Object.hasOwn(file, "id")) identifier(file.id, "file id");
  if (Object.hasOwn(file, "revision") && (!Number.isSafeInteger(file.revision) || file.revision <= 0)) invalid("File revision must be a positive safe integer.");
  if (Object.hasOwn(file, "status") && !["draft", "approved"].includes(file.status)) invalid("File status must be draft or approved.");
  const profile = normalizeProfile(file.profile), issues = gstIntakeIssues(file), entryResults = [];
  const lines = Object.fromEntries(LINE_KEYS.map(key => [key, 0]));
  const add = (code, message) => issue(issues, code, message);
  if (!profile.businessName) add("business_name_required", "Confirm the legal business name.");
  if (!/^\d{9}RT\d{4}$/.test((profile.gstNumber || "").replaceAll(" ", "").toUpperCase())) add("gst_number_required", "Confirm the nine-digit business number plus RT and four-digit GST account.");
  if (!profile.registrationDate) add("registration_date_required", "Confirm the GST registration date.");
  if (!profile.intendedFilingDate) add("intended_filing_date_required", "Confirm the intended filing date.");
  if (profile.intendedFilingDate && profile.intendedFilingDate < asOfDate) add("filing_date_before_preparation", "Intended filing cannot predate actual preparation; review the filing date.");
  const periodDays = profile.periodStart && profile.periodEnd ? (Date.parse(`${profile.periodEnd}T00:00:00Z`) - Date.parse(`${profile.periodStart}T00:00:00Z`)) / 86400000 + 1 : 0;
  const maximumDays = profile.reportingFrequency === "monthly" ? 32 : profile.reportingFrequency === "quarterly" ? 93 : 366;
  if (profile.province !== "AB" || profile.method !== "regular" || profile.currency !== "CAD" || !profile.periodStart || !profile.periodEnd || !profile.periodEnd.startsWith("2025-") || periodDays < 1 || periodDays > maximumDays) add("profile_scope_unsupported", "This preparation module supports Alberta, Regular Method, CAD, periods ending in 2025 within the confirmed reporting-frequency length.");
  if (!profile.reportingFrequency || profile.periodConfirmed !== true) add("reporting_period_confirmation_required", "Explicitly confirm the CRA reporting frequency and period; the default annual period is not a filing-frequency determination.");
  if (profile.intendedFilingDate && profile.periodEnd && profile.intendedFilingDate <= profile.periodEnd) add("filing_date_before_period_end", "Intended filing must be after the reporting period ends.");
  if (profile.registrationDate && profile.periodEnd && profile.registrationDate > profile.periodEnd) add("registration_after_period", "GST registration starts after this reporting period; confirm the correct original return period/account.");
  if (!profile.originalReturnConfirmed) add("original_return_confirmation_required", "Confirm this is an original unfiled return.");
  if (!profile.ordinaryBusinessConfirmed) add("ordinary_business_confirmation_required", "Confirm an ordinary business outside special filing regimes.");
  const attestations = file.attestations === undefined ? {} : file.attestations;
  knownFields(attestations, ATTESTATIONS, "attestations");
  for (const [key, value] of Object.entries(attestations)) boolean(value, key);
  for (const key of ATTESTATIONS) if (attestations[key] !== true) add("attestation_required", `Explicit confirmation required: ${key}.`);
  if (file.entries !== undefined && !Array.isArray(file.entries)) invalid("entries must be an array.");
  if (file.adjustments !== undefined && !Array.isArray(file.adjustments)) invalid("adjustments must be an array.");
  const entries = (file.entries || []).map(normalizeGstEntry), capacities = new Map(), sourceIds = new Set(), sourceKeys = new Set();
  const totals = { count: 0, recordedNetCents: 0, recordedTaxCents: 0, recordedOtherTaxCents: 0, recordedGrossCents: 0, signedGrossCents: 0, itcCents: 0 };
  let revenueCents = 0;
  for (const entry of entries) {
    const sourceIssues = [], contributions = {};
    const credit = entry.kind.endsWith("_credit"), sales = ["sale", "other_revenue", "sales_credit"].includes(entry.kind);
    const signedGrossCents = (entry.kind === "purchase" || entry.kind === "sales_credit" ? -1 : 1) * entry.grossCents;
    const result = { id: entry.id ?? null, recordedGrossCents: entry.grossCents, signedGrossCents, reportableTaxCents: 0, itcCents: 0, contributions, issues: sourceIssues };
    const sourceAdd = (code, message) => issue(sourceIssues, code, message, entry.id);
    const sourceKey = entry.documentNumber ? `${sales ? "sale" : "purchase"}|${credit ? "credit" : "invoice"}|${entry.party?.toLowerCase()}|${entry.documentNumber.toLowerCase()}` : null;
    const duplicate = (entry.id && sourceIds.has(entry.id)) || (sourceKey && sourceKeys.has(sourceKey));
    if (duplicate) sourceAdd("duplicate_source", "Duplicate source ID or invoice/credit-note key requires deliberate correction before inclusion.");
    if (entry.id) sourceIds.add(entry.id); if (sourceKey) sourceKeys.add(sourceKey);
    if (!entry.taxDate) sourceAdd("tax_date_required", "Confirm the tax point date.");
    if (!entry.taxPointConfirmed) sourceAdd("tax_point_confirmation_required", "Confirm the earlier payment/due-date tax point; settlement date alone is insufficient.");
    if (!entry.taxReviewed) sourceAdd("tax_review_required", "Review the source tax treatment.");
    if (sales) {
      if (!entry.party) sourceAdd("source_party_required", "Identify the customer/party for source provenance.");
      if (!entry.documentDate) sourceAdd("source_document_date_required", "Retain the source document date.");
      if (!entry.documentNumber) sourceAdd("source_document_number_required", "Retain an invoice, note or other unique source document reference.");
      if (!entry.evidenceVerified || !(entry.evidenceId || entry.evidenceReference)) sourceAdd("source_evidence_required", "Sales require verified original evidence or a verified retained-original reference; collectible tax is still included.");
    }
    const within = entry.taxDate && entry.taxDate >= (profile.periodStart || "2025-01-01") && entry.taxDate <= (profile.periodEnd || "2025-12-31");
    if (entry.taxDate && !within) sourceAdd("entry_outside_period", "Source tax point is outside the filing period and requires a reviewed adjustment instead of automatic inclusion.");
    if (profile.registrationDate && entry.taxDate < profile.registrationDate && !(entry.specialCase === "pre_registration" && specialReviewed(entry) && entry.reviewedItcCents !== undefined)) sourceAdd("before_registration", "Source tax point predates registration; confirm separately reviewed eligibility/treatment.");
    if (within && !duplicate && !credit) {
      result.reportableTaxCents = sourceTax(entry, sales, sourceIssues);
      if (sales) { contributions["101"] = entry.netCents; contributions["103"] = result.reportableTaxCents; }
      else { result.itcCents = purchaseItc(entry, result.reportableTaxCents, profile, sourceIssues); contributions["106"] = result.itcCents; }
    }
    if (within && !duplicate && credit) {
      Object.assign(contributions, creditAmounts(entry, entries, profile, capacities, sourceIssues));
      if (Object.keys(contributions).length) { result.reportableTaxCents = entry.taxCents; result.itcCents = contributions["106"] || 0; }
    }
    for (const [line, value] of Object.entries(contributions)) {
      if (line === "101") revenueCents = sum(revenueCents, value);
      else lines[line] = sum(lines[line], value);
    }
    totals.count++;
    for (const field of ["netCents", "taxCents", "otherTaxCents", "grossCents"]) {
      const key = `recorded${field[0].toUpperCase()}${field.slice(1)}`;
      totals[key] = sum(totals[key], entry[field]);
    }
    totals.signedGrossCents = sum(totals.signedGrossCents, signedGrossCents);
    totals.itcCents = sum(totals.itcCents, result.itcCents);
    issues.push(...sourceIssues); entryResults.push(result);
  }
  const adjustmentIds = new Set(), adjustmentSources = new Set();
  for (const input of file.adjustments || []) {
    const adjustment = normalizeAdjustment(input), key = canonicalReference(adjustment.reference);
    const duplicate = (adjustment.id && adjustmentIds.has(adjustment.id)) || adjustmentSources.has(key);
    const sourceOverlap = !adjustment.kind.startsWith("bad_debt_") && entries.some(entry => [entry.id, entry.documentNumber, entry.creditReference].some(value => value && canonicalReference(value) === canonicalReference(adjustment.reference)));
    if (adjustment.id) adjustmentIds.add(adjustment.id); adjustmentSources.add(key);
    if (duplicate || sourceOverlap) { add("duplicate_adjustment_source", "An adjustment duplicates another adjustment/source claim; review the unique underlying transaction."); continue; }
    let amount = adjustmentAmount(adjustment, profile, asOfDate, issues);
    if (amount > 0 && adjustment.kind.startsWith("bad_debt_")) amount = reviewedBadDebtAmount(adjustment, amount, entries, capacities, issues);
    lines[adjustment.line] = sum(lines[adjustment.line], amount);
  }
  if (lines["106"] < 0) add("negative_itc_claim", "Credit reductions exceed current eligible ITCs; review allocations rather than filing a negative claim.");
  lines["101"] = safe(BigInt(roundRatio(BigInt(revenueCents), 100n)) * 100n);
  if (revenueCents < 0) add("negative_revenue", "Annual revenue is negative; review credit revenue treatment before filing.");
  lines["105"] = sum(lines["103"], lines["104"]);
  lines["108"] = sum(lines["106"], lines["107"]);
  lines["109"] = sum(lines["105"], -lines["108"]);
  lines["112"] = sum(lines["110"], lines["111"]);
  lines["113A"] = sum(lines["109"], -lines["112"]);
  lines["113B"] = sum(lines["205"], lines["405"]);
  lines["113C"] = sum(lines["113A"], lines["113B"]);
  lines["114"] = Math.max(-lines["113C"], 0);
  lines["115"] = Math.max(lines["113C"], 0);
  return { rulesVersion: GST_RULES_VERSION, lines, revenueCents, entryResults, issues, totals };
}
