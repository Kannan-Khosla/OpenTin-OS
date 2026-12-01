import test from "node:test";
import assert from "node:assert/strict";
import { normalizeGstAccount, normalizeGstBankRow, normalizeGstMatch, reconcileGst } from "../server/gst-reconciliation.mjs";

const account = overrides => ({ id: "bank-1", name: "Business chequing", type: "bank", periodStart: "2025-01-01", periodEnd: "2025-12-31", openingCents: 0, closingCents: 10500, ...overrides });
const bank = overrides => ({ id: "row-1", accountId: "bank-1", date: "2025-06-01", reference: "DEP-1", amountCents: 10500, classification: "unresolved", ...overrides });
const entry = overrides => ({ id: "sale-1", kind: "sale", party: "Customer", documentNumber: "INV-1", netCents: 10000, taxCents: 500, otherTaxCents: 0, grossCents: 10500, ...overrides });
const match = (bankRowId = "row-1", allocations = [{ entryId: "sale-1", amountCents: 10500 }]) => ({ bankRowId, allocations });
const file = overrides => ({ profile: { periodStart: "2025-01-01", periodEnd: "2025-12-31" }, attestations: { bankAccountsComplete: true }, accounts: [account()], bankRows: [bank()], entries: [entry()], matches: [match()], ...overrides });
const codes = result => result.issues.map(issue => issue.code);
const has = (input, code) => assert.ok(codes(reconcileGst(input)).includes(code), code);

test("strict normalizers preserve signed cents and trim text without mutating input", () => {
  const original = account({ name: " Chequing ", openingCents: -100, closingCents: -100 });
  const before = structuredClone(original);
  assert.equal(normalizeGstAccount(original).name, "Chequing");
  assert.deepEqual(original, before);
  assert.equal(normalizeGstBankRow(bank({ amountCents: -125 })).amountCents, -125);
  assert.deepEqual(normalizeGstMatch(match()), match());
  assert.deepEqual(normalizeGstMatch(match("row-1", [])), match("row-1", []));
});

test("account normalizer rejects unknown fields, IDs, impossible dates, reversed periods and unsafe balances", () => {
  for (const override of [{ extra: 1 }, { id: "../bank" }, { name: "" }, { type: "cash" }, { openingCents: "0" }, { closingCents: 0.1 }, { openingCents: Number.MAX_SAFE_INTEGER + 1 }, { periodStart: "2025-02-29" }, { periodEnd: "2024-12-31" }]) assert.throws(() => normalizeGstAccount(account(override)));
  for (const input of [null, [], {}, "bank"]) assert.throws(() => normalizeGstAccount(input));
});

test("bank normalizer requires financial fields and validates classifications and explicit review booleans", () => {
  for (const override of [{ accountId: "" }, { reference: "" }, { date: "2025-06-31" }, { amountCents: NaN }, { amountCents: null }, { classification: "business" }, { reviewed: "true" }, { reason: {} }, { extra: true }]) assert.throws(() => normalizeGstBankRow(bank(override)));
  const draft = normalizeGstBankRow({ accountId: "bank-1", date: "2025-01-01", reference: "X", amountCents: 0 });
  assert.equal(draft.classification, "unresolved");
});

test("an explicitly null classification is rejected rather than silently becoming unresolved", () => {
  assert.throws(() => normalizeGstBankRow(bank({ classification: null })));
});

for (const collection of ["accounts", "bankRows", "entries", "matches"]) {
  test(`an explicit null ${collection} collection produces a file validation blocker`, () => {
    const result = reconcileGst(file({ accounts: [], bankRows: [], entries: [], matches: [], [collection]: null }));
    assert.deepEqual(result.issues, [{ code: "invalid_reconciliation_file", message: `${collection} must be an array.` }]);
  });
}

test("omitted and explicitly undefined collections retain empty-draft compatibility", () => {
  const draft = { profile: { periodStart: "2025-01-01", periodEnd: "2025-12-31" }, attestations: { bankAccountsComplete: true } };
  assert.deepEqual(reconcileGst(draft).issues, []);
  assert.deepEqual(reconcileGst({ ...draft, accounts: undefined, bankRows: undefined, entries: undefined, matches: undefined }).issues, []);
});

test("match normalizer validates nested fields, identifiers and exact signed amounts", () => {
  for (const input of [{ ...match(), extra: true }, { bankRowId: "bad/id", allocations: [] }, { bankRowId: "row-1", allocations: {} }, match("row-1", [{ entryId: "bad/id", amountCents: 1 }]), match("row-1", [{ entryId: "sale-1", amountCents: "1" }]), match("row-1", [{ entryId: "sale-1", amountCents: Infinity }]), match("row-1", [{ entryId: "sale-1", amountCents: 1, id: "extra" }])]) assert.throws(() => normalizeGstMatch(input));
});

