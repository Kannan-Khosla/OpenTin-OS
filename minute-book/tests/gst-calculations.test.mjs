import test from "node:test";
import assert from "node:assert/strict";
import { parseGstMoney, formatGstMoney, normalizeGstEntry } from "../server/gst-calculations.mjs";
import * as GST from "../server/gst-calculations.mjs";

const entry = overrides => ({ id: "source-1", kind: "sale", taxDate: "2025-06-01", documentDate: "2025-06-01", documentNumber: "INV-1", party: "Synthetic supplier", description: "Office services", netCents: 10000, taxCents: 500, otherTaxCents: 0, grossCents: 10500, taxCode: "gst5", businessUseBps: 10000, expenseCategory: "operating", supplierGstNumber: "123456789RT0001", buyerName: "Synthetic buyer", paymentTerms: "Due on receipt", evidenceReference: "Paper invoice 1", evidenceVerified: true, taxPointConfirmed: true, taxReviewed: true, settlementType: "unpaid", settlementReason: "Still owing", settlementReviewed: true, ...overrides });
const profile = overrides => ({ businessName: "Synthetic Alberta Inc.", gstNumber: "123456789RT0001", province: "AB", method: "regular", currency: "CAD", periodStart: "2025-01-01", periodEnd: "2025-12-31", reportingFrequency: "annual", periodConfirmed: true, registrationDate: "2024-01-01", intendedFilingDate: "2026-11-01", originalReturnConfirmed: true, ordinaryBusinessConfirmed: true, ...overrides });
const file = overrides => ({ profile: profile(), entries: [], adjustments: [], attestations: { recordsComplete: true, taxTreatmentReviewed: true, priorClaimsChecked: true, adjustmentsReviewed: true, bankAccountsComplete: true }, ...overrides });
const calculate = input => GST.calculateGstReturn(input, { asOfDate: "2026-10-28" });
const codes = result => result.issues.map(issue => issue.code);
const adjustment = overrides => ({ id: "adjustment-1", kind: "manual", line: "104", amountCents: 100, date: "2025-12-31", reference: "ADJ-1", reason: "Reviewed adjustment attributable to 2025", evidenceReference: "Reviewed source calculation 1", reviewed: true, eligibilityConfirmed: true, ...overrides });
const credit = overrides => entry({ id: "credit-1", kind: "sales_credit", documentNumber: "CN-1", netCents: 2000, taxCents: 100, grossCents: 2100, creditReference: "INV-1", creditTaxPreviouslyAccounted: true, reviewReason: "Prescribed credit note for original invoice", ...overrides });

test("money ingress is exact, signed only explicitly, and decimal formatting round trips", () => {
  for (const [value, cents] of [["0", 0], ["0.01", 1], ["1.2", 120], ["90071992547409.91", Number.MAX_SAFE_INTEGER]]) assert.equal(parseGstMoney(value), cents);
  assert.equal(parseGstMoney("-1.25", { signed: true }), -125);
  assert.equal(formatGstMoney(-125), "-1.25");
  for (let cents = -10007; cents <= 10007; cents += 17) assert.equal(parseGstMoney(formatGstMoney(cents), { signed: true }), cents);
});

test("money parser and formatter reject imprecise, malformed, unsafe and nonfinite inputs", () => {
  for (const value of ["-1", "+1", "1.001", "1e2", "1,000", "$1", " 1", "1 ", ".50", "1.", "", "NaN", "Infinity", "90071992547409.92", 1, NaN, Infinity, null]) assert.throws(() => parseGstMoney(value), /money|decimal|cents|amount/i, String(value));
  for (const cents of [1.1, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, "100", null]) assert.throws(() => formatGstMoney(cents));
});

test("entry normalization preserves only explicit canonical facts without mutating the input", () => {
  const original = entry({ party: "  Synthetic supplier  ", reportableTaxCents: 500, reviewedItcCents: 250, specialCase: "other", specialCaseReviewed: true, reviewReason: "Supported calculation", creditReference: "CN-1", creditTaxPreviouslyAccounted: true, creditItcPreviouslyClaimedCents: 100, creditRevenueCents: 1000, unclaimedCreditReductionCents: 100, evidenceId: "doc-1" });
  const before = structuredClone(original), normalized = normalizeGstEntry(original);
  assert.deepEqual(original, before);
  assert.equal(normalized.party, "Synthetic supplier");
  assert.equal(normalized.reportableTaxCents, 500);
  assert.equal(normalized.creditRevenueCents, 1000);
  const incomplete = { kind: "purchase", netCents: 100, taxCents: 5, otherTaxCents: 0, grossCents: 105 };
  assert.deepEqual(normalizeGstEntry(incomplete), incomplete);
});

test("entry normalization rejects unknown keys, invalid types, impossible dates, unsafe arithmetic and inconsistent gross", () => {
  for (const override of [{ unknown: true }, { kind: "refund" }, { taxCode: "unknown" }, { expenseCategory: "misc" }, { settlementType: "matched" }, { taxReviewed: "true" }, { businessUseBps: 10001 }, { businessUseBps: -1 }, { businessUseBps: 10.5 }, { taxCents: -1 }, { netCents: "100" }, { reviewedItcCents: -1 }, { taxDate: "2025-02-29" }, { documentDate: "2025-13-01" }, { taxDate: "2025-1-01" }, { grossCents: 10499 }, { grossCents: Number.MAX_SAFE_INTEGER + 1 }, { netCents: Number.MAX_SAFE_INTEGER, taxCents: 1, grossCents: Number.MAX_SAFE_INTEGER }, { description: {} }]) assert.throws(() => normalizeGstEntry(entry(override)), undefined, JSON.stringify(override));
  for (const input of [null, [], "entry", {}, { kind: "sale" }]) assert.throws(() => normalizeGstEntry(input));
});

