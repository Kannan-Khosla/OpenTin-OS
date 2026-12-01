import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { gstCsvTemplate, previewGstCsv } from "../server/gst-csv.mjs";

const file = overrides => ({ revision: 7, entries: [], bankRows: [], accounts: [{ id: "bank-1", name: "Business chequing" }], ...overrides });
const csv = (row = "sale,100.00,5.00,0.00,105.00,Customer,INV-1") => `kind,net,tax,otherTax,gross,party,documentNumber\r\n${row}\r\n`;
const bankCsv = (row = "Business chequing,2025-06-01,DEP-1,105.00") => `account,date,reference,amount\r\n${row}\r\n`;
const preview = (text = csv(), kind = "entries", original = file()) => previewGstCsv({ kind, csv: text, file: original });

test("templates contain all canonical supported headers and no client sample records", () => {
  const entries = gstCsvTemplate("entries"), bank = gstCsvTemplate("bank");
  assert.ok(entries.endsWith("\r\n"));
  assert.equal(entries.split(/\r?\n/).filter(Boolean).length, 1);
  const headers = entries.trim().split(",");
  for (const key of ["kind", "net", "tax", "otherTax", "gross", "taxDate", "taxCode", "businessUseBps", "creditTaxPreviouslyAccountedAmount", "settlementReviewed"]) assert.ok(headers.includes(key), key);
  assert.ok(!headers.includes("id"));
  assert.ok(!headers.some(key => key.endsWith("Cents")));
  assert.equal(bank, "account,date,reference,description,amount,classification,reason,reviewed\r\n");
  assert.deepEqual(preview(entries).rows, []);
  assert.deepEqual(preview(entries).errors, []);
  assert.throws(() => gstCsvTemplate("sales"));
});

test("preview returns exact canonical cents, revision and SHA256 bound to kind and original UTF8 bytes", () => {
  const text = csv(), result = preview(text);
  assert.equal(result.kind, "entries");
  assert.equal(result.revision, 7);
  assert.equal(result.rows[0].netCents, 10000);
  assert.equal(result.rows[0].taxCents, 500);
  assert.equal(result.rows[0].grossCents, 10500);
  assert.ok(!Object.hasOwn(result.rows[0], "id"));
  assert.ok(!Object.hasOwn(result.rows[0], "taxCode"));
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.duplicates, []);
  assert.equal(result.digest, createHash("sha256").update("entries\0").update(text, "utf8").digest("hex"));
  assert.notEqual(result.digest, preview(`\uFEFF${text}`).digest);
  assert.notEqual(result.digest, preview(text.replaceAll("\r\n", "\n")).digest);
  assert.notEqual(preview("", "entries").digest, preview("", "bank").digest);
});

test("UTF8 BOM, RFC4180 escaped quotes, embedded commas and newlines preserve evidence text", () => {
  const text = '\uFEFFkind,net,tax,otherTax,gross,party,documentNumber,description\r\nsale,100,5,0,105,"Customer, Inc.",INV-1,"First line\r\nSecond ""quoted"" line"\r\n';
  const result = preview(text);
  assert.deepEqual(result.errors, []);
  assert.equal(result.rows[0].party, "Customer, Inc.");
  assert.equal(result.rows[0].description, 'First line\r\nSecond "quoted" line');
});

test("all optional decimal columns map to canonical cents without conflating recorded and reviewed tax", () => {
  const headers = "kind,net,tax,otherTax,gross,reportableTax,reviewedItc,creditTaxPreviouslyAccountedAmount,creditOriginalTax,creditOriginalGross,creditItcPreviouslyClaimed,creditRevenue,unclaimedCreditReduction";
  const result = preview(`${headers}\npurchase_credit,100,5,1,106,4,3,2,5,105,1,10,0.25`);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.rows[0], { kind: "purchase_credit", netCents: 10000, taxCents: 500, otherTaxCents: 100, grossCents: 10600, reportableTaxCents: 400, reviewedItcCents: 300, creditTaxPreviouslyAccountedCents: 200, creditOriginalTaxCents: 500, creditOriginalGrossCents: 10500, creditItcPreviouslyClaimedCents: 100, creditRevenueCents: 1000, unclaimedCreditReductionCents: 25 });
});

