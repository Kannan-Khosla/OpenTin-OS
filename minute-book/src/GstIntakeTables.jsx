import { useState } from "react";
import { Paged, Select } from "./GstFields.jsx";

export default function GstIntakeTables({ tables }) {
  const [sheet, setSheet] = useState(0),
    [columnPage, setColumnPage] = useState(0);
  const table = tables[sheet] || tables[0],
    width = Math.max(0, ...table.rows.map((row) => row.values.length));
  const columns = Array.from(
    { length: Math.min(8, Math.max(0, width - columnPage * 8)) },
    (_, i) => columnPage * 8 + i,
  );
  return (
    <details className="gst-details" open>
      <summary>Retained extracted tables · {tables.length} sheets</summary>
      <Select
        label="View retained sheet"
        value={sheet}
        options={Object.fromEntries(
          tables.map((item, i) => [
            i,
            `${i + 1}: ${item.name} · ${item.rows.length} rows`,
          ]),
        )}
        onChange={(value) => {
          setSheet(Number(value));
          setColumnPage(0);
        }}
      />
      <p className="accounting-copy">
        Read-only source facts; review formulas, OCR and cached values against
        originals. Showing columns {width ? columnPage * 8 + 1 : 0}–
        {Math.min(width, columnPage * 8 + 8)} of {width}; 200 display characters
        per cell. Exact JSON and ZIP retain complete data.
      </p>
      {width > 8 && (
        <nav className="accounting-actions" aria-label="Retained table columns">
          <button
            className="button secondary"
            disabled={!columnPage}
            onClick={() => setColumnPage(columnPage - 1)}
          >
            Previous retained columns
          </button>
          <button
            className="button secondary"
            disabled={(columnPage + 1) * 8 >= width}
            onClick={() => setColumnPage(columnPage + 1)}
          >
            Next retained columns
          </button>
        </nav>
      )}
      <Paged key={sheet} items={table.rows} label="retained table rows">
        {(rows) => (
          <div
            className="accounting-table-wrap"
            role="region"
            aria-label="Retained extracted table"
            tabIndex={0}
          >
            <table className="accounting-table gst-intake-table">
              <thead>
                <tr>
                  <th>Original row</th>
                  {columns.map((column) => (
                    <th key={column}>Column {column + 1}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.number}>
                    <th scope="row">{row.number}</th>
                    {columns.map((column) => (
                      <td key={column}>
                        {String(row.values[column] ?? "").slice(0, 200)}
                        {String(row.values[column] ?? "").length > 200 &&
                          "… [display bounded]"}
                        {row.formulas?.includes(column) && (
                          <small>Formula / cached value: verify original</small>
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
    </details>
  );
}
