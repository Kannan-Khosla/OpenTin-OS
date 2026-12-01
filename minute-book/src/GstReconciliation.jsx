import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Field, Issues, Paged, Select, Text } from "./GstFields.jsx";
import {
  formatGstMoney,
  moneyText,
  optionalDecimal,
  parseGstMoney,
  sourceDirection,
  sourceLabel,
} from "./gst.js";
function AccountEditor({ account, profile, busy, save, dirty, cancel }) {
  const [value, setValue] = useState(() => ({
    name: account?.name || "",
    type: account?.type || "bank",
    periodStart: account?.periodStart || profile.periodStart,
    periodEnd: account?.periodEnd || profile.periodEnd,
    opening: optionalDecimal(account?.openingCents),
    closing: optionalDecimal(account?.closingCents),
  }));
  function update(key, next) {
    setValue((prior) => ({ ...prior, [key]: next }));
    dirty(true, "account");
  }
  async function submit(event) {
    event.preventDefault();
    await save(() => ({
      ...(account?.id ? { id: account.id } : {}),
      name: value.name,
      type: value.type,
      periodStart: value.periodStart,
      periodEnd: value.periodEnd,
      openingCents: parseGstMoney(value.opening, { signed: true }),
      closingCents: parseGstMoney(value.closing, { signed: true }),
    }));
  }
  return (
    <section className="panel">
      <h3>
        {account?.id ? "Edit statement account" : "New statement account"}
      </h3>
      <form onSubmit={submit}>
        <fieldset disabled={busy}>
          <div className="gst-form-grid">
            <Field
              label="Statement account name"
              value={value.name}
              required
              onChange={(v) => update("name", v)}
            />
            <Select
              label="Statement account type"
              value={value.type}
              onChange={(v) => update("type", v)}
              options={{ bank: "Bank", credit_card: "Credit card" }}
            />
            <Field
              label="Statement coverage start"
              type="date"
              required
              value={value.periodStart}
              onChange={(v) => update("periodStart", v)}
            />
            <Field
              label="Statement coverage end"
              type="date"
              required
              value={value.periodEnd}
              onChange={(v) => update("periodEnd", v)}
            />
            <Field
              label="Opening balance · signed CAD"
              required
              inputMode="decimal"
              value={value.opening}
              onChange={(v) => update("opening", v)}
            />
            <Field
              label="Closing balance · signed CAD"
              required
              inputMode="decimal"
              value={value.closing}
              onChange={(v) => update("closing", v)}
            />
          </div>
          <p className="accounting-copy">
            Opening + signed statement movements must equal closing. Confirm
            full reporting-period coverage.
          </p>
          <div className="accounting-actions">
            <button className="button primary">Save statement account</button>
            <button type="button" className="button secondary" onClick={cancel}>
              Close account editor
            </button>
          </div>
        </fieldset>
      </form>
    </section>
  );
}
function BankEditor({ row, accounts, busy, save, dirty, cancel }) {
  const [value, setValue] = useState(() => ({
    accountId: row?.accountId || "",
    date: row?.date || "",
    reference: row?.reference || "",
    description: row?.description || "",
    amount: optionalDecimal(row?.amountCents),
    classification: row?.classification || "unresolved",
    reason: row?.reason || "",
    reviewed: row?.reviewed === true,
  }));
  function update(key, next) {
    setValue((prior) => ({ ...prior, [key]: next }));
    dirty(true, "row");
  }
  async function submit(event) {
    event.preventDefault();
    await save(() => ({
      ...(row?.id ? { id: row.id } : {}),
      accountId: value.accountId,
      date: value.date,
      reference: value.reference,
      description: value.description,
      amountCents: parseGstMoney(value.amount, { signed: true }),
      classification: value.classification,
      reason: value.reason,
      reviewed: value.reviewed,
    }));
  }
  return (
    <section className="panel">
      <h3>{row?.id ? "Edit statement movement" : "New statement movement"}</h3>
      <form onSubmit={submit}>
        <fieldset disabled={busy}>
          <div className="gst-form-grid">
            <Select
              label="Statement account"
              required
              value={value.accountId}
              onChange={(v) => update("accountId", v)}
              options={{
                "": "Choose account",
                ...Object.fromEntries(accounts.map((a) => [a.id, a.name])),
              }}
            />
            <Field
              label="Statement movement date"
              required
              type="date"
              value={value.date}
              onChange={(v) => update("date", v)}
            />
            <Field
              label="Statement reference"
              required
              value={value.reference}
              onChange={(v) => update("reference", v)}
            />
            <Field
              label="Movement description"
              value={value.description}
              onChange={(v) => update("description", v)}
            />
            <Field
              label="Statement movement · signed CAD"
              required
              inputMode="decimal"
              value={value.amount}
              onChange={(v) => update("amount", v)}
              help="Receipts positive; payments negative. No currency symbols or commas."
            />
            <Select
              label="Unallocated movement classification"
              value={value.classification}
              onChange={(v) => update("classification", v)}
              options={{
                unresolved: "Unresolved / allocate sources",
                personal: "Personal",
                transfer: "Transfer",
                non_gst: "Non-GST",
              }}
            />
          </div>
          <Text
            label="Movement exclusion reason"
            value={value.reason}
            onChange={(v) => update("reason", v)}
          />
          <Check
            label="I reviewed this movement classification and reason."
            value={value.reviewed}
            onChange={(v) => update("reviewed", v)}
          />
          <div className="accounting-actions">
            <button className="button primary">Save statement movement</button>
            <button type="button" className="button secondary" onClick={cancel}>
              Close movement editor
            </button>
          </div>
        </fieldset>
      </form>
    </section>
  );
}
function AllocationEditor({
  row,
  file,
  reconciliation,
  busy,
  save,
  dirty,
  cancel,
}) {
  const [allocations, setAllocations] = useState(
    () =>
      file.matches
        .find((match) => match.bankRowId === row.id)
        ?.allocations.map((allocation) => ({
          entryId: allocation.entryId,
          amount: formatGstMoney(Math.abs(allocation.amountCents)),
        })) || [{ entryId: "", amount: "" }],
  );
  const [page, setPage] = useState(1),
    [sourcePage, setSourcePage] = useState(1),
    [search, setSearch] = useState("");
  const listHeading = useRef(null);
  const catalog = useMemo(
    () => file.entries.map((entry) => ({ entry, label: sourceLabel(entry) })),
    [file.entries],
  );
  const sources = useMemo(
    () => new Map(catalog.map((item) => [item.entry.id, item])),
    [catalog],
  );
  const results = useMemo(
    () =>
      new Map((reconciliation.entries || []).map((entry) => [entry.id, entry])),
    [reconciliation.entries],
  );
  const choices = search
    ? catalog.filter((item) =>
        item.label.toLowerCase().includes(search.toLowerCase()),
      )
    : catalog;
  const sourcePages = Math.max(1, Math.ceil(choices.length / 25)),
    activeSourcePage = Math.min(sourcePage, sourcePages);
  const sourceOptions = Object.fromEntries(
    choices
      .slice((activeSourcePage - 1) * 25, activeSourcePage * 25)
      .map((item) => [item.entry.id, item.label]),
  );
  const pages = Math.max(1, Math.ceil(allocations.length / 25)),
    activePage = Math.min(page, pages);
  const visible = allocations.slice((activePage - 1) * 25, activePage * 25);
  function update(index, key, value) {
    setAllocations((prior) =>
      prior.map((item, i) => (i === index ? { ...item, [key]: value } : item)),
    );
    dirty(true, "match");
  }
  function movePage(next) {
    setPage(next);
    listHeading.current?.focus();
  }
  function payload() {
    return {
      bankRowId: row.id,
      allocations: allocations.map((item, index) => {
        const source = sources.get(item.entryId)?.entry;
        if (!source)
          throw new Error(
            `Allocation ${index + 1}: choose a historical source.`,
          );
        try {
          return {
            entryId: source.id,
            amountCents: parseGstMoney(item.amount) * sourceDirection(source),
          };
        } catch (error) {
          throw new Error(`Allocation ${index + 1}: ${error.message}`);
        }
      }),
    };
  }
  let sum = null;
  try {
    sum = allocations.reduce((total, item) => {
      const source = sources.get(item.entryId)?.entry;
      if (!source) throw new Error("Source required.");
      return (
        total +
        BigInt(parseGstMoney(item.amount)) * BigInt(sourceDirection(source))
      );
    }, 0n);
  } catch {
    /* Incomplete allocation inputs have no inferred total. */
  }
  const safeNumber = (value) =>
    value == null ||
    value > BigInt(Number.MAX_SAFE_INTEGER) ||
    value < -BigInt(Number.MAX_SAFE_INTEGER)
      ? null
      : Number(value);
  return (
    <section className="panel">
      <h3>Allocate statement movement</h3>
      <p>
        {row.date} · {row.reference} · {moneyText(row.amountCents)}
      </p>
      <p className="accounting-copy">
        Use positive allocation magnitudes. Direction follows the source kind.
        Grouped receipts can include outgoing fees; split purchases can include
        credits. Saving replaces this movement’s entire allocation list,
        including every page.
      </p>
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          await save(payload);
        }}
      >
        <fieldset disabled={busy}>
          <div className="accounting-line">
            <Field
              label="Find allocation source"
              type="search"
              value={search}
              onChange={(value) => {
                setSearch(value);
                setSourcePage(1);
              }}
              help="Search party, document reference, kind or recorded amount. The selected source stays available in each menu."
            />
            <p className="accounting-copy">
              {choices.length} matching sources · Source choices page{" "}
              {activeSourcePage} of {sourcePages} · Up to 25 shared choices per
              menu.
            </p>
            {sourcePages > 1 && (
              <nav
                className="accounting-pager"
                aria-label="Allocation source choices pagination"
              >
                <button
                  type="button"
                  className="button secondary"
                  disabled={activeSourcePage === 1}
                  onClick={() => setSourcePage(activeSourcePage - 1)}
                >
                  Previous source choices
                </button>
                <button
                  type="button"
                  className="button secondary"
                  disabled={activeSourcePage === sourcePages}
                  onClick={() => setSourcePage(activeSourcePage + 1)}
                >
                  Next source choices
                </button>
              </nav>
            )}
          </div>
          <p className="accounting-copy" ref={listHeading} tabIndex={-1}>
            {allocations.length} allocations · Page {activePage} of {pages} ·
            All pages retained for saving.
          </p>
          {visible.map((item, offset) => {
            const index = (activePage - 1) * 25 + offset,
              selected = sources.get(item.entryId);
            const options =
              selected && !Object.hasOwn(sourceOptions, item.entryId)
                ? { ...sourceOptions, [item.entryId]: selected.label }
                : sourceOptions;
            return (
              <fieldset key={index} className="accounting-line">
                <legend>Allocation {index + 1}</legend>
                <div className="gst-form-grid">
                  <Select
                    label={`Allocation ${index + 1} source`}
                    value={item.entryId}
                    onChange={(value) => update(index, "entryId", value)}
                    options={{ "": "Choose source", ...options }}
                  />
                  <Field
                    label={`Allocation ${index + 1} amount · CAD`}
                    inputMode="decimal"
                    required
                    value={item.amount}
                    onChange={(value) => update(index, "amount", value)}
                  />
                </div>
                {selected && (
                  <p className="accounting-copy">
                    {selected.label} ·{" "}
                    {sourceDirection(selected.entry) > 0
                      ? "Incoming"
                      : "Outgoing"}{" "}
                    · Saved remaining:{" "}
                    {moneyText(results.get(item.entryId)?.remainingCents)}
                  </p>
                )}
                <button
                  type="button"
                  className="text-button"
                  onClick={() => {
                    setAllocations((prior) =>
                      prior.filter((_, i) => i !== index),
                    );
                    dirty(true, "match");
                  }}
                >
                  Remove allocation {index + 1}
                </button>
              </fieldset>
            );
          })}
          {pages > 1 && (
            <nav
              className="accounting-pager"
              aria-label="Allocations pagination"
            >
              <button
                type="button"
                className="button secondary"
                disabled={activePage === 1}
                onClick={() => movePage(activePage - 1)}
              >
                Previous allocations
              </button>
              <button
                type="button"
                className="button secondary"
                disabled={activePage === pages}
                onClick={() => movePage(activePage + 1)}
              >
                Next allocations
              </button>
            </nav>
          )}
          <button
            type="button"
            className="button secondary"
            onClick={() => {
              setAllocations((prior) => [
                ...prior,
                { entryId: "", amount: "" },
              ]);
              setPage(Math.ceil((allocations.length + 1) / 25));
              dirty(true, "match");
              listHeading.current?.focus();
            }}
          >
            Add allocation
          </button>
          <dl className="accounting-facts">
            <div>
              <dt>Edited signed allocation total</dt>
              <dd>{moneyText(safeNumber(sum))}</dd>
            </div>
            <div>
              <dt>Edited movement remainder</dt>
              <dd>
                {moneyText(
                  sum === null
                    ? null
                    : safeNumber(BigInt(row.amountCents) - sum),
                )}
              </dd>
            </div>
          </dl>
          <p className="accounting-copy">
            The server checks every allocation and settlement explanation. A
            zero net remainder alone does not establish readiness.
          </p>
          <div className="accounting-actions">
            <button className="button primary">Save allocations</button>
            <button
              type="button"
              className="button secondary"
              onClick={() =>
                save(() => ({ bankRowId: row.id, allocations: [] }))
              }
            >
              Clear movement allocations
            </button>
            <button type="button" className="button secondary" onClick={cancel}>
              Close allocation editor
            </button>
          </div>
        </fieldset>
      </form>
    </section>
  );
}
export default function GstReconciliation({
  file,
  reconciliation,
  busy,
  mutate,
  dirty,
  leave,
  readonly,
}) {
  const [editor, setEditor] = useState(null),
    [editorVersion, setEditorVersion] = useState(0),
    [deleting, setDeleting] = useState(null);
  const heading = useRef(null);
  const accounts = new Map(
    (reconciliation.accounts || []).map((a) => [a.id, a]),
  );
  const banks = new Map((reconciliation.bankRows || []).map((a) => [a.id, a]));
  const entries = new Map((reconciliation.entries || []).map((a) => [a.id, a]));
  function edit(type, value = {}) {
    if (leave(editor?.type || "statement-editor")) {
      setEditor({ type, value });
      setEditorVersion((version) => version + 1);
    }
  }
  function close() {
    if (leave(editor?.type || "statement-editor")) {
      setEditor(null);
      heading.current?.focus();
    }
  }
  async function save(path, field, make) {
    const saved = await mutate(path, () => ({ [field]: make() }));
    if (saved) {
      setEditor(null);
      heading.current?.focus();
    }
  }
  return (
    <div className="accounting-stack">
      <section className="panel">
        <div className="panel-heading">
          <div>
            <p className="eyebrow">COMPLETE STATEMENT COVERAGE</p>
            <h2 ref={heading} tabIndex={-1}>
              Statements & matches
            </h2>
            <p>
              Reconcile actual signed bank and credit-card movements with
              historical sources, including grouped deposits, fees, credits and
              partial settlements.
            </p>
          </div>
          {!readonly && (
            <button
              className="button primary"
              disabled={busy}
              onClick={() => edit("account")}
            >
              New statement account
            </button>
          )}
        </div>
        <Paged items={file.accounts} label="statement accounts">
          {(rows) => (
            <div
              className="accounting-table-wrap"
              tabIndex={0}
              role="region"
              aria-label="Statement coverage"
            >
              <table className="accounting-table">
                <thead>
                  <tr>
                    <th>Account / coverage</th>
                    <th>Opening</th>
                    <th>Movements</th>
                    <th>Expected / actual closing</th>
                    <th>Variance</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((account) => (
                    <tr key={account.id}>
                      <th scope="row">
                        {account.name}
                        <small>
                          {account.periodStart} — {account.periodEnd}
                        </small>
                      </th>
                      <td>{moneyText(account.openingCents)}</td>
                      <td>
                        {moneyText(accounts.get(account.id)?.movementCents)}
                      </td>
                      <td>
                        {moneyText(
                          accounts.get(account.id)?.expectedClosingCents,
                        )}{" "}
                        / {moneyText(account.closingCents)}
                      </td>
                      <td>
                        {moneyText(accounts.get(account.id)?.varianceCents)}
                      </td>
                      <td>
                        {!readonly && (
                          <>
                            <button
                              className="text-button"
                              disabled={busy}
                              onClick={() => edit("account", account)}
                            >
                              Edit {account.name}
                            </button>
                            <button
                              className="text-button"
                              disabled={busy}
                              onClick={() =>
                                setDeleting({
                                  path: `accounts/${account.id}/delete`,
                                  name: account.name,
                                })
                              }
                            >
                              Delete {account.name}
                            </button>
                          </>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Paged>
        {!file.accounts.length && (
          <p className="accounting-copy">
            No statement accounts. Add each account with full reporting-period
            coverage before importing bank CSV from Sources & evidence.
          </p>
        )}
      </section>
      {editor?.type === "account" && !readonly && (
        <AccountEditor
          key={`account-${editor.value.id || "new"}-${editorVersion}`}
          account={editor.value}
          profile={file.profile}
          busy={busy}
          dirty={dirty}
          cancel={close}
          save={(make) => save("accounts", "account", make)}
        />
      )}
      <section className="panel">
        <div className="panel-heading">
          <h3>Statement movements</h3>
          {!readonly && (
            <button
              className="button secondary"
              disabled={busy || !file.accounts.length}
              onClick={() => edit("row")}
            >
              New statement movement
            </button>
          )}
        </div>
        <Paged items={file.bankRows} label="statement movements" search>
          {(rows) => (
            <div
              className="accounting-table-wrap"
              tabIndex={0}
              role="region"
              aria-label="Statement movements"
            >
              <table className="accounting-table">
                <thead>
                  <tr>
                    <th>Movement</th>
                    <th>Signed amount</th>
                    <th>Allocated / remaining</th>
                    <th>Classification</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={row.id}>
                      <th scope="row">
                        {row.date} · {row.reference}
                        <small>
                          {
                            file.accounts.find((a) => a.id === row.accountId)
                              ?.name
                          }{" "}
                          · {row.description}
                        </small>
                      </th>
                      <td>{moneyText(row.amountCents)}</td>
                      <td>
                        {moneyText(banks.get(row.id)?.allocatedCents)} /{" "}
                        {moneyText(banks.get(row.id)?.remainingCents)}
                      </td>
                      <td>
                        {banks.get(row.id)?.remainingCents === 0
                          ? "Fully allocated"
                          : row.classification}
                        <small>{row.reason}</small>
                      </td>
                      <td>
                        {!readonly && (
                          <div className="accounting-actions">
                            <button
                              className="text-button"
                              disabled={busy}
                              onClick={() => edit("match", row)}
                            >
                              Allocate {row.reference}
                            </button>
                            <button
                              className="text-button"
                              disabled={busy}
                              onClick={() => edit("row", row)}
                            >
                              Edit {row.reference}
                            </button>
                            <button
                              className="text-button"
                              disabled={busy}
                              onClick={() =>
                                setDeleting({
                                  path: `bank-rows/${row.id}/delete`,
                                  name: row.reference,
                                })
                              }
                            >
                              Delete {row.reference}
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
      </section>
      {editor?.type === "row" && !readonly && (
        <BankEditor
          key={`row-${editor.value.id || "new"}-${editorVersion}`}
          row={editor.value}
          accounts={file.accounts}
          busy={busy}
          dirty={dirty}
          cancel={close}
          save={(make) => save("bank-rows", "row", make)}
        />
      )}{" "}
      {editor?.type === "match" && !readonly && (
        <AllocationEditor
          key={`${editor.value.id}-${editorVersion}`}
          row={editor.value}
          file={file}
          reconciliation={reconciliation}
          busy={busy}
          dirty={dirty}
          cancel={close}
          save={(make) => save("matches", "match", make)}
        />
      )}
      <section className="panel">
        <h3>Source settlement coverage</h3>
        <p className="accounting-copy">
          Each unallocated source portion needs an explicit, reviewed cash,
          unpaid, outside-period or noncash explanation in its source editor.
          Explained remainders can be nonzero. Opposite unresolved errors never
          cancel readiness.
        </p>
        <Paged items={file.entries} label="source settlements" search>
          {(rows) => (
            <ul className="gst-simple-list">
              {rows.map((entry) => (
                <li key={entry.id}>
                  <strong>{sourceLabel(entry)}</strong>
                  <p>
                    {sourceDirection(entry) > 0 ? "Incoming" : "Outgoing"} ·
                    Saved allocated{" "}
                    {moneyText(entries.get(entry.id)?.allocatedCents)} · Saved
                    remaining {moneyText(entries.get(entry.id)?.remainingCents)}
                  </p>
                  <small>
                    {entry.settlementType || "unresolved"} ·{" "}
                    {entry.settlementReason || "No reviewed explanation"}{" "}
                    {entry.settlementReviewed ? "· Reviewed" : ""}
                  </small>
                </li>
              ))}
            </ul>
          )}
        </Paged>
        <Issues
          items={reconciliation.issues || []}
          label="Reconciliation blockers"
        />
      </section>
      {deleting && !readonly && (
        <section className="panel accounting-confirm">
          <p>
            Delete {deleting.name}? Allocations will be removed and review
            confirmations reset. Accounts with movements must be cleared first.
          </p>
          <button
            className="button secondary"
            disabled={busy}
            onClick={async () => {
              if (await mutate(deleting.path, {})) setDeleting(null);
            }}
          >
            Confirm delete statement record
          </button>
          <button
            className="text-button"
            disabled={busy}
            onClick={() => setDeleting(null)}
          >
            Keep statement record
          </button>
        </section>
      )}
    </div>
  );
}