test("financially valid incomplete records remain drafts without invented evidence or tax classification", () => {
  const result = preview("kind,net,tax,otherTax,gross,evidenceVerified,taxDate\npurchase,1,0.05,0,1.05,,");
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.rows[0], { kind: "purchase", netCents: 100, taxCents: 5, otherTaxCents: 0, grossCents: 105 });
});

test("CSV booleans accept only explicit true/false or 1/0 case-insensitively", () => {
  for (const [input, expected] of [["true", true], ["FALSE", false], ["TrUe", true], ["1", true], ["0", false]]) {
    const result = preview(`kind,net,tax,otherTax,gross,evidenceVerified\nsale,0,0,0,0,${input}`);
    assert.deepEqual(result.errors, []);
    assert.equal(result.rows[0].evidenceVerified, expected);
  }
  for (const value of ["yes", "no", "2", "=TRUE()", "null"]) assert.equal(preview(`kind,net,tax,otherTax,gross,taxReviewed\nsale,0,0,0,0,${value}`).errors[0].row, 2);
});

test("business-use basis points and dates reject coercion, excess precision and nonexistent dates", () => {
  assert.equal(preview("kind,net,tax,otherTax,gross,businessUseBps\npurchase,0,0,0,0,9000").rows[0].businessUseBps, 9000);
  for (const value of ["10001", "-1", "90.5", "1e3"]) assert.ok(preview(`kind,net,tax,otherTax,gross,businessUseBps\npurchase,0,0,0,0,${value}`).errors.length);
  assert.ok(preview("kind,net,tax,otherTax,gross,taxDate\nsale,0,0,0,0,2025-02-29").errors.length);
});

test("financial columns are required in both header and every row with row-numbered errors", () => {
  for (const header of ["kind,net,tax,otherTax", "net,tax,otherTax,gross", "account,date,amount"]) {
    const result = preview(`${header}\n`, header.startsWith("account") ? "bank" : "entries");
    assert.equal(result.errors[0].row, 1);
  }
  for (const row of ["sale,,5,0,105,Customer,INV-1", "sale,100,,0,105,Customer,INV-1", "sale,100,5,,105,Customer,INV-1", "sale,100,5,0,,Customer,INV-1", ",100,5,0,105,Customer,INV-1"]) {
    const result = preview(csv(row));
    assert.equal(result.errors[0].row, 2);
    assert.equal(result.rows.length, 0);
  }
});

test("exact money validation rejects currency, exponent, numeric commas, whitespace and unsafe or inconsistent amounts", () => {
  for (const amount of ["1.001", "1e2", '"1,000"', "$100", "-100", " 100", "90071992547409.92", "NaN"]) {
    const result = preview(csv(`sale,${amount},5,0,105,Customer,INV-1`));
    assert.equal(result.errors[0].row, 2, amount);
  }
  assert.ok(preview(csv("sale,100,5,0,104.99,Customer,INV-1")).errors.length);
});

test("unknown, duplicate and imported-ID headers fail visibly instead of fuzzy mapping", () => {
  for (const header of ["kind,net,tax,otherTax,gross,wat", "kind,net,tax,otherTax,gross,tax", "kind,net,tax,otherTax,gross,id", "Kind,net,tax,otherTax,gross", "kind,net,tax,otherTax,gross,"]) {
    const result = preview(`${header}\n`);
    assert.equal(result.errors[0].row, 1);
    assert.deepEqual(result.rows, []);
  }
});

test("malformed quoting and record widths fail with the CSV record number including multiline records", () => {
  for (const text of ['kind,net,tax,otherTax,gross\nsale,"100,5,0,105', 'kind,net,tax,otherTax,gross\nsale,10"0,5,0,105', 'kind,net,tax,otherTax,gross\nsale,"100"extra,5,0,105', "kind,net,tax,otherTax,gross\nsale,100,5,0,105,extra"]) {
    const result = preview(text);
    assert.equal(result.errors[0].row, 2);
    assert.match(result.errors[0].message, /quot|column|field/i);
  }
  const result = preview('kind,net,tax,otherTax,gross,description\nsale,100,5,0,105,"line1\nline2"\nsale,100,5,0,wrong,X');
  assert.equal(result.errors[0].row, 3);
  assert.equal(result.rows.length, 1);
});

