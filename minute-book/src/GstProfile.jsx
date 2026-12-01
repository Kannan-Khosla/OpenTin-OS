import { useRef, useState } from "react";
import { Check, Field, Select } from "./GstFields.jsx";
import { gstDefaults, profilePayload } from "./gst.js";
export default function GstProfile({
  profile,
  create = false,
  busy,
  save,
  dirty,
  cancel,
}) {
  const [value, setValue] = useState(() => ({
    ...(create ? gstDefaults : {}),
    ...profile,
  }));
  const first = useRef(null);
  function update(key, next) {
    setValue((prior) => ({
      ...prior,
      [key]: next,
      ...(["periodStart", "periodEnd", "reportingFrequency"].includes(key) &&
      prior[key] !== next
        ? { periodConfirmed: false }
        : {}),
    }));
    dirty(true, "profile");
  }
  async function submit(event) {
    event.preventDefault();
    const saved = await save(profilePayload(value));
    if (saved) first.current?.focus();
  }
  return (
    <section className="panel">
      <div className="panel-heading">
        <div>
          <p className="eyebrow">HISTORICAL BUSINESS SCOPE</p>
          <h2>{create ? "New historical file" : "Business & period"}</h2>
          <p>
            Alberta · Regular Method · CAD. Confirm the actual CRA period ending
            in 2025. Partial setup can be saved as a draft.
          </p>
        </div>
      </div>
      <form onSubmit={submit}>
        <fieldset disabled={busy}>
          <div className="gst-form-grid">
            <Field
              label="Legal business name"
              value={value.businessName}
              onChange={(v) => update("businessName", v)}
              maxLength={4000}
            />
            <Field
              label="GST/HST account number"
              value={value.gstNumber}
              onChange={(v) => update("gstNumber", v)}
              placeholder="123456789 RT 0001"
              help="Use the complete business number, RT and four-digit account suffix."
            />
            <Field
              label="Registration effective date"
              type="date"
              value={value.registrationDate}
              onChange={(v) => update("registrationDate", v)}
            />
            <Field
              label="Intended filing date"
              type="date"
              value={value.intendedFilingDate}
              onChange={(v) => update("intendedFilingDate", v)}
            />
            <Select
              label="Reporting frequency"
              value={value.reportingFrequency}
              onChange={(v) => update("reportingFrequency", v)}
              options={{
                "": "Choose actual CRA frequency",
                annual: "Annual",
                quarterly: "Quarterly",
                monthly: "Monthly",
                custom: "Custom / short period",
              }}
            />
            <Field
              label="Period start"
              type="date"
              value={value.periodStart}
              onChange={(v) => update("periodStart", v)}
            />
            <Field
              label="Period end"
              type="date"
              value={value.periodEnd}
              onChange={(v) => update("periodEnd", v)}
              min="2025-01-01"
              max="2025-12-31"
            />
          </div>
          <div className="accounting-review-checks">
            <Check
              label="I confirmed the reporting frequency and exact CRA period."
              value={value.periodConfirmed}
              onChange={(v) => update("periodConfirmed", v)}
            />
            <Check
              label="This is the original, unfiled return for this period."
              value={value.originalReturnConfirmed}
              onChange={(v) => update("originalReturnConfirmed", v)}
            />
            <Check
              label="This is an ordinary commercial business outside special filing regimes."
              value={value.ordinaryBusinessConfirmed}
              onChange={(v) => update("ordinaryBusinessConfirmed", v)}
            />
          </div>
          <div className="accounting-actions">
            <button ref={first} className="button primary">
              {create ? "Create historical file" : "Save business & period"}
            </button>
            {cancel && (
              <button
                type="button"
                className="button secondary"
                onClick={cancel}
              >
                Cancel new file
              </button>
            )}
          </div>
        </fieldset>
      </form>
    </section>
  );
}
