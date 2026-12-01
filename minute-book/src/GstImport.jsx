import { useEffect, useRef, useState } from "react";
import { ErrorNotice, Paged, Select, Text } from "./GstFields.jsx";
import { gstRequest, moneyText, readFile } from "./gst.js";
export default function GstImport({
  file,
  busy,
  mutate,
  dirty,
  download,
  onConflict,
}) {
  const [kind, setKind] = useState("entries"),
    [csv, setCsv] = useState(""),
    [preview, setPreview] = useState(null),
    [error, setError] = useState(""),
    [working, setWorking] = useState(false);
  const generation = useRef(0),
    lock = useRef(false);
  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );
  function changeCsv(next) {
    generation.current++;
    setCsv(next);
    setPreview(null);
    setError("");
    dirty(Boolean(next), "csv");
  }
  async function pick(event) {
    const input = event.target,
      chosen = input.files?.[0];
    input.value = "";
    if (!chosen) return;
    const version = ++generation.current;
    setPreview(null);
    if (chosen.size > 3 * 1024 * 1024) {
      setError("CSV is limited to 3 MiB.");
      return;
    }
    try {
      const text = await readFile(chosen);
      if (version === generation.current) changeCsv(text);
    } catch (err) {
      if (version === generation.current) setError(err.message);
    }
  }
  async function inspect(event) {
    event.preventDefault();
    if (lock.current || busy) return;
    lock.current = true;
    setWorking(true);
    setError("");
    setPreview(null);
    const version = ++generation.current;
    try {
      const result = await gstRequest(`files/${file.id}/import/preview`, {
        revision: file.revision,
        kind,
        csv,
      });
      if (version === generation.current)
        setPreview({ ...result, csv, fileId: file.id });
    } catch (err) {
      if (version === generation.current) {
        if (err.status === 409) onConflict?.();
        setError(
          err.status === 409
            ? `${err.message} Reload the saved revision, then preview this retained CSV again.`
            : err.message,
        );
      }
    } finally {
      lock.current = false;
      if (version === generation.current) setWorking(false);
    }
  }
  const valid =
    preview &&
    preview.fileId === file.id &&
    preview.csv === csv &&
    preview.kind === kind &&
    preview.revision === file.revision &&
    preview.rows.length > 0 &&
    !preview.errors.length &&
    !preview.duplicates.length;
  async function commit() {
    if (!valid || lock.current) return;
    lock.current = true;
    try {
      const saved = await mutate("import/commit", {
        kind,
        csv,
        digest: preview.digest,
      });
      if (saved) {
        setCsv("");
        setPreview(null);
      }
    } finally {
      lock.current = false;
    }
  }
  return (
    <section className="panel">
      <h3>Spreadsheet CSV intake</h3>
      <p className="accounting-copy">
        Export UTF-8 CSV using the exact template headers. Preview is read-only;
        correct errors and duplicates before importing. Tax points and evidence
        require explicit review. CSV ≤3 MiB; no Excel binary files or automatic
        eligibility.
      </p>
      <div className="accounting-actions">
        <button
          type="button"
          className="button secondary"
          disabled={busy || working}
          onClick={() =>
            download(`templates/${kind}.csv`, `${kind}-template.csv`)
          }
        >
          Download {kind === "entries" ? "source" : "bank"} CSV template
        </button>
      </div>
      <form onSubmit={inspect}>
        <fieldset disabled={busy || working}>
          <div className="gst-form-grid">
            <Select
              label="CSV record type"
              value={kind}
              onChange={(value) => {
                setKind(value);
                changeCsv(csv);
              }}
              options={{
                entries: "Historical source records",
                bank: "Statement movements",
              }}
            />
            <label className="field">
              Choose UTF-8 CSV
              <input type="file" accept=".csv,text/csv" onChange={pick} />
            </label>
          </div>
          <Text label="CSV contents" value={csv} onChange={changeCsv} />
          <button className="button secondary" disabled={!csv.trim()}>
            {working ? "Checking CSV…" : "Preview CSV"}
          </button>
        </fieldset>
      </form>
      <ErrorNotice error={error} />
      {preview && (
        <div className="gst-preview">
          <h3>Read-only import preview</h3>
          <p>
            {preview.rows.length} valid rows · {preview.errors.length} errors ·{" "}
            {preview.duplicates.length} duplicates
          </p>
          <Paged
            items={[...preview.errors, ...preview.duplicates]}
            label="CSV issues"
          >
            {(rows) => (
              <ul>
                {rows.map((row, index) => (
                  <li key={index}>
                    Row {row.row}: {row.message}
                  </li>
                ))}
              </ul>
            )}
          </Paged>
          <Paged items={preview.rows} label="preview rows">
            {(rows) => (
              <div
                className="accounting-table-wrap"
                tabIndex={0}
                role="region"
                aria-label="CSV preview rows"
              >
                <table className="accounting-table">
                  <thead>
                    <tr>
                      <th>Record</th>
                      <th>Date</th>
                      <th>Reference / party</th>
                      <th>Recorded amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row, index) => (
                      <tr key={index}>
                        <td>{row.kind || "Statement movement"}</td>
                        <td>{row.taxDate || row.date || "Missing"}</td>
                        <td>
                          {row.documentNumber || row.reference} {row.party}
                        </td>
                        <td>{moneyText(row.grossCents ?? row.amountCents)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Paged>
          {preview.revision !== file.revision && (
            <p role="alert">
              The saved revision changed. Preview the retained CSV again before
              importing.
            </p>
          )}
          <button
            className="button primary"
            disabled={!valid || busy || working}
            onClick={commit}
          >
            Commit validated CSV
          </button>
        </div>
      )}
    </section>
  );
}