test("source duplicates are surfaced against existing rows and within a batch without overwriting them", () => {
  const current = file({ entries: [{ id: "existing", kind: "sale", party: " CUSTOMER ", documentNumber: "inv-1" }] });
  const result = preview(csv("sale,100,5,0,105,customer,INV-1\r\nsale,100,5,0,105,Customer,INV-1"), "entries", current);
  assert.equal(result.duplicates.length, 2);
  assert.deepEqual(result.duplicates.map(item => item.row), [2, 3]);
  assert.ok(result.duplicates.every(item => typeof item.message === "string"));
  assert.equal(result.rows.length, 2);
  assert.equal(current.entries.length, 1);
  assert.equal(preview(csv("purchase,100,5,0,105,customer,INV-1"), "entries", current).duplicates.length, 0);
});

test("bank account resolves only by an exact unique name or ID and preserves signed movements", () => {
  for (const value of ["Business chequing", "bank-1"]) {
    const result = preview(bankCsv(`${value},2025-06-01,PAY-1,-42.00`), "bank");
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.rows[0], { accountId: "bank-1", date: "2025-06-01", reference: "PAY-1", amountCents: -4200, classification: "unresolved" });
  }
  for (const value of ["business chequing", "unknown", ""]) assert.equal(preview(bankCsv(`${value},2025-06-01,PAY-1,-42`), "bank").errors[0].row, 2);
  assert.ok(preview(bankCsv(), "bank", file({ accounts: [{ id: "a", name: "Business chequing" }, { id: "b", name: "Business chequing" }] })).errors.length);
  assert.ok(preview(bankCsv("bank-1,2025-06-01,PAY-1,42"), "bank", file({ accounts: [{ id: "bank-1", name: "One" }, { id: "other", name: "bank-1" }] })).errors.length);
});

test("bank duplicates use account ID, date and normalized reference regardless of amount", () => {
  const current = file({ bankRows: [{ id: "old", accountId: "bank-1", date: "2025-06-01", reference: " dep-1 ", amountCents: 1 }] });
  const result = preview(bankCsv("Business chequing,2025-06-01,DEP-1,105\r\nbank-1,2025-06-01,dep-1,5"), "bank", current);
  assert.deepEqual(result.duplicates.map(item => item.row), [2, 3]);
  assert.equal(preview(bankCsv("bank-1,2025-06-02,DEP-1,105"), "bank", current).duplicates.length, 0);
});

test("bank classification, review and reason are explicit canonical facts", () => {
  const result = preview("account,date,reference,description,amount,classification,reason,reviewed\nbank-1,2025-01-01,X,Description,5,personal,Reviewed reason,TRUE", "bank");
  assert.deepEqual(result.errors, []);
  assert.equal(result.rows[0].reviewed, true);
  assert.equal(result.rows[0].classification, "personal");
  assert.ok(preview("account,date,reference,amount,reviewed\nbank-1,2025-01-01,X,5,yes", "bank").errors.length);
  assert.ok(preview(bankCsv("bank-1,2025-02-29,X,5"), "bank").errors.length);
});

test("preview performs no mutation and returned rows share no mutable references with input", () => {
  const original = file(), before = structuredClone(original);
  Object.freeze(original.accounts[0]); Object.freeze(original.accounts); Object.freeze(original);
  const result = preview(bankCsv(), "bank", original);
  assert.deepEqual(original, before);
  result.rows[0].accountId = "changed";
  assert.equal(original.accounts[0].id, "bank-1");
});

test("explicit malformed context collections raise GST validation errors before previewing", () => {
  for (const collection of ["entries", "bankRows", "accounts"]) {
    for (const value of [null, false, "history", {}]) {
      assert.throws(() => preview(csv(), "entries", file({ [collection]: value })), failure => failure.code === "GST_VALIDATION" && failure.status === 400 && failure.message === `${collection} must be an array.`, `${collection}: ${JSON.stringify(value)}`);
    }
  }
});