test("basic accrual return preserves exact cents and source-to-line trace without mutation", () => {
  const input = file({ entries: [entry(), entry({ id: "purchase-1", kind: "purchase", netCents: 4000, taxCents: 200, grossCents: 4200 })] });
  const before = structuredClone(input), result = calculate(input);
  assert.equal(typeof GST.GST_RULES_VERSION, "string");
  assert.equal(result.rulesVersion, GST.GST_RULES_VERSION);
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.lines, { "101": 10000, "103": 500, "104": 0, "105": 500, "106": 200, "107": 0, "108": 200, "109": 300, "110": 0, "111": 0, "112": 0, "113A": 300, "205": 0, "405": 0, "113B": 0, "113C": 300, "114": 0, "115": 300 });
  assert.equal(result.revenueCents, 10000);
  assert.deepEqual(result.entryResults[0], { id: "source-1", recordedGrossCents: 10500, signedGrossCents: 10500, reportableTaxCents: 500, itcCents: 0, contributions: { "101": 10000, "103": 500 }, issues: [] });
  assert.equal(result.entryResults[1].signedGrossCents, -4200);
  assert.deepEqual(result.entryResults[1].contributions, { "106": 200 });
  assert.equal(result.totals.count, 2);
  assert.deepEqual(input, before);
});

test("whole-dollar line101 and 5% tax use half-up integer rounding with exact revenue retained", () => {
  for (const [net, tax, line101] of [[9, 0, 0], [10, 1, 0], [49, 2, 0], [50, 3, 100], [149, 7, 100], [150, 8, 200], [123456789, 6172839, 123456800]]) {
    const result = calculate(file({ entries: [entry({ netCents: net, taxCents: tax, grossCents: net + tax })] }));
    assert.equal(result.lines["103"], tax);
    assert.equal(result.lines["101"], line101);
    assert.equal(result.revenueCents, net);
  }
});

test("GST collectible and overcharged tax remain liabilities without altering recorded gross", () => {
  for (const [recorded, gross, reported] of [[0, 10000, 500], [300, 10300, 500], [600, 10600, 600]]) {
    const result = calculate(file({ entries: [entry({ taxCents: recorded, grossCents: gross })] }));
    assert.equal(result.lines["103"], reported);
    assert.equal(result.entryResults[0].recordedGrossCents, gross);
    assert.ok(codes(result).includes("tax_discrepancy"));
  }
  assert.deepEqual(calculate(file({ entries: [entry({ taxCents: 0, grossCents: 10000, reportableTaxCents: 500, reviewReason: "Collectible omitted from source invoice; assessed on accrual" })] })).issues, []);
  const understated = calculate(file({ entries: [entry({ reportableTaxCents: 0, reviewReason: "Operator mistakenly wrote zero" })] }));
  assert.equal(understated.lines["103"], 500);
  assert.ok(codes(understated).includes("reportable_tax_understated"));
});

test("explicit GST-free classifications retain revenue and any erroneously collected tax", () => {
  for (const taxCode of ["zero_rated", "exempt", "outside_scope"]) {
    const result = calculate(file({ entries: [entry({ taxCode, taxCents: 0, grossCents: 10000 })] }));
    assert.equal(result.lines["103"], 0);
    assert.equal(result.lines["101"], 10000);
    assert.deepEqual(result.issues, []);
    const erroneous = calculate(file({ entries: [entry({ taxCode })] }));
    assert.equal(erroneous.lines["103"], 500);
    assert.ok(codes(erroneous).includes("tax_discrepancy"));
  }
  const unknown = entry(); delete unknown.taxCode;
  assert.ok(codes(calculate(file({ entries: [unknown] }))).includes("tax_classification_required"));
});

test("ordinary operating commercial-use boundaries and meal restriction use rational rounding", () => {
  for (const [businessUseBps, expected] of [[0, 0], [1000, 0], [1001, 50], [5000, 250], [8999, 450], [9000, 500], [10000, 500]]) assert.equal(calculate(file({ entries: [entry({ kind: "purchase", businessUseBps })] })).lines["106"], expected);
  assert.equal(calculate(file({ entries: [entry({ kind: "purchase", expenseCategory: "meals" })] })).lines["106"], 250);
  assert.equal(calculate(file({ entries: [entry({ kind: "purchase", expenseCategory: "meals", businessUseBps: 3333 })] })).lines["106"], 83);
  assert.equal(calculate(file({ entries: [entry({ kind: "purchase", expenseCategory: "meals", businessUseBps: 9500 })] })).lines["106"], 238);
  assert.equal(calculate(file({ entries: [entry({ kind: "purchase", expenseCategory: "ineligible" })] })).lines["106"], 0);
});

test("ITC evidence thresholds follow total paid/payable at 99.99, 100, 499.99 and 500", () => {
  for (const [grossCents, netCents, taxCents] of [[9999, 9523, 476], [10000, 9524, 476], [49999, 47618, 2381], [50000, 47619, 2381]]) {
    const purchase = entry({ kind: "purchase", grossCents, netCents, taxCents, supplierGstNumber: "", buyerName: "", description: "", paymentTerms: "" });
    const result = calculate(file({ entries: [purchase] }));
    assert.equal(result.lines["106"], grossCents < 10000 ? taxCents : 0);
    if (grossCents >= 10000) assert.ok(codes(result).includes("itc_supplier_registration_required"));
    if (grossCents >= 50000) for (const name of ["itc_buyer_required", "itc_description_required", "itc_payment_terms_required"]) assert.ok(codes(result).includes(name));
  }
  for (const override of [{ evidenceVerified: false }, { evidenceReference: "" }, { party: "" }, { documentDate: undefined }]) {
    const purchase = entry({ kind: "purchase", ...override });
    if (override.documentDate === undefined && Object.hasOwn(override, "documentDate")) delete purchase.documentDate;
    assert.equal(calculate(file({ entries: [purchase] })).lines["106"], 0);
  }
});

