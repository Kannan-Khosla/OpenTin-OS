import { useEffect, useRef, useState } from "react";
import { ErrorNotice, Paged } from "./GstFields.jsx";
import GstProfile from "./GstProfile.jsx";
import GstRecords from "./GstRecords.jsx";
import GstReconciliation from "./GstReconciliation.jsx";
import GstReview from "./GstReview.jsx";
import { gstDefaults, gstDownload, gstRequest } from "./gst.js";
import "./Gst.css";
const steps = [
  ["profile", "Business & period"],
  ["sources", "Sources & evidence"],
  ["statements", "Statements & matches"],
  ["review", "Review & export"],
];
const noop = () => {};
export default function Gst({ session, onDirtyChange = noop, onLeave }) {
  const allowed = ["owner", "bookkeeper"].includes(session?.user?.role),
    owner = session?.user?.role === "owner";
  const [state, setState] = useState(null),
    [detail, setDetail] = useState(null),
    [creating, setCreating] = useState(false),
    [step, setStep] = useState("profile"),
    [saving, setBusy] = useState(false),
    [intakeBusy, setIntakeBusy] = useState(false),
    [error, setError] = useState(""),
    [stale, setStale] = useState(false),
    [notice, setNotice] = useState("");
  const busy = saving || intakeBusy;
  const mounted = useRef(false),
    generation = useRef(0),
    lock = useRef(false),
    dirtyRef = useRef(false),
    dirtyScopes = useRef(new Set()),
    tabs = useRef({}),
    status = useRef(null),
    heading = useRef(null),
    request = useRef(null),
    detailRef = useRef(null);
  detailRef.current = detail;
  function dirty(value, scope = "active") {
    if (value) dirtyScopes.current.add(scope);
    else dirtyScopes.current.delete(scope);
    dirtyRef.current = dirtyScopes.current.size > 0;
    if (mounted.current) onDirtyChange(dirtyRef.current);
  }
  function leave(scope) {
    if (scope ? !dirtyScopes.current.has(scope) : !dirtyRef.current)
      return true;
    const permitted = onLeave
      ? onLeave()
      : window.confirm("Discard unsaved GST changes?");
    if (permitted) {
      if (scope) dirty(false, scope);
      else {
        dirtyScopes.current.clear();
        dirty(false);
      }
    }
    return permitted;
  }
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      generation.current++;
      request.current?.abort();
    };
  }, []);
  useEffect(() => {
    generation.current++;
    request.current?.abort();
    lock.current = false;
    setDetail(null);
    setCreating(false);
    setState(null);
    setBusy(false);
    setIntakeBusy(false);
    setStale(false);
    dirtyScopes.current.clear();
    dirty(false);
    if (allowed) loadState();
    return () => {
      generation.current++;
      request.current?.abort();
    };
  }, [allowed, session?.user?.id, session?.user?.role]);
  useEffect(() => {
    function guard(event) {
      if (dirtyRef.current) {
        event.preventDefault();
        event.returnValue = "";
      }
    }
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, []);
  async function loadState() {
    if (lock.current) return;
    const version = ++generation.current;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError("");
    try {
      const next = await gstRequest("state", undefined, {
        signal: controller.signal,
      });
      if (mounted.current && version === generation.current) setState(next);
    } catch (err) {
      if (mounted.current && version === generation.current)
        setError(err.message);
    } finally {
      if (mounted.current && version === generation.current) setBusy(false);
    }
  }
  async function openFile(
    id,
    { preserve = false, expectedFileId, signal } = {},
  ) {
    if (
      signal?.aborted ||
      (expectedFileId &&
        (id !== expectedFileId ||
          detailRef.current?.file.id !== expectedFileId))
    )
      return false;
    if (!preserve && detailRef.current?.file.id === id) return;
    if (lock.current || (!preserve && !leave())) return;
    const version = ++generation.current;
    request.current?.abort();
    const controller = new AbortController();
    const abortFromCaller = () => controller.abort();
    signal?.addEventListener("abort", abortFromCaller, { once: true });
    request.current = controller;
    setBusy(true);
    setError("");
    setNotice("");
    if (!preserve) setStale(false);
    try {
      const next = await gstRequest(`files/${id}`, undefined, {
        signal: controller.signal,
      });
      if (
        mounted.current &&
        version === generation.current &&
        !controller.signal.aborted &&
        (!expectedFileId || detailRef.current?.file.id === expectedFileId)
      ) {
        if (expectedFileId && next?.file?.id !== expectedFileId)
          throw new Error(
            "The saved GST response did not match the current historical file.",
          );
        setDetail(next);
        detailRef.current = next;
        setCreating(false);
        setStale(false);
        if (!preserve) {
          setStep("profile");
          dirty(false);
        }
        heading.current?.focus();
        return next;
      }
    } catch (err) {
      if (
        mounted.current &&
        version === generation.current &&
        err.name !== "AbortError"
      )
        setError(err.message);
    } finally {
      signal?.removeEventListener("abort", abortFromCaller);
      if (mounted.current && version === generation.current) setBusy(false);
    }
    return false;
  }
  async function mutate(path, body, { create = false, fileId, signal } = {}) {
    if (lock.current || !allowed) return false;
    if (
      fileId &&
      (detailRef.current?.file.id !== fileId ||
        detailRef.current?.file.status === "approved" ||
        detailRef.current?.restoredReviewRequired)
    )
      return false;
    lock.current = true;
    const version = ++generation.current;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const fields = typeof body === "function" ? await body() : body;
      if (!mounted.current || version !== generation.current) return false;
      const prior = detailRef.current;
      const target = create ? "files" : `files/${prior.file.id}/${path}`;
      const result = await gstRequest(
        target,
        create ? fields : { revision: prior.file.revision, ...fields },
        { signal },
      );
      if (!mounted.current || version !== generation.current) return false;
      setDetail(result);
      detailRef.current = result;
      setCreating(false);
      setStale(false);
      const scope = create
        ? "profile"
        : {
            entries: "source",
            "import/commit": "csv",
            documents: "upload",
            accounts: "account",
            "bank-rows": "row",
            matches: "match",
            adjustments: "adjustment",
            attestations: "attestations",
            profile: "profile",
            reopen: "reopen",
          }[path];
      if (scope) dirty(false, scope);
      if (path !== "attestations") dirty(false, "attestations");
      setNotice(
        path === "approve"
          ? "Working copy approved and frozen. Nothing was submitted."
          : path === "reopen"
            ? "Working copy reopened. Review confirmations must be saved again."
            : "Saved historical working copy.",
      );
      return result;
    } catch (err) {
      if (mounted.current && version === generation.current) {
        if (err.name !== "AbortError") setError(err.message);
        if (err.status === 409) setStale(true);
      }
      return false;
    } finally {
      if (mounted.current && version === generation.current) {
        lock.current = false;
        setBusy(false);
      }
    }
  }
  async function download(path, filename) {
    if (lock.current) return;
    lock.current = true;
    const version = generation.current;
    setBusy(true);
    setError("");
    try {
      await gstDownload(
        path,
        filename,
        () => mounted.current && version === generation.current,
      );
    } catch (err) {
      if (mounted.current && version === generation.current)
        setError(err.message);
    } finally {
      if (mounted.current && version === generation.current) {
        lock.current = false;
        setBusy(false);
      }
    }
  }
  function changeStep(next) {
    if (next === step || busy || !leave()) return;
    setStep(next);
    setError("");
    setNotice("");
    tabs.current[next]?.focus();
  }
  function keyStep(event, index) {
    const keys = {
      ArrowRight: (index + 1) % steps.length,
      ArrowLeft: (index + steps.length - 1) % steps.length,
      Home: 0,
      End: steps.length - 1,
    };
    if (!(event.key in keys)) return;
    event.preventDefault();
    changeStep(steps[keys[event.key]][0]);
  }
  const readonly =
    detail?.file.status === "approved" ||
    detail?.restoredReviewRequired === true;
  if (!allowed)
    return (
      <section className="panel">
        <h2>GST access is restricted</h2>
        <p>An owner or bookkeeper account is required.</p>
      </section>
    );
  const shared = detail
    ? {
        file: detail.file,
        busy,
        mutate,
        dirty,
        leave,
        download,
        readonly,
        onConflict: () => setStale(true),
        onIntakePending: setIntakeBusy,
        reloadFile: (id, options) =>
          openFile(id, { ...options, preserve: true, expectedFileId: id }),
      }
    : {};
  return (
    <div className="gst-workspace">
      <section className="panel gst-scope">
        <div>
          <p className="eyebrow">
            HISTORICAL PREPARATION · ALBERTA · REGULAR METHOD
          </p>
          <h2 ref={heading} tabIndex={-1}>
            2025 GST/HST working copies
          </h2>
          <p>
            Prepare the client’s historical records independently from the
            current store, sample workspace and accounting provider. No
            connection or API key is needed. OpenTin prepares working papers; it
            does not submit returns or pay CRA.
          </p>
        </div>
        <button
          className="button secondary"
          disabled={busy || creating}
          onClick={() => {
            if (creating) return;
            if (leave()) {
              setDetail(null);
              setStale(false);
              setCreating(true);
              setError("");
              setNotice("");
            }
          }}
        >
          New historical file
        </button>
      </section>
      <ErrorNotice error={error} />
      {stale && detail?.file && (
        <div className="accounting-confirm">
          <p>
            The saved file changed. Your form inputs are retained. Reload the
            latest revision, review your retained work and re-preview any CSV
            before saving.
          </p>
          <button
            className="button secondary"
            disabled={busy}
            onClick={() => {
              if (detailRef.current?.file)
                openFile(detailRef.current.file.id, { preserve: true });
            }}
          >
            Reload saved revision
          </button>
        </div>
      )}
      {notice && (
        <p
          ref={status}
          className="accounting-notice"
          role="status"
          tabIndex={-1}
        >
          {notice}
        </p>
      )}
      {busy && (
        <p role="status" className="accounting-copy">
          Loading or saving historical GST work…
        </p>
      )}
      {!state && !detail && !creating && !busy && error && (
        <button className="button secondary" onClick={loadState}>
          Retry GST files
        </button>
      )}
      {creating ? (
        <GstProfile
          create
          profile={gstDefaults}
          busy={busy}
          dirty={dirty}
          save={(profile) => mutate("", { profile }, { create: true })}
          cancel={() => {
            if (leave()) {
              setCreating(false);
              dirty(false);
            }
          }}
        />
      ) : detail ? (
        <>
          <section className="panel gst-file-context">
            <div>
              <strong>
                {detail.file.profile.businessName ||
                  "Legal business name missing"}
              </strong>
              <p>
                {detail.file.profile.periodStart} —{" "}
                {detail.file.profile.periodEnd} ·{" "}
                {detail.file.profile.gstNumber || "GST/HST account missing"} ·
                Revision {detail.file.revision}
              </p>
            </div>
            <span className="accounting-badge">
              {detail.file.status === "approved"
                ? "Approved working copy"
                : "Draft working copy"}
            </span>
            <button
              className="text-button"
              disabled={busy}
              onClick={() => {
                if (leave()) {
                  setDetail(null);
                  setStale(false);
                  setNotice("");
                  loadState();
                }
              }}
            >
              Choose another historical file
            </button>
          </section>
          {detail.restoredReviewRequired && (
            <div className="accounting-error" role="alert">
              Restored file: an owner must reopen with a reason and review it
              before a new approval.
            </div>
          )}
          <div className="accounting-navigation gst-navigation">
            <div role="tablist" aria-label="GST preparation steps">
              {steps.map(([key, label], index) => (
                <button
                  key={key}
                  role="tab"
                  aria-label={label}
                  id={`gst-tab-${key}`}
                  aria-controls={`gst-panel-${key}`}
                  aria-selected={step === key}
                  tabIndex={step === key ? 0 : -1}
                  ref={(node) => {
                    tabs.current[key] = node;
                  }}
                  disabled={busy}
                  onClick={() => changeStep(key)}
                  onKeyDown={(event) => keyStep(event, index)}
                >
                  {index + 1}. {label}
                </button>
              ))}
            </div>
          </div>
          <div
            role="tabpanel"
            id={`gst-panel-${step}`}
            aria-labelledby={`gst-tab-${step}`}
            tabIndex={0}
          >
            {step === "profile" && (
              <GstProfile
                key={detail.file.id}
                profile={detail.file.profile}
                busy={busy || readonly}
                dirty={dirty}
                save={(profile) => mutate("profile", { profile })}
              />
            )}{" "}
            {step === "sources" && (
              <GstRecords
                key={detail.file.id}
                {...shared}
                documents={detail.documents || []}
              />
            )}{" "}
            {step === "statements" && (
              <GstReconciliation
                key={detail.file.id}
                {...shared}
                reconciliation={detail.reconciliation}
              />
            )}{" "}
            {step === "review" && (
              <GstReview
                key={detail.file.id}
                {...shared}
                detail={detail}
                owner={owner}
              />
            )}
          </div>
        </>
      ) : state ? (
        <section className="panel">
          <h3>Choose a historical business & period</h3>
          <p className="accounting-copy">
            Files contain only the historical records explicitly entered for
            that legal business. Missing client facts stay unresolved.
          </p>
          {!state.files.length ? (
            <div className="accounting-empty">
              <h3>No historical working copies yet</h3>
              <p>
                Create a file with the client’s legal business name and actual
                CRA period. No source amounts are prefilled.
              </p>
            </div>
          ) : (
            <Paged items={state.files} label="historical files" search>
              {(rows) => (
                <ul className="gst-file-list">
                  {rows.map((file) => (
                    <li key={file.id}>
                      <div>
                        <strong>
                          {file.businessName || "Unnamed historical business"}
                        </strong>
                        <p>
                          {file.periodStart} — {file.periodEnd} · {file.status}{" "}
                          · Revision {file.revision}
                        </p>
                      </div>
                      <button
                        className="button secondary"
                        disabled={busy}
                        onClick={() => openFile(file.id)}
                      >
                        Open {file.businessName || "historical file"}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </Paged>
          )}
          <p className="accounting-copy">Rules: {state.rulesVersion}</p>
        </section>
      ) : null}
    </div>
  );
}