test("exact balanced allocations expose useful cents totals and leave the entire file unchanged", () => {
  const input = file(), before = structuredClone(input), result = reconcileGst(input);
  assert.deepEqual(result.issues, []);
  assert.equal(result.accounts[0].movementCents, 10500);
  assert.equal(result.accounts[0].expectedClosingCents, 10500);
  assert.equal(result.accounts[0].varianceCents, 0);
  assert.equal(result.bankRows[0].allocatedCents, 10500);
  assert.equal(result.bankRows[0].remainingCents, 0);
  assert.equal(result.entries[0].signedGrossCents, 10500);
  assert.equal(result.entries[0].remainingCents, 0);
  assert.equal(result.totals.bankAllocatedCents, 10500);
  assert.equal(result.totals.sourceAllocatedCents, 10500);
  assert.deepEqual(input, before);
  result.bankRows[0].reference = "changed result";
  assert.equal(input.bankRows[0].reference, "DEP-1");
});

test("opening plus all statement movements must equal closing independently of allocations", () => {
  const result = reconcileGst(file({ accounts: [account({ openingCents: -200, closingCents: 10400 })] }));
  assert.equal(result.accounts[0].expectedClosingCents, 10300);
  assert.equal(result.accounts[0].varianceCents, 100);
  assert.ok(codes(result).includes("statement_balance_mismatch"));
});

test("every declared account must cover the reporting period and rows must lie within its statement period", () => {
  has(file({ accounts: [account({ periodStart: "2025-02-01" })] }), "statement_period_incomplete");
  has(file({ accounts: [account({ periodEnd: "2025-11-30" })] }), "statement_period_incomplete");
  has(file({ bankRows: [bank({ date: "2024-12-31" })] }), "bank_row_outside_statement");
  has(file({ profile: {} }), "reporting_period_required");
});

test("incomplete bank completeness confirmation and missing statement accounts remain blockers", () => {
  has(file({ attestations: {} }), "bank_completeness_required");
  has(file({ accounts: [], bankRows: [] }), "missing_bank_row");
  has(file({ accounts: [] }), "missing_account");
});

test("zero accounts can reconcile only with completeness and reviewed source settlements", () => {
  const input = file({ accounts: [], bankRows: [], matches: [], entries: [entry({ settlementType: "cash", settlementReason: "Reviewed retained cash book", settlementReviewed: true })] });
  assert.deepEqual(reconcileGst(input).issues, []);
  has({ ...input, attestations: {} }, "bank_completeness_required");
  has({ ...input, entries: [entry()] }, "source_settlement_required");
});

test("split and partial receipts keep exact remainders until reviewed settlement explains them", () => {
  const input = file({ accounts: [account({ closingCents: 7000 })], bankRows: [bank({ amountCents: 3000 }), bank({ id: "row-2", reference: "DEP-2", amountCents: 4000 })], matches: [match("row-1", [{ entryId: "sale-1", amountCents: 3000 }]), match("row-2", [{ entryId: "sale-1", amountCents: 4000 }])] });
  const result = reconcileGst(input);
  assert.equal(result.entries[0].allocatedCents, 7000);
  assert.equal(result.entries[0].remainingCents, 3500);
  assert.ok(codes(result).includes("source_settlement_required"));
  assert.deepEqual(reconcileGst({ ...input, entries: [entry({ settlementType: "unpaid", settlementReason: "Balance outstanding", settlementReviewed: true })] }).issues, []);
});

test("all source kinds use original recorded gross and the specified cash direction", () => {
  for (const [kind, sign] of [["sale", 1], ["other_revenue", 1], ["purchase_credit", 1], ["purchase", -1], ["sales_credit", -1]]) {
    const result = reconcileGst(file({ entries: [entry({ kind })], accounts: [account({ closingCents: sign * 10500 })], bankRows: [bank({ amountCents: sign * 10500 })], matches: [match("row-1", [{ entryId: "sale-1", amountCents: sign * 10500 }])] }));
    assert.deepEqual(result.issues, [], kind);
    assert.equal(result.entries[0].signedGrossCents, sign * 10500);
  }
});

test("grouped net receipts allow a sale larger than the deposit plus an outgoing fee", () => {
  const result = reconcileGst(file({ accounts: [account({ closingCents: 10200 })], bankRows: [bank({ amountCents: 10200 })], entries: [entry(), entry({ id: "fee", kind: "purchase", documentNumber: "FEE-1", netCents: 300, taxCents: 0, grossCents: 300 })], matches: [match("row-1", [{ entryId: "sale-1", amountCents: 10500 }, { entryId: "fee", amountCents: -300 }])] }));
  assert.deepEqual(result.issues, []);
  assert.equal(result.bankRows[0].allocatedCents, 10200);
});