test("profile, taxpoint, scope, registration and attestations are explicit draft blockers", () => {
  const empty = calculate({ entries: [] });
  for (const code of ["business_name_required", "gst_number_required", "registration_date_required", "intended_filing_date_required", "profile_scope_unsupported", "attestation_required"]) assert.ok(codes(empty).includes(code), code);
  for (const override of [{ province: "ON" }, { method: "quick" }, { currency: "USD" }, { periodStart: "2024-01-01" }, { ordinaryBusinessConfirmed: false }, { originalReturnConfirmed: false }]) assert.ok(calculate(file({ profile: profile(override) })).issues.length > 0);
  for (const override of [{ taxPointConfirmed: false }, { taxReviewed: false }, { taxDate: "2024-12-31" }, { taxDate: "2026-01-01" }, { taxDate: "2025-01-01" }]) {
    const input = file({ profile: profile({ registrationDate: "2025-02-01" }), entries: [entry(override)] });
    assert.ok(calculate(input).issues.length > 0);
  }
  assert.equal(calculate(file({ entries: [entry({ taxDate: "2024-12-31" })] })).lines["103"], 0);
  assert.ok(codes(calculate(file({ profile: profile({ intendedFilingDate: "2026-10-01" }) }))).includes("filing_date_before_preparation"));
});

test("calculation rejects invalid explicit dates/types/unknown fields and injected preparation date is mandatory", () => {
  for (const input of [file({ hidden: true }), file({ entries: {} }), file({ profile: profile({ extra: true }) }), file({ profile: profile({ registrationDate: "2025-02-30" }) }), file({ attestations: { recordsComplete: "yes" } })]) assert.throws(() => calculate(input));
  assert.throws(() => GST.calculateGstReturn(file()));
  assert.throws(() => GST.calculateGstReturn(file(), { asOfDate: "2026-02-30" }));
});

test("safe aggregate limits reject overflow instead of returning rounded or infinite cents", () => {
  const enormous = entry({ taxCode: "zero_rated", netCents: Number.MAX_SAFE_INTEGER, taxCents: 0, grossCents: Number.MAX_SAFE_INTEGER });
  assert.throws(() => calculate(file({ entries: [enormous, { ...enormous, id: "enormous-2" }] })), /safe|overflow/i);
});

test("reviewed special cases require explicit calculations and never inherit an ordinary 5% assumption", () => {
  for (const specialCase of ["deposit", "gift_certificate", "conditional_sale", "other"]) {
    const unreviewed = calculate(file({ entries: [entry({ specialCase, taxCents: 0, grossCents: 10000 })] }));
    assert.ok(codes(unreviewed).includes("special_case_review_required"));
    assert.equal(unreviewed.lines["103"], 0);
    const reviewed = calculate(file({ entries: [entry({ specialCase, specialCaseReviewed: true, reviewReason: "Confirmed source eligibility and reviewed calculation", reportableTaxCents: 500 })] }));
    assert.deepEqual(reviewed.issues, []);
    assert.equal(reviewed.lines["103"], 500);
  }
  const other = calculate(file({ entries: [entry({ taxCode: "reviewed_other", reportableTaxCents: 500 })] }));
  assert.ok(codes(other).includes("reviewed_tax_required"));
  for (const expenseCategory of ["capital", "vehicle", "reviewed_other"]) {
    assert.equal(calculate(file({ entries: [entry({ kind: "purchase", expenseCategory })] })).lines["106"], 0);
    assert.equal(calculate(file({ entries: [entry({ kind: "purchase", expenseCategory, reviewedItcCents: 173, specialCaseReviewed: true, reviewReason: "Source eligibility and statutory limit reviewed" })] })).lines["106"], 173);
  }
  assert.ok(codes(calculate(file({ entries: [entry({ kind: "purchase", expenseCategory: "vehicle", reviewedItcCents: 501, specialCaseReviewed: true, reviewReason: "Bad calculation" })] }))).includes("itc_exceeds_tax"));
});

test("2025 holiday review is date-bounded and erroneous holiday/digital tax never earns an ITC", () => {
  const holiday = entry({ taxDate: "2025-01-15", taxCode: "zero_rated", netCents: 10000, taxCents: 0, grossCents: 10000, specialCase: "tax_break_2025", specialCaseReviewed: true, taxReviewed: true, reviewReason: "Qualifying supply, paid in full and delivered in the holiday period confirmed", reportableTaxCents: 0 });
  assert.deepEqual(calculate(file({ entries: [holiday] })).issues, []);
  assert.ok(codes(calculate(file({ entries: [{ ...holiday, taxDate: "2025-02-16" }] }))).includes("tax_break_outside_window"));
  for (const specialCase of ["tax_break_2025", "simplified_digital_supplier"]) {
    const purchase = entry({ kind: "purchase", taxDate: "2025-01-15", specialCase, specialCaseReviewed: true, reviewReason: "Erroneous tax; supplier recovery required; no ITC", reportableTaxCents: 500, reviewedItcCents: 0 });
    assert.equal(calculate(file({ entries: [purchase] })).lines["106"], 0);
    const attempted = calculate(file({ entries: [{ ...purchase, reviewedItcCents: 500 }] }));
    assert.equal(attempted.lines["106"], 0);
    assert.ok(codes(attempted).includes("itc_prohibited_tax"));
  }
  const collected = calculate(file({ entries: [{ ...holiday, taxCents: 500, grossCents: 10500 }] }));
  assert.equal(collected.lines["103"], 500);
  assert.ok(codes(collected).includes("reportable_tax_understated"));
});

