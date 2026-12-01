import { useRef, useState } from "react";
import { Check, Field, Issues, Paged, Select, Text } from "./GstFields.jsx";
import {
  adjustmentKinds,
  adjustmentLines,
  attestations,
  moneyText,
  optionalDecimal,
  parseGstMoney,
} from "./gst.js";
const worksheet = {
  101: "Sales and other revenue (whole-dollar return amount)",
  103: "GST/HST collected or collectible",
  104: "Additions to tax",
  105: "Total GST/HST and additions",
  106: "Eligible input tax credits",
  107: "Deductions from net tax",
  108: "Total credits and deductions",
  109: "Net tax",
  110: "Instalments and other annual-filer payments",
  111: "Permitted rebates",
  112: "Total other credits",
  "113A": "Balance after credits",
  205: "Real property tax",
  405: "Other self-assessed GST/HST",
  "113B": "Total other debits",
  "113C": "Final balance",
  114: "Refund claimed",
  115: "Amount owing",
};
const lineOrder = [
  "101",
  "103",
  "104",
  "105",
  "106",
  "107",
  "108",
  "109",
  "110",
  "111",
  "112",
  "113A",
  "205",
  "405",
  "113B",
  "113C",
  "114",
  "115",
];
function AdjustmentEditor({ adjustment, busy, save, dirty, cancel }) {
  const [value, setValue] = useState(() => ({
    ...adjustment,
    kind: adjustment.kind || "manual",
    line: adjustment.line || "104",
    amount: optionalDecimal(adjustment.amountCents),
    originalGross: optionalDecimal(adjustment.originalGrossCents),
    originalTax: optionalDecimal(adjustment.originalTaxCents),
    affectedGross: optionalDecimal(adjustment.affectedGrossCents),
  }));
  function update(key, next) {
    setValue((prior) => ({
      ...prior,
      [key]: next,
      ...(key === "kind" ? { line: adjustmentLines[next][0] } : {}),
    }));
    dirty(true, "adjustment");
  }
  const prior = ["prior_itc", "pre_registration_itc"].includes(value.kind),
    badDebt = value.kind.startsWith("bad_debt_");
  const field = (label, key, props = {}) => (
    <Field
      label={label}
      value={value[key]}
      onChange={(v) => update(key, v)}
      {...props}
    />
  );
  function payload() {
    const result = {};
    for (const key of [
      "id",
      "kind",
      "line",
      "date",
      "reference",
      "reason",
      "evidenceReference",
      "reviewed",
      "eligibilityConfirmed",
      "originalPeriodEnd",
      "claimDeadline",
      "rebateForm",
      "applicationPrepared",
    ])
      if (value[key] !== undefined && value[key] !== "")
        result[key] = value[key];
    result.amountCents = parseGstMoney(value.amount);
    if (typeof value.previouslyClaimed === "boolean")
      result.previouslyClaimed = value.previouslyClaimed;
    for (const key of ["originalGross", "originalTax", "affectedGross"])
      if (value[key]) result[`${key}Cents`] = parseGstMoney(value[key]);
    return result;
  }
  return (
    <section className="panel">
      <h3>{adjustment.id ? "Edit adjustment" : "New reviewed adjustment"}</h3>
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          await save(payload);
        }}
      >
        <fieldset disabled={busy}>
          <div className="gst-form-grid">
            <Select
              label="Adjustment kind"
              value={value.kind}
              onChange={(v) => update("kind", v)}
              options={adjustmentKinds}
            />
            <Select
              label="Return line"
              value={value.line}
              onChange={(v) => update("line", v)}
              options={Object.fromEntries(
                adjustmentLines[value.kind].map((line) => [
                  line,
                  `${line} · ${worksheet[line]}`,
                ]),
              )}
            />
            {field("Adjustment amount · CAD", "amount", {
              required: true,
              inputMode: "decimal",
            })}
            {field("Adjustment / payment date", "date", { type: "date" })}
            {field("Adjustment source reference", "reference")}
            {field("Adjustment evidence reference", "evidenceReference")}
          </div>
          <Text
            label="Adjustment reason & period attribution"
            value={value.reason}
            onChange={(v) => update("reason", v)}
          />
          {(prior || badDebt) && (
            <fieldset className="accounting-line">
              <legend>Original-period & claim history</legend>
              <div className="gst-form-grid">
                {field("Original period end", "originalPeriodEnd", {
                  type: "date",
                })}
                {field("Applicable claim deadline", "claimDeadline", {
                  type: "date",
                })}
                <Select
                  label="Previously claimed / deducted"
                  value={
                    value.previouslyClaimed === true
                      ? "true"
                      : value.previouslyClaimed === false
                        ? "false"
                        : ""
                  }
                  onChange={(v) =>
                    update(
                      "previouslyClaimed",
                      v === "" ? undefined : v === "true",
                    )
                  }
                  options={{
                    "": "Choose reviewed history",
                    false: "No — not previously claimed / deducted",
                    true: "Yes — previously claimed / deducted",
                  }}
                />
              </div>
              <p className="accounting-copy">
                Confirm the applicable deadline against actual preparation and
                intended filing dates. Prior ITCs and writeoffs require
                unclaimed history; bad-debt recovery requires a prior deduction.
              </p>
            </fieldset>
          )}
          {badDebt && (
            <fieldset className="accounting-line">
              <legend>Reviewed bad-debt source calculation</legend>
              <div className="gst-form-grid">
                {field("Original debt gross · CAD", "originalGross", {
                  inputMode: "decimal",
                })}
                {field("Original debt GST/HST · CAD", "originalTax", {
                  inputMode: "decimal",
                })}
                {field("Gross written off / recovered · CAD", "affectedGross", {
                  inputMode: "decimal",
                })}
              </div>
              <p className="accounting-copy">
                Review original tax accounted/remitted, arm’s-length debt,
                actual writeoff or recovery, history and proportional
                calculation. Unpaid does not establish a bad debt.
              </p>
            </fieldset>
          )}
          {value.kind === "rebate" && (
            <fieldset className="accounting-line">
              <legend>Permitted rebate application</legend>
              {field("Rebate application / form", "rebateForm")}
              <Check
                label="The permitted rebate application is prepared; OpenTin does not submit it."
                value={value.applicationPrepared}
                onChange={(v) => update("applicationPrepared", v)}
              />
            </fieldset>
          )}
          <div className="gst-checks">
            <Check
              label="I reviewed this adjustment and supporting calculation."
              value={value.reviewed}
              onChange={(v) => update("reviewed", v)}
            />
            <Check
              label="I confirmed this adjustment’s eligibility and checked for duplicate claims."
              value={value.eligibilityConfirmed}
              onChange={(v) => update("eligibilityConfirmed", v)}
            />
          </div>
          <div className="accounting-actions">
            <button className="button primary">Save adjustment</button>
            <button type="button" className="button secondary" onClick={cancel}>
              Close adjustment editor
            </button>
          </div>
        </fieldset>
      </form>
    </section>
  );
}
function Confirmations({ file, busy, mutate, dirty }) {
  const [value, setValue] = useState(() =>
    Object.fromEntries(
      Object.keys(attestations).map((key) => [
        key,
        file.attestations?.[key] === true,
      ]),
    ),
  );
  return (
    <form
      onSubmit={async (event) => {
        event.preventDefault();
        await mutate("attestations", { attestations: value });
      }}
    >
      <fieldset disabled={busy}>
        <legend>Review confirmations for the saved revision</legend>
        <p className="accounting-copy">
          Every mutation resets prior confirmations. Check only what has
          actually been reviewed, then save all five together.
        </p>
        <div className="gst-checks">
          {Object.entries(attestations).map(([key, label]) => (
            <Check
              key={key}
              label={label}
              value={value[key]}
              onChange={(v) => {
                setValue((prior) => ({ ...prior, [key]: v }));
                dirty(true, "attestations");
              }}
            />
          ))}
        </div>
        <button className="button primary">Save review confirmations</button>
      </fieldset>
    </form>
  );
}
export default function GstReview({
  detail,
  busy,
  mutate,
  dirty,
  leave,
  download,
  owner,
  readonly,
}) {
  const { file, calculation, reconciliation, approvals = [] } = detail;
  const [editing, setEditing] = useState(null),
    [editorVersion, setEditorVersion] = useState(0),
    [deleting, setDeleting] = useState(""),
    [reason, setReason] = useState(""),
    [approvalId, setApprovalId] = useState("");
  const newButton = useRef(null);
  const blockers =
    (calculation.issues?.length || 0) + (reconciliation.issues?.length || 0);
  const ready =
    Object.keys(attestations).every(
      (key) => file.attestations?.[key] === true,
    ) &&
    blockers === 0 &&
    !detail.restoredReviewRequired;
  const approval =
    approvals.find(
      (item) => item.id === (detail.currentApprovalId || approvalId),
    ) || (file.status === "approved" ? approvals.at(-1) : null);
  function editAdjustment(item) {
    if (leave("adjustment")) {
      setEditing(item);
      setEditorVersion((version) => version + 1);
    }
  }
  async function save(make) {
    if (await mutate("adjustments", () => ({ adjustment: make() }))) {
      setEditing(null);
      newButton.current?.focus();
    }
  }
  return (
    <div className="accounting-stack">
      <section className="panel">
        <div className="panel-heading">
          <div>
            <p className="eyebrow">SAVED RETURN WORKING COPY</p>
            <h2>Review & export</h2>
            <p>
              {file.status === "approved"
                ? "Frozen figures as of approval"
                : "Draft figures as of"}{" "}
              {detail.asOfDate || "unknown date"} · Revision {file.revision}.
              Prepared for review; nothing is submitted or paid.
            </p>
          </div>
          <span className="accounting-badge">{blockers} saved blockers</span>
        </div>
        {file.status === "approved" && approval && (
          <div className="gst-frozen">
            <h3>Frozen approval</h3>
            <p>
              Revision {approval.revision} · reviewed source revision{" "}
              {approval.sourceRevision}
              <br />
              Approved {approval.approvedAt} by{" "}
              {approval.actor?.displayName || approval.actor?.id || "Owner"}
            </p>
            <p>
              Rules {approval.rulesVersion} · SHA-256{" "}
              <code>{approval.digest}</code>
            </p>
          </div>
        )}
        <p className="accounting-copy">
          Exact revenue: <strong>{moneyText(calculation.revenueCents)}</strong>.
          Line 101 below is rounded to the nearest whole dollar. Tax and ITC
          lines retain cents. Lines 112 and 113A/B/C are worksheet calculations.
        </p>
        <div
          className="accounting-table-wrap"
          role="region"
          aria-label="Return worksheet"
          tabIndex={0}
        >
          <table className="accounting-table gst-return-worksheet" aria-label="GST/HST worksheet">
            <thead>
              <tr>
                <th>Line</th>
                <th>Description</th>
                <th>CAD</th>
              </tr>
            </thead>
            <tbody>
              {lineOrder.map((line) => (
                <tr key={line}>
                  <th scope="row">{line}</th>
                  <td>{worksheet[line]}</td>
                  <td>{moneyText(calculation.lines?.[line])}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <Issues items={calculation.issues || []} label="Calculation blockers" />
        <Issues
          items={reconciliation.issues || []}
          label="Reconciliation blockers"
        />
      </section>
      <section className="panel">
        <div className="panel-heading">
          <h3>Reviewed adjustments</h3>
          {!readonly && (
            <button
              ref={newButton}
              className="button secondary"
              disabled={busy}
              onClick={() => editAdjustment({})}
            >
              New adjustment
            </button>
          )}
        </div>
        <Paged items={file.adjustments} label="adjustments" search>
          {(rows) => (
            <ul className="gst-simple-list">
              {rows.map((item) => (
                <li key={item.id}>
                  <strong>
                    {item.reference || "Reference missing"} ·{" "}
                    {adjustmentKinds[item.kind]} · Line {item.line} ·{" "}
                    {moneyText(item.amountCents)}
                  </strong>
                  <p>{item.reason}</p>
                  {!readonly && (
                    <div className="accounting-actions">
                      <button
                        className="text-button"
                        disabled={busy}
                        onClick={() => editAdjustment(item)}
                      >
                        Edit adjustment {item.reference || item.id}
                      </button>
                      <button
                        className="text-button"
                        disabled={busy}
                        onClick={() => setDeleting(item.id)}
                      >
                        Delete adjustment {item.reference || item.id}
                      </button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Paged>
        {deleting && !readonly && (
          <div className="accounting-confirm">
            <p>
              Delete this reviewed adjustment and reset the current
              confirmations?
            </p>
            <button
              className="button secondary"
              disabled={busy}
              onClick={async () => {
                if (await mutate(`adjustments/${deleting}/delete`, {}))
                  setDeleting("");
              }}
            >
              Confirm delete adjustment
            </button>
            <button
              className="text-button"
              disabled={busy}
              onClick={() => setDeleting("")}
            >
              Keep adjustment
            </button>
          </div>
        )}
      </section>
      {editing && !readonly && (
        <AdjustmentEditor
          key={`${editing.id || "new"}-${editorVersion}`}
          adjustment={editing}
          busy={busy}
          dirty={dirty}
          save={save}
          cancel={() => {
            if (leave("adjustment")) {
              setEditing(null);
              newButton.current?.focus();
            }
          }}
        />
      )}
      <section className="panel">
        {!readonly ? (
          <>
            <Confirmations
              key={file.revision}
              file={file}
              busy={busy}
              mutate={mutate}
              dirty={dirty}
            />
            <div className="gst-approval">
              <h3>Owner approval</h3>
              <p className="accounting-copy">
                Approval freezes this checked working copy and its evidence
                provenance. It does not file a return or authorize payment.
              </p>
              {owner ? (
                <button
                  className="button primary"
                  disabled={busy || !ready}
                  onClick={() => {
                    if (leave()) mutate("approve", {});
                  }}
                >
                  Approve working copy
                </button>
              ) : (
                <p>Only an owner can approve a working copy.</p>
              )}
              {!ready && (
                <p className="accounting-copy">
                  Resolve all saved calculation and reconciliation blockers and
                  save all five confirmations before approval.
                </p>
              )}
            </div>
          </>
        ) : (
          <p>
            This file is read-only. An owner must reopen it with a reason before
            editing.
          </p>
        )}
        {(file.status === "approved" || detail.restoredReviewRequired) && (
          <div className="gst-approval">
            <h3>
              {detail.restoredReviewRequired
                ? "Restored file requires owner review"
                : "Reopen for correction"}
            </h3>
            {owner ? (
              <form
                onSubmit={async (event) => {
                  event.preventDefault();
                  if (await mutate("reopen", { reason })) setReason("");
                }}
              >
                <fieldset disabled={busy}>
                  <Text
                    label="Reopen reason"
                    value={reason}
                    onChange={(v) => {
                      setReason(v);
                      dirty(true, "reopen");
                    }}
                    required
                  />
                  <button
                    className="button secondary"
                    disabled={!reason.trim()}
                  >
                    Reopen working copy
                  </button>
                </fieldset>
              </form>
            ) : (
              <p>
                Only an owner can reopen this file. Prior frozen approvals
                remain available.
              </p>
            )}
          </div>
        )}
      </section>
      <section className="panel">
        <h3>Download preparation package</h3>
        <p className="accounting-copy">
          Download the CRA working-copy PDF or printable HTML. Worksheet CSV,
          exact JSON and portable ZIP retain provenance. Draft downloads include
          blockers. Approved versions preserve their frozen bytes and SHA-256
          digest.
        </p>
        <Select
          label="Export version"
          value={approvalId}
          onChange={setApprovalId}
          disabled={busy}
          options={{
            "":
              file.status === "approved"
                ? "Current frozen approved version"
                : "Current draft — includes blockers",
            ...Object.fromEntries(
              approvals.map((item) => [
                item.id,
                `Frozen revision ${item.revision} · ${item.approvedAt}`,
              ]),
            ),
          }}
        />
        <div className="accounting-actions">
          {[
            ["html", "Printable HTML"],
            ["pdf", "CRA working-copy PDF"],
            ["csv", "Worksheet CSV"],
            ["json", "Exact snapshot JSON"],
            ["zip", "Portable evidence ZIP"],
          ].map(([format, label]) => (
            <button
              key={format}
              className="button secondary"
              disabled={busy}
              onClick={() =>
                download(
                  `files/${file.id}/export?format=${format}${approvalId ? `&approvalId=${encodeURIComponent(approvalId)}` : ""}`,
                  `gst-2025-${file.id}.${format}`,
                )
              }
            >
              {label}
            </button>
          ))}
        </div>
        {approvalId && (
          <p className="accounting-copy">
            Selected historical approval SHA-256:{" "}
            {approvals.find((item) => item.id === approvalId)?.digest}
          </p>
        )}
      </section>
      <section className="panel">
        <h3>Preparation history</h3>
        <Paged items={file.events || []} label="history events">
          {(rows) => (
            <ul className="gst-simple-list">
              {rows.map((item, index) => (
                <li key={index}>
                  {item.action} · {item.at || item.time || item.createdAt} ·
                  Revision {item.revision}
                  <small>
                    {item.actor?.displayName || item.actor?.id} {item.reason}
                  </small>
                </li>
              ))}
            </ul>
          )}
        </Paged>
      </section>
    </div>
  );
}
