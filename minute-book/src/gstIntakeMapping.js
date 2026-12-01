// Browser-only mapping of retained extraction facts; server preview validates records.
import { formatGstMoney, parseGstMoney, sourceKinds, taxCodes } from "./gst.js";

export function intakeDate(value, format) {
  const raw = String(value ?? "").trim();
  let iso;
  if (format === "ISO" && /^\d{4}-\d{2}-\d{2}$/.test(raw)) iso = raw;
  else if (["DMY", "MDY"].includes(format)) {
    const match = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(raw);
    if (match)
      iso = `${match[3]}-${match[format === "DMY" ? 2 : 1].padStart(2, "0")}-${match[format === "DMY" ? 1 : 2].padStart(2, "0")}`;
  } else if (
    ["Excel1900", "Excel1904"].includes(format) &&
    /^\d{1,7}$/.test(raw)
  ) {
    const serial = Number(raw);
    if (format === "Excel1900" && serial === 60)
      throw new Error("Excel 1900 serial 60 is a fictional date.");
    const base = Date.UTC(
      format === "Excel1900" ? 1899 : 1904,
      format === "Excel1900" ? 11 : 0,
      format === "Excel1900" ? 31 : 1,
    );
    const date = new Date(
      base +
        (serial - (format === "Excel1900" && serial > 60 ? 1 : 0)) * 86400000,
    );
    if (Number.isFinite(date.getTime())) iso = date.toISOString().slice(0, 10);
  }
  if (
    !iso ||
    !/^\d{4}-\d{2}-\d{2}$/.test(iso) ||
    !Number.isFinite(Date.parse(`${iso}T00:00:00Z`)) ||
    new Date(`${iso}T00:00:00Z`).toISOString().slice(0, 10) !== iso
  )
    throw new Error(
      `Use a valid date in the explicitly chosen ${format || "date"} format; no date order is guessed.`,
    );
  return iso;
}
export function rowRanges(numbers) {
  const sorted = [...new Set(numbers)].sort((a, b) => a - b),
    runs = [];
  for (let i = 0; i < sorted.length; i++) {
    const start = sorted[i];
    let end = start;
    while (sorted[i + 1] === end + 1) end = sorted[++i];
    runs.push(start === end ? String(start) : `${start}-${end}`);
  }
  return runs.join(",") || "none";
}
export function intakeTableAccounting(tables) {
  const count = tables.reduce((total, table) => total + table.rows.length, 0);
  return `${tables.length} retained sheets; ${count} retained rows, 0 mapped, ${count} omitted from automatic creation. All original sheet/row identities remain in the retained extraction; this decision covers every row.`;
}
export const tableFields = {
  entries: {
    taxDate: "Tax-point date",
    documentDate: "Document date",
    documentNumber: "Document reference",
    party: "Customer / supplier",
    description: "Description",
    net: "Recorded net",
    tax: "Recorded GST/HST",
    otherTax: "Recorded other tax",
    gross: "Recorded gross",
  },
  bank: {
    date: "Statement date",
    reference: "Statement reference",
    description: "Movement description",
    amount: "Movement amount",
  },
};
const quote = (value) => `"${String(value ?? "").replaceAll('"', '""')}"`;
export function mapIntakeTable({
  document,
  tableIndex,
  headerRow,
  startRow,
  endRow,
  selectedRows,
  mapping,
  dateFormat,
  cadConfirmed,
  kind,
  sourceKind,
  taxCode,
  expenseCategory,
  accountId,
  movement,
}) {
  const table = document.tables[tableIndex],
    issues = [],
    records = [],
    rowNumbers = [];
  const issue = (message, row = null) => issues.push({ row, message });
  if (!table || !Object.hasOwn(tableFields, kind))
    return {
      issues: [{ row: null, message: "Choose a sheet and record type." }],
      rowNumbers,
      csv: "",
      accounting: "",
    };
  const selected = new Set(selectedRows),
    numbers = new Set(table.rows.map((row) => row.number));
  if (!cadConfirmed)
    issue("Explicitly confirm that every mapped amount is CAD.");
  if (!["ISO", "DMY", "MDY", "Excel1900", "Excel1904"].includes(dateFormat))
    issue("Choose the reviewed date format.");
  if (
    !Number.isSafeInteger(headerRow) ||
    (headerRow !== 0 && !numbers.has(headerRow))
  )
    issue(
      "Choose a retained header row, or explicitly choose 0 for no header.",
    );
  if (
    ![startRow, endRow].every(Number.isSafeInteger) ||
    !numbers.has(startRow) ||
    !numbers.has(endRow) ||
    startRow > endRow
  )
    issue("Choose valid retained start and end rows.");
  if (!selected.size) issue("Explicitly select the rows to represent.");
  for (const n of selected)
    if (!numbers.has(n) || n < startRow || n > endRow || n === headerRow)
      issue(
        "Selected row is absent, outside the range or the declared header. Review the row selection.",
        n,
      );
  if (kind === "entries") {
    if (!Object.hasOwn(sourceKinds, sourceKind))
      issue("Choose the source kind explicitly.");
    if (!taxCode || !Object.hasOwn(taxCodes, taxCode))
      issue("Choose the tax classification explicitly.");
    if (
      ["purchase", "purchase_credit"].includes(sourceKind) &&
      !expenseCategory
    )
      issue("Choose the expense category explicitly.");
  } else {
    if (!accountId) issue("Choose an existing historical statement account.");
    if (!["signed", "inflow", "outflow"].includes(movement))
      issue("Choose how signed statement movements are represented.");
  }
  const required =
    kind === "entries"
      ? ["net", "tax", "otherTax", "gross"]
      : ["date", "reference", "amount"];
  const width = Math.max(0, ...table.rows.map((row) => row.values.length));
  for (const [key, column] of Object.entries(mapping))
    if (
      column !== "" &&
      column != null &&
      (!Number.isSafeInteger(Number(column)) ||
        Number(column) < 1 ||
        Number(column) > width)
    )
      issue(`Choose a valid 1-based column for ${key}.`);
  for (const key of required)
    if (!mapping[key]) issue(`Map the ${key} column explicitly.`);
  const omitted = table.rows
    .filter((row) => !selected.has(row.number))
    .map((row) => row.number);
  const otherSheets = document.tables.filter((sheet, i) => i !== tableIndex),
    otherCount = otherSheets.reduce(
      (total, sheet) => total + sheet.rows.length,
      0,
    );
  const selectedRanges = rowRanges([...selected]),
    omittedRanges = rowRanges(omitted);
  let selection = `selected rows ${selectedRanges}; omitted rows ${omittedRanges}`;
  if (selection.length > 1200) {
    const bytes = new Uint8Array(Math.ceil(table.rows.length / 8));
    table.rows.forEach((row, i) => {
      if (selected.has(row.number)) bytes[i >> 3] |= 1 << (i % 8);
    });
    selection = `selection bitmap base64 ${btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""))}; bit i (least-significant bit first) corresponds to retained row array index i; 1=selected, 0=omitted`;
  }
  const accounting = `Sheet ${tableIndex + 1} (exact name retained in extraction); ${table.rows.length} retained rows, ${selected.size} selected, ${omitted.length} omitted; header ${headerRow}; start ${startRow}; end ${endRow}; ${selection}; other sheets: ${otherSheets.length}, ${otherCount} retained rows omitted; columns ${Object.entries(
    mapping,
  )
    .filter(([, v]) => v)
    .map(([k, v]) => `${k}=${v}`)
    .join(
      ",",
    )}; dates ${dateFormat}; ${cadConfirmed ? "CAD explicitly confirmed" : "CAD unconfirmed"}; ${kind === "bank" ? `bank account ${accountId}; ${movement}` : `source ${sourceKind}; tax ${taxCode}; category ${expenseCategory || "not applicable"}`}; tax/evidence/eligibility confirmations remain unchecked.`;
  if (issues.length) return { issues, rowNumbers, csv: "", accounting };
  for (const row of table.rows.filter((row) => selected.has(row.number))) {
    try {
      const record = {};
      for (const key of Object.keys(tableFields[kind])) {
        if (!mapping[key]) continue;
        const value = String(row.values[Number(mapping[key]) - 1] ?? "").trim();
        if (["taxDate", "documentDate", "date"].includes(key))
          record[key] = value ? intakeDate(value, dateFormat) : "";
        else if (["net", "tax", "otherTax", "gross", "amount"].includes(key)) {
          try {
            const signed = key === "amount" && movement === "signed";
            let cents = parseGstMoney(value, { signed });
            if (key === "amount" && movement === "outflow") cents = -cents;
            record[key] = formatGstMoney(cents);
          } catch {
            throw new Error(
              `${key}: use exact plain CAD decimals, at most two decimal places. Foreign currency, symbols, separators and rounding are not accepted.`,
            );
          }
        } else record[key] = value;
      }
      if (kind === "entries")
        Object.assign(record, {
          kind: sourceKind,
          taxCode,
          ...(expenseCategory ? { expenseCategory } : {}),
          evidenceReference: document.path,
          taxPointConfirmed: false,
          taxReviewed: false,
          evidenceVerified: false,
          specialCaseReviewed: false,
          settlementReviewed: false,
        });
      else
        Object.assign(record, {
          account: accountId,
          classification: "unresolved",
          reviewed: false,
        });
      records.push(record);
      rowNumbers.push(row.number);
    } catch (failure) {
      issue(failure.message, row.number);
    }
  }
  const headers = [
    ...new Set(records.flatMap((record) => Object.keys(record))),
  ];
  const csv = [
    headers,
    ...records.map((record) => headers.map((key) => record[key])),
  ]
    .map((row) => row.map(quote).join(","))
    .join("\r\n");
  if (new TextEncoder().encode(csv).length > 3 * 1024 * 1024)
    issue(
      "Mapped CSV exceeds the 3 MiB preview capacity. Narrow the explicit selection.",
    );
  return { csv, rowNumbers, issues, accounting };
}