test("pre-registration entries need reviewed eligibility and prior ITCs use adjustment history rather than entry defaults", () => {
  const purchase = entry({ kind: "purchase", taxDate: "2025-01-15", specialCase: "pre_registration", specialCaseReviewed: true, reviewReason: "Registration-date inventory on hand and eligibility reviewed", reviewedItcCents: 250, reportableTaxCents: 500 });
  const input = file({ profile: profile({ registrationDate: "2025-02-01" }), entries: [purchase] });
  assert.deepEqual(calculate(input).issues, []);
  assert.equal(calculate(input).lines["106"], 250);
  const bad = calculate(file({ entries: [{ ...purchase, taxDate: "2025-04-01", specialCase: "prior_itc" }] }));
  assert.equal(bad.lines["106"], 0);
  assert.ok(codes(bad).includes("prior_itc_adjustment_required"));
});

test("sales credits require prescribed notes/accounted history and reduce revenue only explicitly", () => {
  const original = entry(), taxOnly = credit({ netCents: 0, taxCents: 100, grossCents: 100 });
  let result = calculate(file({ entries: [original, taxOnly] }));
  assert.equal(result.lines["107"], 100);
  assert.equal(result.revenueCents, 10000);
  assert.deepEqual(result.issues, []);
  result = calculate(file({ entries: [original, credit({ creditRevenueCents: 2000 })] }));
  assert.equal(result.revenueCents, 8000);
  assert.equal(result.lines["103"], 500);
  assert.equal(result.lines["107"], 100);
  assert.deepEqual(result.entryResults[1].contributions, { "101": -2000, "107": 100 });
  for (const override of [{ evidenceVerified: false }, { creditTaxPreviouslyAccounted: false }, { creditReference: "" }, { documentNumber: "" }]) {
    const blocked = calculate(file({ entries: [original, credit(override)] }));
    assert.equal(blocked.lines["107"], 0);
    assert.ok(blocked.issues.length > 0);
  }
});

test("credits cap aggregate deductions against known originals across note numbers and input order", () => {
  const c1 = credit({ netCents: 8000, taxCents: 400, grossCents: 8400 }), c2 = credit({ id: "credit-2", documentNumber: "CN-2" });
  assert.equal(calculate(file({ entries: [c1, entry(), c2] })).lines["107"], 500);
  const excess = calculate(file({ entries: [entry(), c1, credit({ id: "credit-2", documentNumber: "CN-2", taxCents: 200, netCents: 4000, grossCents: 4200 })] }));
  assert.ok(codes(excess).includes("credit_exceeds_original_tax"));
  assert.ok(excess.lines["107"] <= 500);
  const unknown = calculate(file({ entries: [credit()] }));
  assert.equal(unknown.lines["107"], 0);
  assert.ok(codes(unknown).includes("credit_original_required"));
  const prior = credit({ specialCase: "cross_year_credit", specialCaseReviewed: true, reportableTaxCents: 100, creditOriginalTaxCents: 500, creditOriginalGrossCents: 10500, creditOriginalDate: "2024-12-01", creditTaxPreviouslyAccountedCents: 500 });
  assert.equal(calculate(file({ entries: [prior] })).lines["107"], 100);
  assert.equal(calculate(file({ entries: [prior] })).revenueCents, 0);
  const negative = calculate(file({ entries: [{ ...prior, creditRevenueCents: 2000 }] }));
  assert.equal(negative.revenueCents, -2000);
  assert.equal(negative.lines["101"], -2000);
  assert.ok(codes(negative).includes("negative_revenue"));
});

test("purchase credits repay only prior claimed tax and unclaimed credits reduce the current claim once", () => {
  const original = entry({ id: "purchase-1", documentNumber: "BILL-1", kind: "purchase", netCents: 4000, taxCents: 200, grossCents: 4200 });
  const note = credit({ kind: "purchase_credit", creditReference: "BILL-1", creditItcPreviouslyClaimedCents: 0, unclaimedCreditReductionCents: 100 });
  const current = calculate(file({ entries: [original, note] }));
  assert.equal(current.lines["106"], 100);
  assert.equal(current.lines["104"], 0);
  assert.equal(current.entryResults[1].signedGrossCents, 2100);
  const prior = credit({ kind: "purchase_credit", creditItcPreviouslyClaimedCents: 60, unclaimedCreditReductionCents: 0, reportableTaxCents: 100, creditOriginalTaxCents: 500, creditOriginalGrossCents: 10500, creditOriginalDate: "2024-12-01", specialCase: "cross_year_credit", specialCaseReviewed: true });
  assert.equal(calculate(file({ entries: [prior] })).lines["104"], 60);
  for (const override of [{ creditItcPreviouslyClaimedCents: 101 }, { creditItcPreviouslyClaimedCents: 60, unclaimedCreditReductionCents: 50 }]) {
    const bad = calculate(file({ entries: [{ ...prior, ...override }] }));
    assert.equal(bad.lines["104"], 0);
    assert.ok(codes(bad).includes("purchase_credit_allocation_invalid"));
  }
  const double = calculate(file({ entries: [original, { ...note, creditItcPreviouslyClaimedCents: 100, unclaimedCreditReductionCents: 0 }] }));
  assert.ok(codes(double).includes("purchase_credit_duplicate_claim"));
});

test("duplicate source IDs/invoices, credit notes and manual source adjustments are visible blockers", () => {
  const duplicate = calculate(file({ entries: [entry(), entry({ id: "different-id" })] }));
  assert.ok(codes(duplicate).includes("duplicate_source"));
  const sameId = calculate(file({ entries: [entry(), entry({ documentNumber: "INV-2" })] }));
  assert.ok(codes(sameId).includes("duplicate_source"));
  const doubleClaim = calculate(file({ entries: [entry()], adjustments: [adjustment({ kind: "manual", line: "107", reference: "INV-1" })] }));
  assert.ok(codes(doubleClaim).includes("duplicate_adjustment_source"));
});