test("grouped net purchases allow an offsetting purchase credit", () => {
  const result = reconcileGst(file({ accounts: [account({ closingCents: -3150 })], bankRows: [bank({ amountCents: -3150 })], entries: [entry({ id: "purchase", kind: "purchase", netCents: 4000, taxCents: 200, grossCents: 4200 }), entry({ id: "credit", kind: "purchase_credit", documentNumber: "CN-1", netCents: 1000, taxCents: 50, grossCents: 1050 })], matches: [match("row-1", [{ entryId: "purchase", amountCents: -4200 }, { entryId: "credit", amountCents: 1050 }])] }));
  assert.deepEqual(result.issues, []);
});

test("unallocated bank remainders require a permitted classification plus affirmative review and reason", () => {
  const input = file({ matches: [], entries: [] });
  has(input, "bank_remainder_unresolved");
  for (const classification of ["personal", "transfer", "non_gst"]) {
    assert.deepEqual(reconcileGst({ ...input, bankRows: [bank({ classification, reason: "Reviewed statement classification", reviewed: true })] }).issues, []);
    has({ ...input, bankRows: [bank({ classification, reason: "", reviewed: true })] }, "bank_remainder_unresolved");
    has({ ...input, bankRows: [bank({ classification, reason: "Reviewed", reviewed: false })] }, "bank_remainder_unresolved");
  }
});

test("partly allocated bank rows can classify only their remaining portion", () => {
  const result = reconcileGst(file({ entries: [entry({ netCents: 5000, taxCents: 250, grossCents: 5250 })], matches: [match("row-1", [{ entryId: "sale-1", amountCents: 5250 }])], bankRows: [bank({ classification: "personal", reason: "Reviewed personal portion", reviewed: true })] }));
  assert.deepEqual(result.issues, []);
  assert.equal(result.bankRows[0].remainingCents, 5250);
});

test("unallocated sources accept only explicitly reviewed settlement explanations", () => {
  const input = file({ accounts: [], bankRows: [], matches: [] });
  for (const settlementType of ["unpaid", "cash", "outside_period", "noncash"]) assert.deepEqual(reconcileGst({ ...input, entries: [entry({ settlementType, settlementReason: "Reviewed explanation", settlementReviewed: true })] }).issues, []);
  for (const override of [{ settlementType: "unresolved", settlementReason: "Explanation", settlementReviewed: true }, { settlementType: "unpaid", settlementReason: "", settlementReviewed: true }, { settlementType: "unpaid", settlementReason: "Explanation", settlementReviewed: false }]) has({ ...input, entries: [entry(override)] }, "source_settlement_required");
});

test("bad signs and bank/source overallocations remain blockers even with reviewed explanations", () => {
  has(file({ matches: [match("row-1", [{ entryId: "sale-1", amountCents: -10500 }])] }), "allocation_direction_mismatch");
  has(file({ entries: [entry({ settlementType: "unpaid", settlementReason: "Reviewed", settlementReviewed: true })], bankRows: [bank({ classification: "personal", reason: "Reviewed", reviewed: true })], matches: [match("row-1", [{ entryId: "sale-1", amountCents: 10501 }])] }), "source_overallocated");
  has(file({ bankRows: [bank({ amountCents: 5000 })], accounts: [account({ closingCents: 5000 })] }), "bank_overallocated");
  has(file({ bankRows: [bank({ amountCents: -10500 })], accounts: [account({ closingCents: -10500 })] }), "bank_allocation_direction_mismatch");
});

test("aggregate allocations across several rows cannot exceed one source's gross", () => {
  has(file({ bankRows: [bank(), bank({ id: "row-2", reference: "DEP-2" })], accounts: [account({ closingCents: 21000 })], matches: [match(), match("row-2")] }), "source_overallocated");
});

test("stale source gross creates a visible over-allocation instead of preserving old reconciliation", () => {
  has(file({ entries: [entry({ netCents: 9000, taxCents: 450, grossCents: 9450 })] }), "source_overallocated");
});

test("missing relationships and IDs are issues rather than discarded drafts", () => {
  has(file({ bankRows: [bank({ accountId: "missing" })] }), "missing_account");
  has(file({ matches: [match("missing")] }), "missing_bank_row");
  has(file({ matches: [match("row-1", [{ entryId: "missing", amountCents: 10500 }])] }), "missing_source");
  for (const [field, value, code] of [["accounts", [account({ id: undefined })], "account_id_required"], ["bankRows", [bank({ id: undefined })], "bank_row_id_required"], ["entries", [entry({ id: undefined })], "source_id_required"]]) {
    const clean = value.map(row => Object.fromEntries(Object.entries(row).filter(([, value]) => value !== undefined)));
    has(file({ [field]: clean }), code);
  }
});