test("omitted and undefined context collections retain CSV draft compatibility", () => {
  for (const original of [{ revision: 7 }, { revision: 7, entries: undefined, bankRows: undefined, accounts: undefined }]) {
    assert.deepEqual(preview(csv(), "entries", original).errors, []);
    assert.deepEqual(preview(gstCsvTemplate("bank"), "bank", original).errors, []);
  }
});

test("CSV size is capped by UTF8 bytes at 3 MiB before parsing", () => {
  const result = preview(`kind,net,tax,otherTax,gross,description\nsale,0,0,0,0,${"é".repeat(1572864)}`);
  assert.equal(result.rows.length, 0);
  assert.equal(result.errors[0].row, 1);
  assert.match(result.errors[0].message, /3.*MiB|size|bytes/i);
  assert.throws(() => previewGstCsv({ kind: "entries", csv: Buffer.from(csv()), file: file() }));
  assert.throws(() => previewGstCsv({ kind: "other", csv: "", file: file() }));
});

test("delimiter-heavy CSV stops at the canonical column limit with one bounded structural error", () => {
  for (const kind of ["entries", "bank"]) {
    const result = preview(",".repeat(262144), kind);
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0].row, 1);
    assert.match(result.errors[0].message, /column.*limit/i);
    assert.deepEqual(result.rows, []);
    assert.ok(JSON.stringify(result).length < 1024);
  }
});

test("newline-heavy CSV stops at the first record beyond each kind's capacity", () => {
  for (const [kind, lastRecord] of [["entries", 10001], ["bank", 20001]]) {
    const result = preview(`${gstCsvTemplate(kind)}${"\n".repeat(262144)}`, kind);
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0].row, lastRecord + 1);
    assert.match(result.errors[0].message, /record capacity/i);
    assert.deepEqual(result.rows, []);
    assert.ok(JSON.stringify(result).length < 1024);
  }
});

test("unknown header errors identify the column without echoing arbitrary uploaded text", () => {
  const result = preview(`kind,net,tax,otherTax,gross,${"x".repeat(262144)}\n`);
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].row, 1);
  assert.ok(/unknown.*column 6/i.test(result.errors[0].message), "Unknown-header errors must identify their column.");
  assert.ok(JSON.stringify(result).length < 1024);
});

test("well-formed CSV at the full 3 MiB byte boundary remains supported", () => {
  const header = "kind,net,tax,otherTax,gross,description\n", prefix = "sale,0,0,0,0,", bytes = 3 * 1024 * 1024;
  const available = bytes - header.length, count = Math.ceil(available / (prefix.length + 4000 + 1));
  const descriptionBytes = available - count * (prefix.length + 1), perRow = Math.floor(descriptionBytes / count), extra = descriptionBytes % count;
  const text = header + Array.from({ length: count }, (_, index) => `${prefix}${"x".repeat(perRow + (index < extra ? 1 : 0))}\n`).join("");
  assert.equal(Buffer.byteLength(text, "utf8"), bytes);
  const result = preview(text);
  assert.deepEqual(result.errors, []);
  assert.equal(result.rows.length, count);
});

test("import capacity counts both existing and prospective rows rather than silently truncating", () => {
  const sources = file({ entries: Array.from({ length: 10000 }, (_, id) => ({ id: `s${id}` })) });
  const result = preview(csv(), "entries", sources);
  assert.equal(result.errors[0].row, 1);
  assert.match(result.errors[0].message, /10000|capacity/i);
  const banks = preview(bankCsv(), "bank", file({ bankRows: Array.from({ length: 20000 }, () => ({})) }));
  assert.match(banks.errors[0].message, /20000|capacity/i);
  const batch = preview(`kind,net,tax,otherTax,gross\n${"sale,0,0,0,0\n".repeat(10001)}`);
  assert.match(batch.errors[0].message, /10000|capacity/i);
});

test("empty input and blank financial records fail visibly while a final newline creates no phantom row", () => {
  assert.equal(preview("").errors[0].row, 1);
  assert.equal(preview(csv()).rows.length, 1);
  assert.equal(preview("kind,net,tax,otherTax,gross\n\nsale,0,0,0,0").errors[0].row, 2);
});