test("every manual return line obeys the worksheet formulas and instalments may be paid after the filing period", () => {
  const adjustments = [adjustment(), adjustment({ id: "a2", reference: "ADJ-2", line: "107", amountCents: 40 }), adjustment({ id: "a3", reference: "ADJ-3", line: "110", kind: "instalment", amountCents: 100, date: "2026-01-15" }), adjustment({ id: "a4", reference: "ADJ-4", line: "111", kind: "rebate", amountCents: 20, rebateForm: "GST189 permitted application reviewed", applicationPrepared: true }), adjustment({ id: "a5", reference: "ADJ-5", line: "205", kind: "real_property", amountCents: 30 }), adjustment({ id: "a6", reference: "ADJ-6", line: "405", kind: "self_assessment", amountCents: 10 })];
  const result = calculate(file({ entries: [entry(), entry({ id: "p1", documentNumber: "BILL-1", kind: "purchase", netCents: 4000, taxCents: 200, grossCents: 4200 })], adjustments }));
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.lines, { "101": 10000, "103": 500, "104": 100, "105": 600, "106": 200, "107": 40, "108": 240, "109": 360, "110": 100, "111": 20, "112": 120, "113A": 240, "205": 30, "405": 10, "113B": 40, "113C": 280, "114": 0, "115": 280 });
  const basic = calculate(file({ entries: [entry(), entry({ id: "p1", documentNumber: "BILL-1", kind: "purchase", netCents: 4000, taxCents: 200, grossCents: 4200 })], adjustments: [adjustments[2]] }));
  assert.equal(basic.lines["115"], 200);
});

test("adjustment validation rejects unknown fields/types/line-kind mismatches and blocks incomplete eligibility evidence", () => {
  for (const override of [{ unknown: true }, { amountCents: 1.2 }, { date: "2025-02-30" }, { reviewed: "yes" }, { line: "103" }, { kind: "manual", line: "106" }, { kind: "instalment", line: "107" }]) assert.throws(() => calculate(file({ adjustments: [adjustment(override)] })));
  for (const override of [{ reason: "" }, { reference: "" }, { evidenceReference: "" }, { reviewed: false }, { eligibilityConfirmed: false }]) {
    const result = calculate(file({ adjustments: [adjustment(override)] }));
    assert.equal(result.lines["104"], 0);
    assert.ok(codes(result).includes("adjustment_review_required"));
  }
  const rebate = calculate(file({ adjustments: [adjustment({ kind: "rebate", line: "111" })] }));
  assert.equal(rebate.lines["111"], 0);
  assert.ok(codes(rebate).includes("rebate_application_required"));
  assert.ok(codes(calculate(file({ adjustments: [adjustment({ date: "2024-12-31" })] }))).includes("adjustment_outside_period"));
});

test("prior ITC deadline uses both current preparation and intended filing with no arbitrary four-year assumption", () => {
  const prior = adjustment({ kind: "prior_itc", line: "106", originalPeriodEnd: "2019-12-31", claimDeadline: "2026-11-01", previouslyClaimed: false, amountCents: 177 });
  assert.equal(calculate(file({ adjustments: [prior] })).lines["106"], 177);
  for (const override of [{ claimDeadline: "2026-10-27" }, { claimDeadline: "2026-10-31" }, { previouslyClaimed: true }, { originalPeriodEnd: undefined }, { claimDeadline: undefined }]) {
    const input = { ...prior, ...override }; for (const key of Object.keys(input)) if (input[key] === undefined) delete input[key];
    const result = calculate(file({ adjustments: [input] }));
    assert.equal(result.lines["106"], 0);
    assert.ok(result.issues.length > 0);
  }
  assert.throws(() => calculate(file({ adjustments: [{ ...prior, claimDeadline: "2026-02-30" }] })));
});

test("bad debt writeoff/recovery uses original tax/gross fraction and reviewed history rather than an unpaid invoice", () => {
  const writeoff = adjustment({ kind: "bad_debt_writeoff", line: "107", amountCents: 101, originalGrossCents: 10500, originalTaxCents: 500, affectedGrossCents: 2111, originalPeriodEnd: "2025-06-30", previouslyClaimed: false, claimDeadline: "2026-11-01", reason: "Original tax accounted/remitted; arm's-length debt actually written off; eligible claim deadline reviewed" });
  assert.equal(calculate(file({ adjustments: [writeoff] })).lines["107"], 101);
  const recovery = { ...writeoff, kind: "bad_debt_recovery", line: "104", previouslyClaimed: true };
  assert.equal(calculate(file({ adjustments: [recovery] })).lines["104"], 101);
  for (const override of [{ amountCents: 100 }, { affectedGrossCents: 10501 }, { originalGrossCents: 0 }, { previouslyClaimed: true }]) {
    const result = calculate(file({ adjustments: [{ ...writeoff, ...override }] }));
    assert.equal(result.lines["107"], 0);
    assert.ok(codes(result).includes("bad_debt_review_required"));
  }
  assert.equal(calculate(file({ entries: [entry({ settlementType: "unpaid" })] })).lines["107"], 0);
});

test("signed net/refund and all worksheet invariants hold over independent integer input tables", () => {
  for (let index = 0; index < 60; index++) {
    const salesNet = index * 200, purchaseNet = (60 - index) * 200;
    const result = calculate(file({ entries: [entry({ netCents: salesNet, taxCents: index * 10, grossCents: salesNet + index * 10 }), entry({ kind: "purchase", id: "p1", documentNumber: "BILL-1", netCents: purchaseNet, taxCents: (60 - index) * 10, grossCents: purchaseNet + (60 - index) * 10 })] }));
    const l = result.lines, expectedNet = index * 10 - (60 - index) * 10;
    assert.equal(l["109"], expectedNet);
    assert.equal(l["105"], l["103"] + l["104"]);
    assert.equal(l["108"], l["106"] + l["107"]);
    assert.equal(l["112"], l["110"] + l["111"]);
    assert.equal(l["113A"], l["109"] - l["112"]);
    assert.equal(l["113B"], l["205"] + l["405"]);
    assert.equal(l["113C"], l["113A"] + l["113B"]);
    assert.equal(l["115"] - l["114"], expectedNet);
    assert.equal(l["114"], Math.max(-expectedNet, 0));
    assert.equal(l["101"] % 100, 0);
  }
});

