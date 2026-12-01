import { useEffect, useRef, useState } from "react";
import { Check, ErrorNotice, Paged, Select, Text } from "./GstFields.jsx";
import { SourceEditor } from "./GstRecords.jsx";
import { moneyText, sourceLabel } from "./gst.js";
import GstIntakeTable from "./GstIntakeTable.jsx";
import GstIntakeTables from "./GstIntakeTables.jsx";
import { intakeTableAccounting } from "./gstIntakeMapping.js";

export function ExtractedText({ text = "", label = "Extracted text" }) {
  const [page, setPage] = useState(0),
    size = 8000,
    pages = Math.max(1, Math.ceil(text.length / size));
  const safe = Math.min(page, pages - 1);
  return (
    <div className="gst-extracted-text">
      <p>
        {label} · text section {safe + 1} of {pages} · {text.length} characters
        retained
      </p>
      <pre>
        {text.slice(safe * size, (safe + 1) * size) ||
          "No text extracted. Review the retained original."}
      </pre>
      {pages > 1 && (
        <nav className="accounting-actions" aria-label={`${label} sections`}>
          <button
            className="button secondary"
            disabled={!safe}
            onClick={() => setPage(safe - 1)}
          >
            Previous text section
          </button>
          <button
            className="button secondary"
            disabled={safe + 1 >= pages}
            onClick={() => setPage(safe + 1)}
          >
            Next text section
          </button>
        </nav>
      )}
    </div>
  );
}

