import { useEffect, useId, useRef, useState } from "react";
export function Field({
  label,
  value,
  onChange,
  type = "text",
  help,
  ...props
}) {
  const helpId = useId();
  return (
    <label className="field">
      {label}
      <input
        aria-label={label}
        aria-describedby={help ? helpId : undefined}
        type={type}
        value={value ?? ""}
        onChange={(event) => onChange(event.target.value)}
        {...props}
      />
      {help && <small id={helpId}>{help}</small>}
    </label>
  );
}
export function Select({ label, value, onChange, options, ...props }) {
  return (
    <label className="field">
      {label}
      <select
        value={value ?? ""}
        onChange={(event) => onChange(event.target.value)}
        {...props}
      >
        {Object.entries(options).map(([key, text]) => (
          <option key={key} value={key}>
            {text}
          </option>
        ))}
      </select>
    </label>
  );
}
export function Check({ label, value, onChange, ...props }) {
  return (
    <label className="gst-check">
      <input
        type="checkbox"
        checked={value === true}
        onChange={(event) => onChange(event.target.checked)}
        {...props}
      />
      <span>{label}</span>
    </label>
  );
}
export function Text({ label, value, onChange, ...props }) {
  return (
    <label className="field">
      {label}
      <textarea
        value={value || ""}
        onChange={(event) => onChange(event.target.value)}
        rows={3}
        {...props}
      />
    </label>
  );
}
export function ErrorNotice({ error }) {
  return error ? (
    <p className="accounting-error" role="alert">
      {error}
    </p>
  ) : null;
}
export function Paged({ items, label, children, search = false }) {
  const [page, setPage] = useState(1),
    [query, setQuery] = useState("");
  const heading = useRef(null);
  const filtered = query
    ? items.filter((item) =>
        Object.values(item).some(
          (value) =>
            typeof value === "string" &&
            value.toLowerCase().includes(query.toLowerCase()),
        ),
      )
    : items;
  const pages = Math.max(1, Math.ceil(filtered.length / 25)),
    safePage = Math.min(page, pages);
  useEffect(() => {
    setPage(1);
  }, [query]);
  function go(next) {
    setPage(next);
    heading.current?.focus();
  }
  return (
    <div className="gst-paged">
      <div className="gst-list-heading" ref={heading} tabIndex={-1}>
        <p>
          {filtered.length} {label} · Page {safePage} of {pages}
        </p>
        {search && (
          <Field
            label={`Search ${label}`}
            type="search"
            value={query}
            onChange={setQuery}
          />
        )}
      </div>
      {children(filtered.slice((safePage - 1) * 25, safePage * 25))}
      {pages > 1 && (
        <nav className="accounting-pager" aria-label={`${label} pagination`}>
          <button
            type="button"
            className="button secondary"
            disabled={safePage === 1}
            onClick={() => go(safePage - 1)}
          >
            Previous {label}
          </button>
          <button
            type="button"
            className="button secondary"
            disabled={safePage === pages}
            onClick={() => go(safePage + 1)}
          >
            Next {label}
          </button>
        </nav>
      )}
    </div>
  );
}
export function Issues({ items, label }) {
  return (
    <div className="gst-issues">
      <h3>
        {label} · {items.length}
      </h3>
      {items.length ? (
        <Paged items={items} label={label.toLowerCase()}>
          {(rows) => (
            <ul>
              {rows.map((issue, index) => (
                <li key={index}>
                  {issue.message}
                  {issue.entryId && <small> Source: {issue.entryId}</small>}
                </li>
              ))}
            </ul>
          )}
        </Paged>
      ) : (
        <p>No saved {label.toLowerCase()}.</p>
      )}
    </div>
  );
}