test("operator-confirmed monthly/quarterly/custom 2025 periods are supported without assuming reporting frequency", () => {
  for (const [reportingFrequency, periodStart, periodEnd] of [["monthly", "2025-06-01", "2025-06-30"], ["quarterly", "2025-04-01", "2025-06-30"], ["custom", "2025-05-15", "2025-06-15"]]) assert.deepEqual(calculate(file({ profile: profile({ reportingFrequency, periodStart, periodEnd }), entries: [entry()] })).issues, []);
  for (const override of [{ reportingFrequency: "" }, { periodConfirmed: false }, { periodStart: "2025-12-31", periodEnd: "2025-01-01" }, { intendedFilingDate: "2025-06-01" }]) assert.ok(calculate(file({ profile: profile(override) })).issues.length > 0);
  assert.throws(() => calculate(file({ profile: profile({ reportingFrequency: "weekly" }) })));
});

test("2025 fiscal periods may start in 2024 while frequency limits prevent annual data being treated as quarterly", () => {
  const fiscal = profile({ periodStart: "2024-07-01", periodEnd: "2025-06-30", reportingFrequency: "annual" });
  assert.deepEqual(calculate(file({ profile: fiscal, entries: [entry({ taxDate: "2024-12-01" })] })).issues, []);
  for (const override of [{ reportingFrequency: "quarterly" }, { reportingFrequency: "monthly" }, { periodStart: "2024-06-01" }]) assert.ok(codes(calculate(file({ profile: { ...fiscal, ...override } }))).includes("profile_scope_unsupported"));
  assert.ok(codes(calculate(file({ profile: profile({ registrationDate: "2026-01-01" }) }))).includes("registration_after_period"));
});

test("ordinary tax and ITC overrides cannot bypass the statutory 5%, operating allocation or meal limits", () => {
  const overTax = calculate(file({ entries: [entry({ kind: "purchase", taxCents: 600, grossCents: 10600, reportableTaxCents: 600, reviewReason: "Overcharged invoice reviewed" })] }));
  assert.ok(codes(overTax).includes("reportable_tax_overstated"));
  assert.equal(overTax.lines["106"], 500);
  for (const [expenseCategory, businessUseBps, expected] of [["operating", 5000, 250], ["operating", 1000, 0], ["meals", 10000, 250]]) {
    const result = calculate(file({ entries: [entry({ kind: "purchase", expenseCategory, businessUseBps, reviewedItcCents: 500, specialCaseReviewed: true, reviewReason: "Unexplained larger ITC" })] }));
    assert.ok(codes(result).includes("itc_exceeds_ordinary_limit"));
    assert.equal(result.lines["106"], expected);
  }
});

test("external credit caps use canonical original references and also cap aggregate revenue reductions", () => {
  const original = credit({ id: "cn-1", documentNumber: "CN-1", specialCase: "cross_year_credit", specialCaseReviewed: true, reportableTaxCents: 300, creditOriginalTaxCents: 500, creditOriginalGrossCents: 10500, creditOriginalDate: "2024-12-01", creditTaxPreviouslyAccountedCents: 500, netCents: 6000, taxCents: 300, grossCents: 6300 });
  const next = { ...original, id: "cn-2", documentNumber: "CN-2", party: "SYNTHETIC SUPPLIER", creditReference: "inv-1" };
  const tax = calculate(file({ entries: [original, next] }));
  assert.equal(tax.lines["107"], 300);
  assert.ok(codes(tax).includes("credit_exceeds_original_tax"));
  const revenue = calculate(file({ entries: [{ ...original, taxCents: 0, reportableTaxCents: 0, grossCents: 6000, creditRevenueCents: 6000 }, { ...next, taxCents: 0, reportableTaxCents: 0, grossCents: 6000, creditRevenueCents: 6000 }] }));
  assert.equal(revenue.revenueCents, -6000);
  assert.ok(codes(revenue).includes("credit_revenue_exceeds_original"));
});

test("adjustments cannot double-claim one reference under different kinds and explicit null attestations are invalid", () => {
  const prior = adjustment({ kind: "prior_itc", line: "106", originalPeriodEnd: "2024-12-31", claimDeadline: "2026-11-01", previouslyClaimed: false });
  const result = calculate(file({ adjustments: [prior, { ...prior, id: "a2", kind: "special_asset_itc" }] }));
  assert.equal(result.lines["106"], 100);
  assert.ok(codes(result).includes("duplicate_adjustment_source"));
  assert.throws(() => calculate(file({ attestations: null })));
  assert.throws(() => parseGstMoney("-1", { signed: "yes" }));
});

test("unclaimed purchase-credit tax cannot leave an eligible current claim unreduced without explicit reviewed allocation", () => {
  const purchase = entry({ kind: "purchase", id: "purchase-1", documentNumber: "BILL-1" });
  for (const unclaimedCreditReductionCents of [0, 1, 99]) {
    const result = calculate(file({ entries: [purchase, credit({ kind: "purchase_credit", creditReference: "BILL-1", creditItcPreviouslyClaimedCents: 0, unclaimedCreditReductionCents })] }));
    assert.ok(codes(result).includes("unclaimed_credit_reduction_required"));
  }
  const complete = calculate(file({ entries: [purchase, credit({ kind: "purchase_credit", creditReference: "BILL-1", creditItcPreviouslyClaimedCents: 0, unclaimedCreditReductionCents: 100 })] }));
  assert.deepEqual(complete.issues, []);
  assert.equal(complete.lines["106"], 400);
  const partial = { ...purchase, businessUseBps: 5000 };
  const allocated = calculate(file({ entries: [partial, credit({ kind: "purchase_credit", creditReference: "BILL-1", creditItcPreviouslyClaimedCents: 0, unclaimedCreditReductionCents: 0, specialCase: "other", specialCaseReviewed: true, reportableTaxCents: 100, reviewedItcCents: 0, reviewReason: "Reviewed credit is wholly allocated to the non-commercial component; eligible claim is unchanged" })] }));
  assert.deepEqual(allocated.issues, []);
  assert.equal(allocated.lines["106"], 250);
});

