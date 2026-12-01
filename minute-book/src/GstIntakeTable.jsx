import { useEffect, useRef, useState } from "react";
import { Check, ErrorNotice, Field, Paged, Select } from "./GstFields.jsx";
import { gstRequest, moneyText, sourceKinds, taxCodes } from "./gst.js";
import { mapIntakeTable, rowRanges, tableFields } from "./gstIntakeMapping.js";

export default function GstIntakeTable({
  document,
  file,
  busy,
  readonly,
  changed,
  onPreview,
  onConflict,
}) {
  const [value, setValue] = useState({
      tableIndex: "",
      kind: "",
      headerRow: "",
      startRow: "",
      endRow: "",
      selectedRows: [],
      mapping: {},
      dateFormat: "",
      cadConfirmed: false,
      sourceKind: "",
      taxCode: "",
      expenseCategory: "",
      accountId: "",
      movement: "",
    }),
    [preview, setPreview] = useState(null),
    [working, setWorking] = useState(false),
    [error, setError] = useState(""),
    [columnPage, setColumnPage] = useState(0);
  const generation = useRef(0),
    request = useRef(null),
    lock = useRef(false);
  useEffect(() => {
    generation.current++;
    request.current?.abort();
    lock.current = false;
    setWorking(false);
    setPreview(null);
    onPreview(null);
    return () => {
      generation.current++;
      request.current?.abort();
    };
  }, [file.revision]);
  function update(patch) {
    generation.current++;
    request.current?.abort();
    setValue((prior) => ({ ...prior, ...patch }));
    setPreview(null);
    setError("");
    onPreview(null);
    changed();
  }
  const table = document.tables[Number(value.tableIndex)],
    chosen = value.tableIndex !== "" && table;
  const width = chosen
      ? Math.max(0, ...table.rows.map((row) => row.values.length))
      : 0,
    columns = Array.from(
      { length: Math.min(8, Math.max(0, width - columnPage * 8)) },
      (_, i) => columnPage * 8 + i,
    );
  async function inspect() {
    if (busy || readonly || lock.current) return;
    lock.current = true;
    setWorking(true);
    setError("");
    setPreview(null);
    onPreview(null);
    const version = ++generation.current,
      abort = new AbortController();
    request.current = abort;
    try {
      const mapped = mapIntakeTable({
        ...value,
        document,
        tableIndex: value.tableIndex === "" ? -1 : Number(value.tableIndex),
        headerRow: value.headerRow === "" ? NaN : Number(value.headerRow),
        startRow: Number(value.startRow),
        endRow: Number(value.endRow),
      });
      let result = {
        rows: [],
        errors: [],
        duplicates: [],
        revision: file.revision,
      };
      if (
        mapped.rowNumbers.length &&
        !mapped.issues.some((issue) => issue.row == null)
      )
        result = await gstRequest(
          `files/${file.id}/import/preview`,
          { revision: file.revision, kind: value.kind, csv: mapped.csv },
          { signal: abort.signal },
        );
      if (version !== generation.current) return;
      const original = (row) => ({
        ...row,
        row: row.row === 1 ? null : (mapped.rowNumbers[row.row - 2] ?? null),
      });
      const errors = [...mapped.issues, ...result.errors.map(original)],
        duplicates = result.duplicates.map(original);
      const valid =
        result.revision === file.revision &&
        result.rows.length > 0 &&
        !errors.length &&
        !duplicates.length &&
        result.rows.length === value.selectedRows.length;
      const next = {
        ...result,
        errors,
        duplicates,
        accounting: mapped.accounting,
        rowNumbers: mapped.rowNumbers,
        valid,
      };
      setPreview(next);
      onPreview({ ...next, kind: value.kind });
    } catch (failure) {
      if (version === generation.current && failure.name !== "AbortError") {
        setError(failure.message);
        if (failure.status === 409) onConflict?.();
      }
    } finally {
      if (version === generation.current) {
        lock.current = false;
        setWorking(false);
      }
    }
  }
  return (
    <div className="gst-preview" aria-label="Table mapping">
      <h3>Tabular source review</h3>
      <p className="accounting-copy">
        Explicitly choose the sheet, header, range, selected rows and 1-based
        columns. Every retained row remains visible, including headings, totals,
        errors and omitted rows. Formula columns are marked; cached values and
        OCR must be checked against originals. No tax or eligibility
        confirmation is inferred.
      </p>
      <fieldset disabled={busy || readonly || working}>
        <div className="gst-form-grid">
          <Select
            label="Extracted sheet"
            value={value.tableIndex}
            options={{
              "": "Choose sheet",
              ...Object.fromEntries(
                document.tables.map((sheet, i) => [
                  i,
                  `${i + 1}: ${sheet.name} · ${sheet.rows.length} rows`,
                ]),
              ),
            }}
            onChange={(tableIndex) => {
              update({
                tableIndex,
                selectedRows: [],
                mapping: {},
                headerRow: "",
                startRow: "",
                endRow: "",
              });
              setColumnPage(0);
            }}
          />
          <Select
            label="Table record type"
            value={value.kind}
            options={{
              "": "Choose source or bank",
              entries: "Historical invoice / source",
              bank: "Statement cash movement",
            }}
            onChange={(kind) => update({ kind, mapping: {} })}
          />
          <Field
            label="Header row (0 means no header)"
            type="number"
            min="0"
            value={value.headerRow}
            onChange={(headerRow) => update({ headerRow })}
          />
          <Field
            label="First row in reviewed range"
            type="number"
            min="1"
            value={value.startRow}
            onChange={(startRow) => update({ startRow })}
          />
          <Field
            label="Last row in reviewed range"
            type="number"
            min="1"
            value={value.endRow}
            onChange={(endRow) => update({ endRow })}
          />
          <Select
            label="Reviewed date format"
            value={value.dateFormat}
            options={{
              "": "Choose date format",
              ISO: "ISO · YYYY-MM-DD",
              DMY: "Day / month / four-digit year",
              MDY: "Month / day / four-digit year",
              Excel1900: "Excel 1900 serial (60 rejected)",
              Excel1904: "Excel 1904 serial",
            }}
            onChange={(dateFormat) => update({ dateFormat })}
          />
        </div>
        {value.kind === "entries" && (
          <div className="gst-form-grid">
            <Select
              label="Mapped source kind"
              value={value.sourceKind}
              options={{ "": "Choose source kind", ...sourceKinds }}
              onChange={(sourceKind) => update({ sourceKind })}
            />
            <Select
              label="Mapped tax classification"
              value={value.taxCode}
              options={taxCodes}
              onChange={(taxCode) => update({ taxCode })}
            />
            <Select
              label="Mapped expense category"
              value={value.expenseCategory}
              options={{
                "": "Choose category for purchases",
                operating: "Operating expense",
                meals: "Meals",
                capital: "Capital property",
                vehicle: "Vehicle",
                ineligible: "Ineligible / personal",
                reviewed_other: "Other reviewed calculation",
              }}
              onChange={(expenseCategory) => update({ expenseCategory })}
            />
          </div>
        )}
        {value.kind === "bank" && (
          <div className="gst-form-grid">
            <Select
              label="Mapped historical account"
              value={value.accountId}
              options={{
                "": "Choose existing account",
                ...Object.fromEntries(
                  file.accounts.map((account) => [account.id, account.name]),
                ),
              }}
              onChange={(accountId) => update({ accountId })}
            />
            <Select
              label="Signed movement mapping"
              value={value.movement}
              options={{
                "": "Choose movement convention",
                signed: "Already signed: receipts positive, payments negative",
                inflow: "Unsigned receipts: positive cash in",
                outflow: "Unsigned payments: negative cash out",
              }}
              onChange={(movement) => update({ movement })}
            />
          </div>
        )}
        <div className="gst-form-grid">
          {Object.entries(tableFields[value.kind] || {}).map(([key, label]) => (
            <Field
              key={key}
              label={`${label} column`}
              help="1-based column number; leave optional facts blank to keep them unresolved."
              type="number"
              min="1"
              max={width || undefined}
              value={value.mapping[key] || ""}
              onChange={(column) =>
                update({ mapping: { ...value.mapping, [key]: column } })
              }
            />
          ))}
        </div>
        <Check
          label="I confirmed every mapped monetary cell is CAD."
          value={value.cadConfirmed}
          onChange={(cadConfirmed) => update({ cadConfirmed })}
        />
        <div className="accounting-actions">
          <button
            className="button secondary"
            disabled={!chosen || !value.startRow || !value.endRow}
            onClick={() =>
              update({
                selectedRows: table.rows
                  .filter(
                    (row) =>
                      row.number >= Number(value.startRow) &&
                      row.number <= Number(value.endRow),
                  )
                  .map((row) => row.number),
              })
            }
          >
            Select every row in chosen range
          </button>
          <button
            className="text-button"
            disabled={!value.selectedRows.length}
            onClick={() => update({ selectedRows: [] })}
          >
            Clear row selection
          </button>
        </div>
      </fieldset>
      {chosen && (
        <>
          <p>
            {table.rows.length} retained rows · {value.selectedRows.length}{" "}
            selected · {table.rows.length - value.selectedRows.length} omitted.
            Selected original rows: {rowRanges(value.selectedRows)}.
          </p>
          <p className="accounting-copy">
            Visible cells show at most 200 characters. Complete cells remain
            retained and available in exact JSON/ZIP exports. Columns{" "}
            {width ? columnPage * 8 + 1 : 0}–
            {Math.min(width, columnPage * 8 + 8)} of {width}.
          </p>
          {width > 8 && (
            <nav className="accounting-actions" aria-label="Extracted columns">
              <button
                className="button secondary"
                disabled={!columnPage}
                onClick={() => setColumnPage(columnPage - 1)}
              >
                Previous columns
              </button>
              <button
                className="button secondary"
                disabled={(columnPage + 1) * 8 >= width}
                onClick={() => setColumnPage(columnPage + 1)}
              >
                Next columns
              </button>
            </nav>
          )}
          <Paged items={table.rows} label="extracted rows">
            {(rows) => (
              <div
                className="accounting-table-wrap"
                tabIndex={0}
                role="region"
                aria-label="Extracted table rows"
              >
                <table className="accounting-table gst-intake-table gst-intake-mapping-table">
                  <thead>
                    <tr>
                      <th>Original row / accounting</th>
                      {columns.map((column) => (
                        <th key={column}>Column {column + 1}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row) => (
                      <tr key={row.number}>
                        <th scope="row">
                          <Check
                            label={`Select original row ${row.number}`}
                            disabled={busy || readonly || working}
                            value={value.selectedRows.includes(row.number)}
                            onChange={(checked) =>
                              update({
                                selectedRows: checked
                                  ? [...value.selectedRows, row.number]
                                  : value.selectedRows.filter(
                                      (n) => n !== row.number,
                                    ),
                              })
                            }
                          />
                          <small>
                            {row.number === Number(value.headerRow)
                              ? "Declared header"
                              : value.selectedRows.includes(row.number)
                                ? "Selected"
                                : "Omitted"}
                            {(row.number < Number(value.startRow) ||
                              row.number > Number(value.endRow)) &&
                              " · outside range"}
                          </small>
                        </th>
                        {columns.map((column) => (
                          <td key={column}>
                            {String(row.values[column] ?? "").slice(0, 200)}
                            {String(row.values[column] ?? "").length > 200 &&
                              "… [display bounded]"}
                            {row.formulas?.includes(column) && (
                              <small>
                                Formula / cached value: verify original
                              </small>
                            )}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Paged>
        </>
      )}
      <button
        className="button secondary"
        disabled={busy || readonly || working}
        onClick={inspect}
      >
        {working ? "Checking mapped rows…" : "Preview mapped rows"}
      </button>
      <ErrorNotice error={error} />
      {preview && (
        <div role="status">
          <p>
            {preview.rows.length} valid mapped records · {preview.errors.length}{" "}
            errors · {preview.duplicates.length} duplicates
          </p>
          <p>{preview.accounting}</p>
          <Paged
            items={[...preview.errors, ...preview.duplicates]}
            label="mapped row issues"
          >
            {(rows) => (
              <ul>
                {rows.map((issue, i) => (
                  <li key={i}>
                    {issue.row == null
                      ? "Selection"
                      : `Original row ${issue.row}`}
                    : {issue.message}
                  </li>
                ))}
              </ul>
            )}
          </Paged>
          <Paged items={preview.rows} label="normalized mapped records">
            {(rows) => (
              <ul>
                {rows.map((row, i) => (
                  <li key={i}>
                    {row.taxDate || row.date || "Date unresolved"} ·{" "}
                    {row.documentNumber ||
                      row.reference ||
                      "Reference unresolved"}{" "}
                    · {moneyText(row.grossCents ?? row.amountCents)}
                  </li>
                ))}
              </ul>
            )}
          </Paged>
        </div>
      )}
    </div>
  );
}
