import { useEffect, useRef, useState } from "react";
import { Check, Field, Paged, Select, Text } from "./GstFields.jsx";
import {
  entryForm,
  entryPayload,
  moneyText,
  readFile,
  sourceKinds,
  taxCodes,
} from "./gst.js";
import GstImport from "./GstImport.jsx";
import GstIntake from "./GstIntake.jsx";
export function SourceEditor({ entry, documents, busy, save, dirty, cancel }) {
  const [value, setValue] = useState(() => entryForm(entry));
  const first = useRef(null);
  useEffect(() => {
    first.current?.focus();
  }, []);
  const purchase = ["purchase", "purchase_credit"].includes(value.kind),
    credit = value.kind.endsWith("_credit");
  function update(key, next) {
    setValue((prior) => ({ ...prior, [key]: next }));
    dirty(true, "source");
  }
  const field = (label, key, props = {}) => (
    <Field
      label={label}
      value={value[key]}
      onChange={(v) => update(key, v)}
      {...props}
    />
  );
  const check = (label, key) => (
    <Check label={label} value={value[key]} onChange={(v) => update(key, v)} />
  );
  async function submit(event) {
    event.preventDefault();
    await save(() => entryPayload(value));
  }
  return (
    <section className="panel" aria-label="Source editor">
      <h3 ref={first} tabIndex={-1}>
        {entry?.id ? "Edit historical source" : "New historical source"}
      </h3>
      <p className="accounting-copy">
        Enter the original recorded amounts explicitly. Recorded cash and
        reviewed tax remain separate; missing facts remain draft blockers.
      </p>
      <form onSubmit={submit}>
        <fieldset disabled={busy}>
          <div className="gst-form-grid">
            <Select
              label="Source kind"
              value={value.kind}
              onChange={(v) => update("kind", v)}
              options={sourceKinds}
            />
            {field("Tax-point date", "taxDate", {
              type: "date",
              help: "Review earlier payment / due-date rules; a statement date alone does not establish the tax point.",
            })}
            {field("Document date", "documentDate", { type: "date" })}
            {field("Document reference", "documentNumber")}
            {field("Customer / supplier", "party")}
            {field("Description", "description")}
            {field("Recorded net · CAD", "net", {
              required: true,
              inputMode: "decimal",
            })}
            {field("Recorded GST/HST · CAD", "tax", {
              required: true,
              inputMode: "decimal",
            })}
            {field("Recorded other tax · CAD", "otherTax", {
              required: true,
              inputMode: "decimal",
            })}
            {field("Recorded gross · CAD", "gross", {
              required: true,
              inputMode: "decimal",
            })}
            <Select
              label="Tax classification"
              value={value.taxCode}
              onChange={(v) => update("taxCode", v)}
              options={taxCodes}
            />
          </div>
          <div className="gst-checks">
            {check(
              "I confirmed the tax point from the source facts.",
              "taxPointConfirmed",
            )}
            {check("I reviewed the tax treatment.", "taxReviewed")}
          </div>
          <fieldset className="accounting-line">
            <legend>Invoice evidence</legend>
            <p className="accounting-copy">
              Choose a private checked document from this file, or identify and
              verify a retained paper/external original. A bank payment alone is
              not invoice evidence.
            </p>
            <div className="gst-form-grid">
              <Select
                label="Supporting document"
                value={value.evidenceId}
                onChange={(v) => update("evidenceId", v)}
                options={{
                  "": "Choose uploaded document",
                  ...Object.fromEntries(
                    documents.map((doc) => [doc.id, doc.name]),
                  ),
                }}
              />
              {field("Retained-original reference", "evidenceReference")}
            </div>
            {check(
              "I checked the original supporting evidence.",
              "evidenceVerified",
            )}
          </fieldset>
          {purchase && (
            <fieldset className="accounting-line">
              <legend>Purchase eligibility & documentation</legend>
              <div className="gst-form-grid">
                {field("Commercial use · percent", "businessPercent", {
                  inputMode: "decimal",
                  help: "0–100 with up to two decimal places. Use the supported commercial allocation; no default eligibility is assumed.",
                })}
                <Select
                  label="Expense category"
                  value={value.expenseCategory}
                  onChange={(v) => update("expenseCategory", v)}
                  options={{
                    "": "Choose category",
                    operating: "Operating expense",
                    meals: "Meals (ordinary 50% restriction)",
                    capital: "Capital property — reviewed calculation",
                    vehicle: "Vehicle — reviewed calculation",
                    ineligible: "Ineligible / personal",
                    reviewed_other: "Other reviewed calculation",
                  }}
                />
                {field("Supplier GST/HST registration", "supplierGstNumber", {
                  help: "Required when total paid/payable is CAD 100 or more.",
                })}
                {field("Buyer name", "buyerName")}
                {field("Payment terms", "paymentTerms", {
                  help: "Buyer, description and payment terms required at CAD 500 or more.",
                })}
              </div>
            </fieldset>
          )}
          {credit && (
            <fieldset className="accounting-line">
              <legend>Credit-note original & claim history</legend>
              <div className="gst-form-grid">
                {field("Original invoice reference", "creditReference")}
                {field("Original invoice tax date", "creditOriginalDate", {
                  type: "date",
                })}
                {field("Original recorded tax · CAD", "creditOriginalTax", {
                  inputMode: "decimal",
                })}
                {field("Original recorded gross · CAD", "creditOriginalGross", {
                  inputMode: "decimal",
                })}
                {value.kind === "sales_credit" ? (
                  <>
                    {field(
                      "Original sales tax accounted · CAD",
                      "creditTaxPreviouslyAccountedAmount",
                      { inputMode: "decimal" },
                    )}
                    {field(
                      "Reviewed revenue reduction · CAD",
                      "creditRevenue",
                      { inputMode: "decimal" },
                    )}
                  </>
                ) : (
                  <>
                    {field(
                      "ITC previously claimed · CAD",
                      "creditItcPreviouslyClaimed",
                      { inputMode: "decimal" },
                    )}
                    {field(
                      "Unclaimed current ITC reduction · CAD",
                      "unclaimedCreditReduction",
                      { inputMode: "decimal" },
                    )}
                  </>
                )}
              </div>
              {value.kind === "sales_credit" &&
                check(
                  "Original sales tax was accounted for in net tax.",
                  "creditTaxPreviouslyAccounted",
                )}
              <p className="accounting-copy">
                For an original outside this file, explicitly review its
                original date, gross, tax and special-case facts. A tax-only
                note does not automatically reduce revenue.
              </p>
            </fieldset>
          )}
          <details
            className="gst-details"
            open={Boolean(value.specialCase && value.specialCase !== "none")}
          >
            <summary>Reviewed tax calculations & special cases</summary>
            <div className="gst-form-grid">
              <Select
                label="Special case"
                value={value.specialCase}
                onChange={(v) => update("specialCase", v)}
                options={{
                  "": "None identified",
                  none: "None",
                  tax_break_2025: "2025 tax break — qualifying facts required",
                  pre_registration: "Pre-registration",
                  prior_itc: "Prior ITC — use reviewed adjustment",
                  capital: "Capital",
                  vehicle: "Vehicle",
                  real_property: "Real property",
                  simplified_digital_supplier: "Simplified digital supplier",
                  deposit: "Deposit",
                  gift_certificate: "Gift certificate",
                  conditional_sale: "Conditional sale",
                  cross_year_credit: "Cross-year credit",
                  other: "Other reviewed case",
                }}
              />
              {field("Reviewed reportable tax · CAD", "reportableTax", {
                inputMode: "decimal",
              })}
              {purchase &&
                field("Reviewed eligible ITC · CAD", "reviewedItc", {
                  inputMode: "decimal",
                })}
            </div>
            <Text
              label="Tax review reason / supporting calculation"
              value={value.reviewReason}
              onChange={(v) => update("reviewReason", v)}
            />
            {check(
              "I reviewed the special-case facts and eligibility calculation.",
              "specialCaseReviewed",
            )}
            <p className="accounting-copy">
              Tax-break treatment requires qualifying supply, payment and
              delivery facts. Prior, pre-registration, capital, vehicle and
              other special claims require their supported calculations.
            </p>
          </details>
          <fieldset className="accounting-line">
            <legend>Unallocated settlement explanation</legend>
            <Select
              label="Settlement treatment"
              value={value.settlementType}
              onChange={(v) => update("settlementType", v)}
              options={{
                unresolved: "Unresolved / match statement movements",
                unpaid: "Unpaid / accrual",
                cash: "Cash outside statements",
                outside_period: "Settled outside reporting period",
                noncash: "Noncash",
              }}
            />
            <Text
              label="Settlement explanation"
              value={value.settlementReason}
              onChange={(v) => update("settlementReason", v)}
            />
            {check(
              "I reviewed this settlement explanation.",
              "settlementReviewed",
            )}
          </fieldset>
          <div className="accounting-actions">
            <button className="button primary">Save source</button>
            <button type="button" className="button secondary" onClick={cancel}>
              Close source editor
            </button>
          </div>
        </fieldset>
      </form>
    </section>
  );
}
export default function GstRecords({
  file,
  documents,
  busy,
  mutate,
  dirty,
  leave,
  download,
  readonly,
  onConflict,
  onIntakePending,
  reloadFile,
}) {
  const [editing, setEditing] = useState(null),
    [editorVersion, setEditorVersion] = useState(0),
    [deleteId, setDeleteId] = useState(""),
    [upload, setUpload] = useState(null);
  const uploadVersion = useRef(0),
    newButton = useRef(null);
  useEffect(
    () => () => {
      uploadVersion.current++;
    },
    [],
  );
  function editSource(entry) {
    if (leave("source")) {
      setEditing(entry);
      setEditorVersion((value) => value + 1);
    }
  }
  function close() {
    if (leave("source")) {
      setEditing(null);
      dirty(false, "source");
      newButton.current?.focus();
    }
  }
  async function save(make) {
    const saved = await mutate("entries", () => ({ entry: make() }));
    if (saved) {
      setEditing(null);
      newButton.current?.focus();
    }
  }
  async function attach() {
    if (!upload) return;
    const chosen = upload,
      version = ++uploadVersion.current;
    await mutate("documents", async () => {
      if (chosen.size > 4 * 1024 * 1024)
        throw new Error("Each attachment must be 4 MiB or smaller.");
      if (!["application/pdf", "image/jpeg", "image/png"].includes(chosen.type))
        throw new Error("Choose a PDF, JPEG or PNG file.");
      const data = await readFile(chosen, "base64");
      if (version !== uploadVersion.current)
        throw new Error(
          "Document selection changed. Choose the document again.",
        );
      return {
        name: chosen.name,
        mime: chosen.type,
        base64: data.slice(data.indexOf(",") + 1),
      };
    }).then((saved) => {
      if (saved) setUpload(null);
    });
  }
  return (
    <div className="accounting-stack">
      <section className="panel">
        <div className="panel-heading">
          <div>
            <p className="eyebrow">HISTORICAL RECORDS ONLY</p>
            <h2>Sources & evidence</h2>
            <p>
              Enter mixed spreadsheet and document records for this business and
              period. No sample, store or provider transactions are imported.
            </p>
          </div>
          {!readonly && (
            <button
              ref={newButton}
              className="button primary"
              disabled={busy}
              onClick={() => editSource({})}
            >
              New source record
            </button>
          )}
        </div>
        {!file.entries.length ? (
          <div className="accounting-empty">
            <h3>No historical source records yet</h3>
            <p>
              Add actual invoices, expenses, credit notes and other revenue from
              the client’s retained records.
            </p>
          </div>
        ) : (
          <Paged items={file.entries} label="source records" search>
            {(rows) => (
              <div
                className="accounting-table-wrap"
                role="region"
                aria-label="Historical source records"
                tabIndex={0}
              >
                <table className="accounting-table">
                  <thead>
                    <tr>
                      <th>Source</th>
                      <th>Date / reference</th>
                      <th>Recorded gross</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((entry) => (
                      <tr key={entry.id}>
                        <th scope="row">
                          {sourceKinds[entry.kind]}
                          <small>{entry.party || "Party missing"}</small>
                        </th>
                        <td>
                          {entry.taxDate || "Tax point missing"}
                          <small>
                            {entry.documentNumber || "Reference missing"}
                          </small>
                        </td>
                        <td>{moneyText(entry.grossCents)}</td>
                        <td>
                          {!readonly && (
                            <div className="accounting-actions">
                              <button
                                className="text-button"
                                disabled={busy}
                                onClick={() => editSource(entry)}
                                aria-label={`Edit source ${entry.documentNumber || entry.id}`}
                              >
                                Edit
                              </button>
                              <button
                                className="text-button"
                                disabled={busy}
                                onClick={() => {
                                  if (leave("source")) {
                                    setEditing(null);
                                    setDeleteId(entry.id);
                                  }
                                }}
                                aria-label={`Delete source ${entry.documentNumber || entry.id}`}
                              >
                                Delete
                              </button>
                            </div>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Paged>
        )}
        {deleteId && (
          <div className="accounting-confirm">
            <p>
              Delete this source and its statement allocations? Review
              confirmations will be reset.
            </p>
            <button
              className="button secondary"
              disabled={busy}
              onClick={async () => {
                if (await mutate(`entries/${deleteId}/delete`, {}))
                  setDeleteId("");
              }}
            >
              Confirm delete source
            </button>
            <button
              className="text-button"
              disabled={busy}
              onClick={() => setDeleteId("")}
            >
              Keep source
            </button>
          </div>
        )}
      </section>
      <GstIntake
        file={file}
        documents={documents}
        busy={busy}
        mutate={mutate}
        dirty={dirty}
        leave={leave}
        readonly={readonly}
        onConflict={onConflict}
        onPending={onIntakePending}
        reloadFile={reloadFile}
      />
      {editing && !readonly && (
        <SourceEditor
          key={`${editing.id || "new"}-${editorVersion}`}
          entry={editing}
          documents={documents}
          busy={busy}
          dirty={dirty}
          cancel={close}
          save={save}
        />
      )}
      {!readonly && (
        <GstImport
          onConflict={onConflict}
          file={file}
          busy={busy}
          mutate={mutate}
          dirty={dirty}
          download={download}
        />
      )}
      <section className="panel">
        <h3>Private source documents</h3>
        <p className="accounting-copy">
          Checked PDF, JPEG or PNG · up to 4 MiB each, 32 MiB and 500 documents
          per file. Uploads preserve originals; tax eligibility still needs
          review. Larger collections can use verified retained-original
          references.
        </p>
        {!readonly && (
          <div className="gst-form-grid">
            <label className="field">
              Choose supporting document
              <input
                key={upload ? "chosen" : "blank"}
                type="file"
                accept="application/pdf,image/jpeg,image/png"
                disabled={busy}
                onChange={(event) => {
                  uploadVersion.current++;
                  setUpload(event.target.files?.[0] || null);
                  dirty(Boolean(event.target.files?.[0]), "upload");
                }}
              />
            </label>
            <button
              className="button secondary"
              disabled={!upload || busy}
              onClick={attach}
            >
              Upload checked source
            </button>
          </div>
        )}
        {upload && (
          <p className="accounting-copy">
            Selected: {upload.name} · {upload.size} bytes
          </p>
        )}
        <Paged items={documents} label="documents" search>
          {(rows) => (
            <ul className="gst-document-list">
              {rows.map((doc) => (
                <li key={doc.id}>
                  <div>
                    <strong>{doc.name}</strong>
                    <small>
                      {doc.mime} · {doc.size} bytes · {doc.createdAt}
                      <br />
                      SHA-256 {doc.digest}
                    </small>
                  </div>
                  <button
                    className="button secondary"
                    disabled={busy}
                    onClick={() =>
                      download(`files/${file.id}/documents/${doc.id}`, doc.name)
                    }
                  >
                    Download {doc.name}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Paged>
      </section>
    </div>
  );
}