test("source/adjustment overlap canonicalizes case and surrounding whitespace consistently", () => {
  const purchase = entry({ kind: "purchase" });
  for (const reference of ["inv-1", " INV-1 ", "source-1", " SOURCE-1 "]) {
    const result = calculate(file({ entries: [purchase], adjustments: [adjustment({ kind: "special_asset_itc", line: "106", reference, amountCents: 500 })] }));
    assert.equal(result.lines["106"], 500);
    assert.ok(codes(result).includes("duplicate_adjustment_source"));
  }
});

test("sales credits and bad-debt writeoffs share original tax capacity for known and external original invoices", () => {
  const writeoff = adjustment({ kind: "bad_debt_writeoff", line: "107", reference: " inv-1 ", amountCents: 500, originalGrossCents: 10500, originalTaxCents: 500, affectedGrossCents: 10500, originalPeriodEnd: "2025-06-30", previouslyClaimed: false, claimDeadline: "2026-11-01", reason: "Original tax remitted; arm's-length debt written off; source period/deadline checked" });
  const fullCredit = credit({ netCents: 10000, taxCents: 500, grossCents: 10500 });
  const known = calculate(file({ entries: [entry(), fullCredit], adjustments: [writeoff] }));
  assert.equal(known.lines["107"], 500);
  assert.equal(known.lines["114"], 0);
  assert.ok(codes(known).includes("deduction_exceeds_original_tax"));
  const externalCredit = { ...fullCredit, specialCase: "cross_year_credit", specialCaseReviewed: true, reportableTaxCents: 500, creditOriginalTaxCents: 500, creditOriginalGrossCents: 10500, creditOriginalDate: "2024-12-01", creditTaxPreviouslyAccountedCents: 500 };
  const external = calculate(file({ entries: [externalCredit], adjustments: [{ ...writeoff, originalPeriodEnd: "2024-12-31" }] }));
  assert.equal(external.lines["107"], 500);
  assert.ok(codes(external).includes("deduction_exceeds_original_tax"));
  const remaining = calculate(file({ entries: [entry(), credit({ netCents: 5000, taxCents: 250, grossCents: 5250 })], adjustments: [{ ...writeoff, reference: "SOURCE-1", amountCents: 250, affectedGrossCents: 5250 }] }));
  assert.deepEqual(remaining.issues, []);
  assert.equal(remaining.lines["107"], 500);
});

test("credit special cases require affirmative review and explicit return tax amounts", () => {
  for (const override of [{ specialCase: "other" }, { specialCase: "other", specialCaseReviewed: true }, { specialCase: "other", reportableTaxCents: 100 }]) {
    const result = calculate(file({ entries: [entry(), credit(override)] }));
    assert.equal(result.lines["107"], 0);
    assert.ok(codes(result).includes("special_case_review_required"));
  }
  const reviewed = calculate(file({ entries: [entry(), credit({ specialCase: "other", specialCaseReviewed: true, reportableTaxCents: 100 })] }));
  assert.deepEqual(reviewed.issues, []);
  assert.equal(reviewed.lines["107"], 100);
});

test("sales provenance omissions block readiness while preserving GST collectible and recorded cash", () => {
  for (const [field, value, code] of [["party", "", "source_party_required"], ["documentDate", undefined, "source_document_date_required"], ["documentNumber", "", "source_document_number_required"], ["evidenceReference", "", "source_evidence_required"], ["evidenceVerified", false, "source_evidence_required"]]) {
    const sale = entry({ [field]: value }); if (value === undefined) delete sale[field];
    const result = calculate(file({ entries: [sale] }));
    assert.ok(codes(result).includes(code), field);
    assert.equal(result.lines["103"], 500);
    assert.equal(result.entryResults[0].recordedGrossCents, 10500);
    assert.ok(result.entryResults[0].issues.some(issue => issue.code === code && issue.entryId === sale.id));
  }
});

test("credit classifications cannot omit explicit tax treatment or bypass reviewed-other eligibility gates", () => {
  const missing = credit(); delete missing.taxCode;
  const unclassified = calculate(file({ entries: [entry(), missing] }));
  assert.equal(unclassified.lines["107"], 0);
  assert.ok(codes(unclassified).includes("tax_classification_required"));
  const unreviewed = calculate(file({ entries: [entry(), credit({ taxCode: "reviewed_other", reportableTaxCents: 100 })] }));
  assert.equal(unreviewed.lines["107"], 0);
  assert.ok(codes(unreviewed).includes("special_case_review_required"));
  const reviewed = calculate(file({ entries: [entry(), credit({ taxCode: "reviewed_other", specialCaseReviewed: true, reportableTaxCents: 100 })] }));
  assert.deepEqual(reviewed.issues, []);
  assert.equal(reviewed.lines["107"], 100);
});