test("duplicate account names, row/source IDs, source keys, references and allocations cannot silently reconcile", () => {
  has(file({ accounts: [account(), account({ id: "bank-2" })] }), "duplicate_account_name");
  has(file({ accounts: [account(), account({ name: "Other" })] }), "duplicate_account_id");
  has(file({ bankRows: [bank(), bank({ reference: "Other" })] }), "duplicate_bank_row_id");
  has(file({ bankRows: [bank(), bank({ id: "row-2", reference: " dep-1 " })] }), "duplicate_bank_row");
  has(file({ entries: [entry(), entry({ documentNumber: "Other" })] }), "duplicate_source_id");
  has(file({ entries: [entry(), entry({ id: "sale-2", party: " customer ", documentNumber: " inv-1 " })] }), "duplicate_source");
  has(file({ matches: [match(), match()] }), "duplicate_bank_match");
  has(file({ matches: [match("row-1", [{ entryId: "sale-1", amountCents: 5000 }, { entryId: "sale-1", amountCents: 5500 }])] }), "duplicate_allocation");
});

test("invalid stored financial records are visible issues and unsafe sums never become rounded cents", () => {
  has(file({ bankRows: [bank({ amountCents: Number.MAX_SAFE_INTEGER + 1 })] }), "invalid_bank_row");
  has(file({ entries: [entry({ grossCents: 1 })] }), "invalid_source");
  const max = Number.MAX_SAFE_INTEGER;
  const result = reconcileGst(file({ accounts: [account({ openingCents: max, closingCents: max })], bankRows: [bank({ amountCents: max }), bank({ id: "row-2", reference: "DEP-2", amountCents: 1 })], entries: [], matches: [] }));
  assert.ok(codes(result).includes("unsafe_reconciliation_total"));
  assert.equal(result.accounts[0].movementCents, null);
  assert.equal(result.accounts[0].expectedClosingCents, null);
  assert.equal(result.totals.movementCents, null);
});

test("BigInt intermediate cancellation preserves an exactly safe final net movement", () => {
  const max = Number.MAX_SAFE_INTEGER;
  const result = reconcileGst(file({ accounts: [account({ closingCents: max })], entries: [], matches: [], bankRows: [bank({ amountCents: max, classification: "non_gst", reason: "Reviewed", reviewed: true }), bank({ id: "row-2", reference: "B", amountCents: max, classification: "transfer", reason: "Reviewed", reviewed: true }), bank({ id: "row-3", reference: "C", amountCents: -max, classification: "transfer", reason: "Reviewed", reviewed: true })] }));
  assert.deepEqual(result.issues, []);
  assert.equal(result.totals.movementCents, max);
});

test("opposite unresolved sources and bank movements cannot hide in zero net totals", () => {
  const result = reconcileGst(file({ accounts: [account({ closingCents: 0 })], bankRows: [bank(), bank({ id: "row-2", reference: "PAY-2", amountCents: -10500 })], entries: [entry(), entry({ id: "purchase", kind: "purchase" })], matches: [] }));
  assert.equal(result.totals.bankRemainingCents, 0);
  assert.equal(result.totals.sourceRemainingCents, 0);
  assert.equal(result.issues.filter(issue => issue.code === "bank_remainder_unresolved").length, 2);
  assert.equal(result.issues.filter(issue => issue.code === "source_settlement_required").length, 2);
});

test("a grouped deposit with a reversed remainder still fails bank capacity despite reviewed classification", () => {
  const result = reconcileGst(file({ accounts: [account({ closingCents: 10000 })], bankRows: [bank({ amountCents: 10000, classification: "personal", reason: "Reviewed", reviewed: true })], entries: [entry(), entry({ id: "fee", kind: "purchase", documentNumber: "FEE", netCents: 300, taxCents: 0, grossCents: 300 })], matches: [match("row-1", [{ entryId: "sale-1", amountCents: 10500 }, { entryId: "fee", amountCents: -300 }])] }));
  assert.equal(result.bankRows[0].remainingCents, -200);
  assert.ok(codes(result).includes("bank_overallocated"));
});

test("allocation aggregates use BigInt and expose an overflow blocker instead of rounded output", () => {
  const max = Number.MAX_SAFE_INTEGER;
  const result = reconcileGst(file({ accounts: [account({ closingCents: max })], bankRows: [bank({ amountCents: max })], entries: [entry({ netCents: max, taxCents: 0, grossCents: max })], matches: [match("row-1", [{ entryId: "sale-1", amountCents: max }, { entryId: "sale-1", amountCents: max }])] }));
  assert.ok(codes(result).includes("unsafe_reconciliation_total"));
  assert.ok(codes(result).includes("source_overallocated"));
  assert.equal(result.bankRows[0].allocatedCents, null);
  assert.equal(result.entries[0].allocatedCents, null);
});
