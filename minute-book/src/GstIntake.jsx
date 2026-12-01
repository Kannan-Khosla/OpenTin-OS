import { useEffect, useMemo, useRef, useState } from "react";
import { ErrorNotice, Paged } from "./GstFields.jsx";
import { gstRequest } from "./gst.js";
import GstIntakeReview from "./GstIntakeReview.jsx";

const supported = /\.(pdf|jpe?g|png|txt|csv|xlsx|qif|zip)$/i;
const terminal = [
  "complete",
  "failed",
  "cancelled",
  "expired",
  "committed",
  "cleanup_failed",
];
function pause(signal) {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(new DOMException("Cancelled", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, 750);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}
export default function GstIntake({
  file,
  documents,
  busy,
  mutate,
  dirty,
  leave,
  readonly,
  onConflict,
  onPending,
  reloadFile,
}) {
  const [selected, setSelected] = useState([]),
    [running, setRunning] = useState(false),
    [error, setError] = useState("");
  const [reviewId, setReviewId] = useState("");
  const items = useRef([]),
    context = useRef(0),
    controller = useRef(null),
    active = useRef(null),
    lock = useRef(false),
    currentFile = useRef(file);
  currentFile.current = file;
  const base = `files/${file.id}/intake`;
  function replace(next) {
    items.current = next;
    setSelected(next);
    dirty(
      next.some((item) => item.state !== "committed"),
      "intake-upload",
    );
  }
  function update(key, value) {
    replace(
      items.current.map((item) =>
        item.key === key ? { ...item, ...value } : item,
      ),
    );
  }
  useEffect(
    () => () => {
      context.current++;
      controller.current?.abort();
      const jobs = new Set(
        [
          ...items.current
            .filter((item) => item.state !== "committed")
            .map((item) => item.job?.id),
          active.current?.id,
        ].filter(Boolean),
      );
      for (const id of jobs)
        gstRequest(`${base}/uploads/${id}/cancel`, {}).catch(() => {});
      onPending?.(false);
    },
    [base],
  );
  function choose(event) {
    const additions = Array.from(event.target.files || []).map(
      (source, index) => ({
        key: `${items.current.length + index}-${Date.now()}`,
        source,
        name: source.name,
        path: source.webkitRelativePath || source.name,
        state: source.size > 96 * 1024 * 1024 ? "oversized" : "selected",
        message:
          source.size > 96 * 1024 * 1024
            ? "Exceeds 96 MiB; split this source and select it again."
            : supported.test(source.name)
              ? "Ready for private OpenTin processing"
              : "Unsupported format: retained as an explicit review source after processing.",
      }),
    );
    replace([...items.current, ...additions]);
    event.target.value = "";
  }
  async function perform(only, commitFailure = false) {
    if (lock.current || busy || readonly) return;
    lock.current = true;
    setRunning(true);
    onPending?.(true);
    setError("");
    const version = context.current,
      abort = new AbortController();
    controller.current = abort;
    const current = () => version === context.current && !abort.signal.aborted;
    const request = (path, body, options = {}) =>
      gstRequest(path, body, { ...options, signal: abort.signal });
    try {
      for (const item of items.current.filter((item) =>
        only ? item.key === only : ["selected"].includes(item.state),
      )) {
        if (!current()) break;
        let job = item.job;
        try {
          if (commitFailure) {
            if (!job?.result || job.state !== "failed")
              throw new Error(
                "Retry extraction before committing this source.",
              );
          } else {
            if (job?.state === "cleanup_failed") {
              job = await request(`${base}/uploads/${job.id}/start`, {});
            } else if (
              !job ||
              ["expired", "cancelled", "committed", "failed"].includes(
                job.state,
              )
            ) {
              if (job?.id && job.state === "failed")
                await request(`${base}/uploads/${job.id}/cancel`, {});
              update(item.key, {
                state: "uploading",
                message: "Creating private upload…",
              });
              job = await request(`${base}/uploads`, {
                revision: currentFile.current.revision,
                name: item.name,
                relativePath: item.path,
                size: item.source.size,
              });
            }
            if (!current()) {
              if (job?.id)
                gstRequest(`${base}/uploads/${job.id}/cancel`, {}).catch(
                  () => {},
                );
              break;
            }
            active.current = job;
            update(item.key, { job, state: job.state });
            if (job.state === "uploading") {
              job = await request(`${base}/uploads/${job.id}`);
              if (!current()) break;
              active.current = job;
              update(item.key, { job, state: job.state });
              while (
                job.state === "uploading" &&
                job.receivedBytes < item.source.size
              ) {
                const offset = job.receivedBytes;
                job = await request(
                  `${base}/uploads/${job.id}/parts/${offset}`,
                  item.source.slice(offset, offset + 1048576),
                  { binary: true },
                );
                if (!current()) break;
                active.current = job;
                update(item.key, {
                  job,
                  state: "uploading",
                  message: `${job.receivedBytes} of ${item.source.size} bytes uploaded`,
                });
              }
              if (!current()) break;
              if (job.state === "uploading")
                job = await request(`${base}/uploads/${job.id}/start`, {});
            }
            while (!terminal.includes(job.state)) {
              if (!current()) break;
              update(item.key, {
                job,
                state: job.state,
                message: `${job.state} · ${job.progress?.documents || 0} documents · ${job.progress?.pages || 0} pages`,
              });
              await pause(abort.signal);
              job = await request(`${base}/uploads/${job.id}`);
            }
          }
          if (!current()) break;
          active.current = job;
          update(item.key, {
            job,
            state: job.state,
            message:
              job.error ||
              `${job.result?.documents?.length || 0} extracted documents`,
          });
          if (
            job.state === "complete" ||
            (commitFailure && job.state === "failed" && job.result)
          ) {
            const saved = await mutate(
              `intake/uploads/${job.id}/commit`,
              {},
              { fileId: file.id, signal: abort.signal },
            );
            if (!current()) break;
            if (!saved)
              throw new Error(
                "Commit did not complete. Reload the saved revision and retry this retained job; do not assume it saved.",
              );
            currentFile.current = saved.file;
            update(item.key, {
              state: "committed",
              job: { id: job.id, state: "committed" },
              message:
                "Committed to the private review queue; no financial records created.",
            });
          } else if (job.state === "expired")
            update(item.key, {
              message: "Upload expired. Retry using the selected original.",
            });
          active.current = null;
        } catch (failure) {
          if (!current()) break;
          if (failure.status === 409) onConflict?.();
          update(item.key, {
            state: "error",
            job: active.current || job,
            message:
              failure.status === 404
                ? "Uncommitted job was lost or expired, possibly after a server restart. Select or retry the original."
                : failure.message,
          });
          active.current = null;
          if (failure.status === 404) update(item.key, { job: null });
          if ([401, 403, 409].includes(failure.status)) break;
        }
      }
    } finally {
      if (version === context.current) {
        lock.current = false;
        setRunning(false);
        onPending?.(false);
      }
    }
  }
  async function cancel(only, reconcile = false) {
    if (only ? lock.current || busy || readonly : !lock.current) return;
    if (only) {
      lock.current = true;
      setRunning(true);
      onPending?.(true);
    }
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    const version = ++context.current,
      job = only
        ? items.current.find((item) => item.key === only)?.job
        : active.current;
    active.current = job;
    const current = () => version === context.current && !abort.signal.aborted;
    const request = (path, body) =>
      gstRequest(path, body, { signal: abort.signal });
    setError("");
    try {
      let result;
      if (reconcile && job?.id) {
        try {
          result = await request(`${base}/uploads/${job.id}`);
        } catch (failure) {
          if (failure.status !== 404) throw failure;
          result = { id: job.id, state: "missing" };
        }
        if (!current()) return;
        if (["committed", "missing"].includes(result.state)) {
          const saved = await reloadFile(file.id, { signal: abort.signal });
          if (!current()) return;
          if (!saved || saved.file.id !== file.id)
            throw new Error(
              "Saved file refresh did not complete. Retry cleanup to check the saved status again.",
            );
          currentFile.current = saved.file;
        }
      }
      if (
        !result ||
        !["committed", "cancelled", "expired", "missing"].includes(result.state)
      )
        result = job?.id
          ? await request(`${base}/uploads/${job.id}/cancel`, {})
          : { state: "cancelled" };
      if (!current()) return;
      const missing = result.state === "missing";
      const message =
        result.state === "committed"
          ? "Already committed. The saved file was refreshed; no financial records created."
          : missing
            ? "Job is no longer available. The saved file was refreshed; inspect its review queue before retrying the selected original."
            : result.state === "expired"
              ? "Upload expired. Retry using the selected original."
              : result.state === "cleaning"
                ? "Temporary cleanup is still running. Retry cleanup to check its status."
                : result.state === "cleanup_failed"
                  ? "Temporary cleanup failed. Retry cleanup before continuing."
                  : "Temporary bytes removed or never uploaded. Retry requires the selected original.";
      replace(
        items.current.map((item) =>
          (
            only
              ? item.key === only
              : (job?.id && item.job?.id === job.id) ||
                [
                  "selected",
                  "uploading",
                  "queued",
                  "running",
                  "cleaning",
                ].includes(item.state)
          )
            ? {
                ...item,
                state:
                  item.job?.id === job?.id
                    ? missing
                      ? "expired"
                      : result.state
                    : "cancelled",
                job:
                  item.job?.id === job?.id
                    ? missing
                      ? null
                      : result
                    : item.job,
                cleanupCancel: ["cleanup_failed", "cleaning"].includes(
                  result.state,
                ),
                message:
                  item.job?.id === job?.id
                    ? message
                    : "Cancelled before upload.",
              }
            : item,
        ),
      );
    } catch (failure) {
      if (current()) {
        setError(
          `${failure.message} Temporary cleanup is not confirmed; retry cleanup.`,
        );
        replace(
          items.current.map((item) =>
            item.job?.id === job?.id
              ? {
                  ...item,
                  state: "cleanup_failed",
                  cleanupCancel: true,
                  message: "Cleanup not confirmed; retry cleanup.",
                }
              : !only && item.state === "selected"
                ? {
                    ...item,
                    state: "cancelled",
                    message: "Cancelled before upload.",
                  }
                : item,
          ),
        );
      }
    } finally {
      if (version === context.current) {
        active.current = null;
        lock.current = false;
        setRunning(false);
        onPending?.(false);
      }
    }
  }
  const queue = useMemo(
    () =>
      (file.intakeDocuments || []).map((item) => ({
        ...item,
        searchText: (item.aliases || [])
          .map(
            (alias) => `${alias.path} ${alias.name} ${alias.parentPath || ""}`,
          )
          .join(" "),
      })),
    [file.intakeDocuments],
  );
  const review = queue.find((item) => item.id === reviewId);
  return (
    <>
      <section className="panel" aria-label="Bulk document intake">
        <h3>Bulk document intake</h3>
        <p className="accounting-copy">
          Original bytes are discarded after processing. OpenTin processes
          uploads privately on its server, with no external OCR service. Keep
          the originals in your own records. Extracted text, tables and
          provenance remain private in this historical file. Extraction and OCR
          require review; they do not establish tax eligibility or create
          financial records.
        </p>
        <p className="accounting-copy">
          PDF, JPEG, PNG, TXT, CSV, XLSX, QIF and ZIP · up to 96 MiB per
          selected source. Sources are processed one at a time. A server restart
          or expiry can lose uncommitted jobs; reselect the originals and retry.
        </p>
        {!readonly && (
          <>
            <div className="gst-form-grid">
              <label className="field">
                Choose files for extraction
                <input
                  type="file"
                  multiple
                  disabled={busy || running}
                  onChange={choose}
                />
              </label>
              <label className="field">
                Choose folder for extraction
                <input
                  aria-label="Choose folder for extraction"
                  type="file"
                  multiple
                  webkitdirectory=""
                  directory=""
                  disabled={busy || running}
                  onChange={choose}
                />
                <small>
                  If your browser cannot select folders, use multiple files.
                </small>
              </label>
            </div>
            <div className="accounting-actions">
              <button
                className="button primary"
                disabled={
                  busy ||
                  running ||
                  !selected.some((item) => item.state === "selected")
                }
                onClick={() => perform()}
              >
                Process selected sources
              </button>
              {running && (
                <button className="button secondary" onClick={() => cancel()}>
                  Cancel processing and clean temporary bytes
                </button>
              )}
              {!!selected.length && (
                <button
                  className="text-button"
                  disabled={
                    busy ||
                    running ||
                    selected.some(
                      (item) =>
                        ![
                          "committed",
                          "cancelled",
                          "expired",
                          "oversized",
                        ].includes(item.state),
                    )
                  }
                  onClick={() => {
                    if (leave("intake-upload")) replace([]);
                  }}
                >
                  Clear accounted selections
                </button>
              )}
            </div>
          </>
        )}
        <p role={selected.length ? "status" : undefined}>
          {selected.filter((item) => item.state === "committed").length} of{" "}
          {selected.length} selected sources committed
        </p>
        <ErrorNotice error={error} />
        <Paged items={selected} label="selected sources" search>
          {(rows) => (
            <ul className="gst-document-list">
              {rows.map((item) => (
                <li key={item.key}>
                  <div>
                    <strong>{item.path}</strong>
                    <small>
                      {item.state} · {item.message}
                    </small>
                    {item.job?.expiresAt && (
                      <small>Expires: {item.job.expiresAt}</small>
                    )}
                  </div>
                  {!readonly &&
                    !running &&
                    [
                      "error",
                      "cancelled",
                      "expired",
                      "failed",
                      "cleanup_failed",
                      "cleaning",
                      "complete",
                    ].includes(item.state) && (
                      <div className="accounting-actions">
                        <button
                          className="button secondary"
                          disabled={busy}
                          onClick={() =>
                            item.cleanupCancel
                              ? cancel(item.key, true)
                              : perform(item.key)
                          }
                        >
                          {item.cleanupCancel || item.state === "cleanup_failed"
                            ? "Retry cleanup"
                            : "Retry source"}{" "}
                          {item.name}
                        </button>
                        {item.job?.state === "failed" && item.job.result && (
                          <button
                            className="button secondary"
                            disabled={busy}
                            onClick={() => perform(item.key, true)}
                          >
                            Keep failed source for explicit review {item.name}
                          </button>
                        )}
                      </div>
                    )}
                  {!readonly &&
                    !running &&
                    ![
                      "committed",
                      "cancelled",
                      "expired",
                      "oversized",
                    ].includes(item.state) && (
                      <button
                        className="text-button"
                        disabled={busy}
                        onClick={() => cancel(item.key, item.cleanupCancel)}
                      >
                        Cancel source {item.name}
                      </button>
                    )}
                </li>
              ))}
            </ul>
          )}
        </Paged>
      </section>
      <section className="panel">
        <h3>Extracted document review queue</h3>
        <p>
          {queue.length} durable documents ·{" "}
          {queue.reduce((n, item) => n + (item.aliases?.length || 0), 0)}{" "}
          original paths. Pending, failed and partial sources require an
          explicit decision before approval.
        </p>
        <Paged items={queue} label="intake documents" search>
          {(rows) => (
            <ul className="gst-document-list">
              {rows.map((item) => (
                <li key={item.id}>
                  <div>
                    <strong>{item.path}</strong>
                    <small>
                      {item.kind} · {item.decision} · SHA-256{" "}
                      {item.digest || "Unavailable; review failure warning"}
                    </small>
                    <small>
                      {item.aliases?.length || 0} aliases ·{" "}
                      {item.warnings?.length || 0} extraction warnings
                    </small>
                  </div>
                  <button
                    className="button secondary"
                    disabled={busy}
                    onClick={() => {
                      if (item.id !== reviewId && leave("intake-review"))
                        setReviewId(item.id);
                    }}
                  >
                    Review {item.path}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Paged>
      </section>
      {review && (
        <GstIntakeReview
          key={review.id}
          document={review}
          file={file}
          documents={documents}
          busy={busy}
          readonly={readonly}
          mutate={mutate}
          dirty={dirty}
          leave={leave}
          onConflict={onConflict}
          close={() => setReviewId("")}
        />
      )}
    </>
  );
}