test("external manual and bad-debt adjustments cannot deduct the same canonical source in either order", () => {
  const manual = adjustment({ kind: "manual", line: "107", reference: "INV-1", amountCents: 500 });
  const writeoff = adjustment({ id: "writeoff-1", kind: "bad_debt_writeoff", line: "107", reference: " inv-1 ", amountCents: 500, originalGrossCents: 10500, originalTaxCents: 500, affectedGrossCents: 10500, originalPeriodEnd: "2024-12-31", previouslyClaimed: false, claimDeadline: "2026-11-01", reason: "Original tax remitted; arm's-length debt actually written off; original period and deadline reviewed" });
  for (const adjustments of [[manual, writeoff], [writeoff, manual]]) {
    const result = calculate(file({ adjustments }));
    assert.equal(result.lines["107"], 500);
    assert.ok(codes(result).includes("duplicate_adjustment_source"));
  }
});

test("one canonical external source cannot fund additions under any other adjustment kind", () => {
  const first = adjustment({ kind: "manual", line: "107", reference: "SOURCE-1" });
  for (const [kind, line] of [["manual", "104"], ["prior_itc", "106"], ["pre_registration_itc", "106"], ["special_asset_itc", "106"], ["bad_debt_writeoff", "107"], ["bad_debt_recovery", "104"], ["instalment", "110"], ["rebate", "111"], ["real_property", "205"], ["self_assessment", "405"]]) {
    const second = adjustment({ id: "second-1", kind, line, reference: " source-1 ", originalGrossCents: 10500, originalTaxCents: 500, affectedGrossCents: 2100, originalPeriodEnd: "2024-12-31", claimDeadline: "2026-11-01", previouslyClaimed: kind === "bad_debt_recovery", rebateForm: "GST189 permitted application", applicationPrepared: true });
    const result = calculate(file({ adjustments: [first, second] }));
    assert.equal(result.lines["107"], 100, kind);
    if (line !== "107") assert.equal(result.lines[line], 0, kind);
    assert.ok(codes(result).includes("duplicate_adjustment_source"), kind);
  }
});

test("bad-debt recoveries validate known original tax, gross and original reporting period without consuming deduction capacity", () => {
  const recovery = adjustment({ kind: "bad_debt_recovery", line: "104", reference: "source-1", amountCents: 500, originalGrossCents: 10500, originalTaxCents: 500, affectedGrossCents: 10500, originalPeriodEnd: "2025-06-30", previouslyClaimed: true, reason: "Recovery of an earlier eligible deduction; source period and original tax history reviewed" });
  const combined = calculate(file({ entries: [entry(), credit({ netCents: 10000, taxCents: 500, grossCents: 10500 })], adjustments: [recovery] }));
  assert.deepEqual(combined.issues, []);
  assert.equal(combined.lines["104"], 500);
  assert.equal(combined.lines["107"], 500);
  for (const override of [{ originalPeriodEnd: "2024-12-31" }, { originalTaxCents: 1000, originalGrossCents: 21000, affectedGrossCents: 21000, amountCents: 1000 }, { originalGrossCents: 21000, affectedGrossCents: 21000 }]) {
    const result = calculate(file({ entries: [entry()], adjustments: [{ ...recovery, ...override }] }));
    assert.equal(result.lines["104"], 0);
    assert.ok(codes(result).includes("bad_debt_original_mismatch"));
  }
  const external = calculate(file({ adjustments: [{ ...recovery, reference: "EXTERNAL-1", originalPeriodEnd: "2024-12-31" }] }));
  assert.deepEqual(external.issues, []);
  assert.equal(external.lines["104"], 500);
});

test("bad-debt original references cannot silently reinterpret purchase or credit record IDs as external sales", () => {
  for (const kind of ["purchase", "sales_credit", "purchase_credit"]) {
    const source = entry({ kind });
    for (const [adjustmentKind, line] of [["bad_debt_writeoff", "107"], ["bad_debt_recovery", "104"]]) {
      const result = calculate(file({ entries: [source], adjustments: [adjustment({ kind: adjustmentKind, line, reference: "SOURCE-1", amountCents: 500, originalGrossCents: 10500, originalTaxCents: 500, affectedGrossCents: 10500, originalPeriodEnd: "2025-06-30", previouslyClaimed: adjustmentKind === "bad_debt_recovery", claimDeadline: "2026-11-01" })] }));
      assert.equal(result.lines[line], 0, `${kind} / ${adjustmentKind}`);
      assert.ok(codes(result).includes("bad_debt_original_type_unsupported"), `${kind} / ${adjustmentKind}`);
    }
  }
});

test("supplied source, evidence, adjustment and file IDs use a strict bounded opaque identifier grammar", () => {
  const invalidIds = ["../outside", "/absolute", "nested/id", "dot.id", "colon:id", "id ", " id", "x".repeat(101), "", 1, null];
  for (const id of invalidIds) {
    assert.throws(() => normalizeGstEntry(entry({ id })), undefined, `entry ${String(id)}`);
    assert.throws(() => calculate(file({ id })), undefined, `file ${String(id)}`);
    assert.throws(() => calculate(file({ adjustments: [adjustment({ id })] })), undefined, `adjustment ${String(id)}`);
    if (id !== "") assert.throws(() => normalizeGstEntry(entry({ evidenceId: id })), undefined, `evidence ${String(id)}`);
  }
  assert.equal(normalizeGstEntry(entry({ id: "A_1-z", evidenceId: "Doc_1-a" })).evidenceId, "Doc_1-a");
  assert.deepEqual(calculate(file({ id: "A_1-z", entries: [entry({ evidenceId: "" })] })).issues, []);
});

test("supplied file revision/status are validated while absent file metadata remains valid for pure drafts", () => {
  for (const revision of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1", null, NaN]) assert.throws(() => calculate(file({ revision })));
  for (const status of ["ready", "", "APPROVED", 1, null]) assert.throws(() => calculate(file({ status })));
  assert.deepEqual(calculate(file({ revision: 1, status: "draft" })).issues, []);
  assert.deepEqual(calculate(file({ revision: Number.MAX_SAFE_INTEGER, status: "approved" })).issues, []);
  assert.deepEqual(calculate(file()).issues, []);
});