export default function GstIntakeReview({
  document,
  file,
  documents,
  busy,
  readonly,
  mutate,
  dirty,
  leave,
  close,
  onConflict,
}) {
  const [decision, setDecision] = useState(
      document.decision === "pending" ? "" : document.decision,
    ),
    [reason, setReason] = useState(document.reason || ""),
    [reviewed, setReviewed] = useState(false),
    [entryIds, setEntryIds] = useState(document.entryIds || []),
    [bankRowIds, setBankRowIds] = useState(document.bankRowIds || []),
    [entries, setEntries] = useState([]),
    [manual, setManual] = useState(false),
    [error, setError] = useState("");
  const heading = useRef(null),
    active = useRef(true),
    lock = useRef(false),
    request = useRef(null);
  const [mapped, setMapped] = useState(null),
    [mappingTouched, setMappingTouched] = useState(false);
  useEffect(() => {
    active.current = true;
    heading.current?.focus();
    return () => {
      active.current = false;
      request.current?.abort();
    };
  }, []);
  useEffect(() => {
    setReviewed(false);
  }, [file.revision]);
  const changed = () => {
    dirty(true, "intake-review");
    setReviewed(false);
  };
  const toggle = (id, ids, set) => {
    changed();
    set(ids.includes(id) ? ids.filter((value) => value !== id) : [...ids, id]);
  };
  const financial = ["included", "duplicate"].includes(decision);
  const mappedValid = mapped?.valid && mapped.revision === file.revision;
  const tableAccounting = document.tables?.length
    ? mapped?.accounting || intakeTableAccounting(document.tables)
    : "";
  const fullReason = `${reason.trim()}${tableAccounting ? `\nTable accounting: ${tableAccounting}` : ""}`;
  const recordCount =
    entryIds.length +
    bankRowIds.length +
    (decision === "included"
      ? entries.length + (mappedValid ? mapped.rows.length : 0)
      : 0);
  const existingEntries = new Set(file.entries.map((entry) => entry.id)),
    existingRows = new Set(file.bankRows.map((row) => row.id));
  const missingLinks = [
    ...entryIds
      .filter((id) => !existingEntries.has(id))
      .map((id) => ({ message: `Missing source record ${id}` })),
    ...bankRowIds
      .filter((id) => !existingRows.has(id))
      .map((id) => ({ message: `Missing bank record ${id}` })),
  ];
  const valid =
    reviewed &&
    reason.trim() &&
    new TextEncoder().encode(fullReason).length <= 4000 &&
    decision &&
    (!financial || recordCount > 0) &&
    (!financial || missingLinks.length === 0) &&
    !(decision === "included" && mappingTouched && !mappedValid);
  async function save() {
    if (!valid || lock.current || busy || readonly) return;
    lock.current = true;
    setError("");
    const abort = new AbortController();
    request.current = abort;
    try {
      const newEntries = [
          ...entries,
          ...(mappedValid && mapped.kind === "entries" ? mapped.rows : []),
        ],
        bankRows = mappedValid && mapped.kind === "bank" ? mapped.rows : [];
      const body = {
        documentId: document.id,
        decision,
        reason: fullReason,
        reviewed,
        ...(financial
          ? {
              entryIds,
              bankRowIds,
              ...(decision === "included"
                ? {
                    ...(newEntries.length ? { entries: newEntries } : {}),
                    ...(bankRows.length ? { bankRows } : {}),
                  }
                : {}),
            }
          : {}),
      };
      if (
        new TextEncoder().encode(
          JSON.stringify({ ...body, revision: file.revision }),
        ).length >
        2 * 1024 * 1024
      ) {
        setError(
          "Atomic review exceeds the 2 MiB limit. Reduce the staged records; nothing has been saved.",
        );
        return;
      }
      const saved = await mutate("intake/review", body, {
        fileId: file.id,
        signal: abort.signal,
      });
      if (saved && active.current) {
        dirty(false, "intake-review");
        close();
      }
    } finally {
      if (active.current) lock.current = false;
    }
  }
  const paths = new Set((document.aliases || []).map((alias) => alias.path));
  const children = (file.intakeDocuments || []).filter((child) =>
    child.aliases?.some((alias) => paths.has(alias.parentPath)),
  );
  return (
    <section className="panel" aria-label="Intake document review">
      <h3 tabIndex={-1} ref={heading}>
        Review {document.path}
      </h3>
      <p>
        {document.kind} · {document.mime} · {document.size} bytes
      </p>
      <small>
        SHA-256 {document.digest || "Unavailable; inspect extraction failure"} ·
        Imported {document.importedAt || "historical source"} ·{" "}
        {document.actor?.displayName || document.actor?.id}
      </small>
      <p className="accounting-copy">
        PDF/text review does not establish OCR accuracy. Compare every amount,
        date and page with the retained original. Partial or failed extraction
        remains an approval blocker until an explicit reviewed decision.
      </p>
      <Paged items={document.aliases || []} label="original aliases" search>
        {(rows) => (
          <ul>
            {rows.map((alias, i) => (
              <li key={i}>
                {alias.path} · {alias.name}
                {alias.parentPath && (
                  <small>Container: {alias.parentPath}</small>
                )}
              </li>
            ))}
          </ul>
        )}
      </Paged>
      <Paged
        items={(document.warnings || []).map((message) => ({ message }))}
        label="extraction warnings"
      >
        {(rows) => (
          <ul>
            {rows.map((item, i) => (
              <li key={i}>{item.message}</li>
            ))}
          </ul>
        )}
      </Paged>
      {!!children.length && (
        <>
          <h3>Container children</h3>
          <p>Resolving this container does not resolve its children.</p>
          <Paged
            items={children.map((child) => ({
              ...child,
              searchText: child.aliases.map((alias) => alias.path).join(" "),
            }))}
            label="container children"
            search
          >
            {(rows) => (
              <ul>
                {rows.map((child) => (
                  <li key={child.id}>
                    {child.path} · {child.decision} ·{" "}
                    {child.reviewed ? "Reviewed" : "Review required"}
                  </li>
                ))}
              </ul>
            )}
          </Paged>
        </>
      )}
      <ExtractedText text={document.text} />
      {!!document.pages?.length && <PdfPages pages={document.pages} />}
      {!!document.tables?.length && (
        <GstIntakeTables tables={document.tables} />
      )}
      <fieldset disabled={busy || readonly}>
        <Select
          label="Intake decision"
          value={decision}
          options={{
            "": "Choose a reviewed decision",
            included: "Included — link represented records",
            supporting: "Supporting evidence only",
            excluded: "Excluded with reason",
            duplicate: "Duplicate — link existing represented records",
          }}
          onChange={(next) => {
            changed();
            setDecision(next);
            setEntries([]);
            setEntryIds([]);
            setBankRowIds([]);
            setManual(false);
            setMapped(null);
            setMappingTouched(false);
          }}
        />
        {financial && (
          <>
            <h3>Represented historical records</h3>
            {!!missingLinks.length && (
              <Paged items={missingLinks} label="missing represented links">
                {(rows) => (
                  <ul>
                    {rows.map((link, i) => (
                      <li key={i}>{link.message}</li>
                    ))}
                  </ul>
                )}
              </Paged>
            )}
            {(entryIds.length > 0 || bankRowIds.length > 0) && (
              <button
                className="text-button"
                onClick={() => {
                  changed();
                  setEntryIds([]);
                  setBankRowIds([]);
                }}
              >
                Clear represented record links
              </button>
            )}
            <p className="accounting-copy">
              Link records in this file. Document links cannot represent a
              financial duplicate.
            </p>
            <Paged items={file.entries} label="source links" search>
              {(rows) => (
                <div>
                  {rows.map((entry) => (
                    <Check
                      key={entry.id}
                      label={`Link source ${sourceLabel(entry)} · Record ${entry.id}`}
                      value={entryIds.includes(entry.id)}
                      onChange={() => toggle(entry.id, entryIds, setEntryIds)}
                    />
                  ))}
                </div>
              )}
            </Paged>
            <Paged items={file.bankRows} label="bank links" search>
              {(rows) => (
                <div>
                  {rows.map((row) => (
                    <Check
                      key={row.id}
                      label={`Link movement ${row.date} ${row.reference} ${moneyText(row.amountCents)} · Record ${row.id}`}
                      value={bankRowIds.includes(row.id)}
                      onChange={() => toggle(row.id, bankRowIds, setBankRowIds)}
                    />
                  ))}
                </div>
              )}
            </Paged>
          </>
        )}
        {decision === "included" && (
          <>
            {!!document.tables?.length && (
              <GstIntakeTable
                document={document}
                file={file}
                busy={busy}
                readonly={readonly}
                changed={() => {
                  changed();
                  setMappingTouched(true);
                }}
                onConflict={onConflict}
                onPreview={setMapped}
              />
            )}
            <button
              className="button secondary"
              disabled={manual}
              onClick={() => {
                changed();
                setManual(true);
              }}
            >
              Prepare manual source from document
            </button>
            {entries.length > 0 && (
              <>
                <p>
                  {entries.length} staged source records; nothing saved until
                  the document decision is saved.
                </p>
                <Paged items={entries} label="staged sources">
                  {(rows) => (
                    <ul>
                      {rows.map((entry, i) => (
                        <li key={i}>{sourceLabel(entry)}</li>
                      ))}
                    </ul>
                  )}
                </Paged>
                <button
                  className="text-button"
                  onClick={() => {
                    changed();
                    setEntries([]);
                  }}
                >
                  Discard staged sources
                </button>
              </>
            )}
          </>
        )}
        <Text
          label="Document review reason"
          value={reason}
          maxLength={4000}
          onChange={(next) => {
            changed();
            setReason(next);
          }}
          required
        />
        {tableAccounting && (
          <p className="accounting-copy">
            Saved table provenance: {tableAccounting}
          </p>
        )}
        {new TextEncoder().encode(fullReason).length > 4000 && (
          <p role="alert">
            Reason and row accounting exceed 4,000 UTF-8 bytes. Shorten the
            reason or use a simpler explicit row selection; nothing will be
            dropped.
          </p>
        )}
        <Check
          label="I reviewed this document, its aliases, extraction warnings and row accounting."
          value={reviewed}
          onChange={(value) => {
            dirty(true, "intake-review");
            setReviewed(value);
          }}
        />
        <ErrorNotice error={error} />
        <div className="accounting-actions">
          <button
            className="button primary"
            disabled={!valid || manual}
            onClick={save}
          >
            Save document decision atomically
          </button>
        </div>
      </fieldset>
      <button
        className="button secondary"
        disabled={busy}
        onClick={() => {
          if (leave("intake-review")) close();
        }}
      >
        Close document review
      </button>
      {manual && !readonly && (
        <SourceEditor
          entry={{ evidenceReference: document.path }}
          documents={documents}
          busy={busy}
          dirty={changed}
          cancel={() => {
            if (leave("intake-review")) {
              setManual(false);
              dirty(entries.length > 0 || !!reason, "intake-review");
            }
          }}
          save={async (make) => {
            try {
              const entry = make();
              setEntries((prior) => [...prior, entry]);
              setManual(false);
              dirty(true, "intake-review");
              setError("");
            } catch (failure) {
              setError(failure.message);
            }
          }}
        />
      )}
    </section>
  );
}
function PdfPages({ pages }) {
  const [index, setIndex] = useState(0),
    page = pages[Math.min(index, pages.length - 1)];
  return (
    <details className="gst-details">
      <summary>PDF page extraction · {pages.length} pages</summary>
      <Select
        label="PDF page"
        value={index}
        onChange={(value) => setIndex(Number(value))}
        options={Object.fromEntries(
          pages.map((item, i) => [i, `Page ${item.number} · ${item.method}`]),
        )}
      />
      <ul>
        {page.warnings.map((warning, i) => (
          <li key={i}>{warning}</li>
        ))}
      </ul>
      <ExtractedText
        key={index}
        text={page.text}
        label={`PDF page ${page.number}`}
      />
    </details>
  );
}
