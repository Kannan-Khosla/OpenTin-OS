import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, readdir, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractGstDocuments } from "./gst-extract.mjs";
import { intakeFail as fail, intakeFields as fields, intakeId, intakePath, validateGstIntakeDocuments } from "./gst-intake.mjs";

export const GST_UPLOAD_PART_BYTES = 1048576;
const TTL = 30 * 60 * 1000;
const TOP_BYTES = 96 * 1024 * 1024;
const MAX_JOBS = 16;
const MAX_UPLOAD_BYTES = 256 * 1024 * 1024;
const MAX_RESULT_BYTES = 64 * 1024 * 1024;
const terminal = new Set(["cancelled", "expired", "committed"]);
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
function authorize(actor) {
  if (!actor || actor.disabled || !["owner", "bookkeeper"].includes(actor.role)) fail("Your account cannot access GST preparation.", 403);
  intakeId(actor.id);
}
function revision(value) { if (!Number.isSafeInteger(value) || value < 1) fail("revision must be a positive safe integer."); }
async function rawPart(request) {
  if (!/^application\/octet-stream$/i.test(request.headers["content-type"] || "")) fail("Send application/octet-stream.", 415);
  const length = request.headers["content-length"];
  if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > GST_UPLOAD_PART_BYTES)) fail("Upload part capacity exceeded (1 MiB).", 413);
  const chunks = []; let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > GST_UPLOAD_PART_BYTES) fail("Upload part capacity exceeded (1 MiB).", 413);
    chunks.push(chunk);
  }
  if (!size) fail("Upload part must contain bytes.");
  return Buffer.concat(chunks, size);
}

export async function createGstIntakeJobs({ gst, extract = extractGstDocuments, temporaryRoot = tmpdir(), clock = () => new Date(), scope = "default" }) {
  const root = join(temporaryRoot, `opentin-gst-intake-${hash(scope).slice(0, 24)}`);
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (!(await lstat(root)).isDirectory() || (await lstat(root)).isSymbolicLink()) fail("GST private upload directory is unavailable.", 503);
  await chmod(root, 0o700);
  const jobs = new Map(); let activeTask, closed = false, creating = false, creationDone, closing;
  const now = () => {
    const value = clock();
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw new Error("GST intake clock must return a valid Date.");
    return value.getTime();
  };
  // Only this application's marked upload directories are eligible for orphan cleanup.
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^upload-[a-f0-9-]{36}$/.test(entry.name)) continue;
    const path = join(root, entry.name);
    let marker;
    try { marker = JSON.parse(await readFile(join(path, "lease.json"), "utf8")); }
    catch (error) {
      if (["EACCES", "EPERM"].includes(error.code)) fail("GST orphan cleanup inspection failed; restore temporary directory access and restart.", 503);
      continue; // Unmarked directories are not owned by this manager.
    }
    if (!marker || marker.kind !== "opentin-gst-intake-v1" || !Number.isSafeInteger(marker.pid) || marker.pid <= 0) continue;
    let alive = true;
    try { process.kill(marker.pid, 0); } catch (error) { if (error.code === "ESRCH") alive = false; }
    if (!alive) {
      try { await rm(path, { recursive: true, force: true }); }
      catch { fail("GST orphan upload cleanup failed; restore temporary directory access and restart.", 503); }
    }
  }
  function touch(job) { job.expires = now() + TTL; }
  function status(job) {
    return { id: job.id, state: job.state, partBytes: GST_UPLOAD_PART_BYTES, size: job.size, receivedBytes: job.receivedBytes,
      progress: { ...job.progress }, expiresAt: new Date(job.expires).toISOString(), ...(job.result ? { result: job.result } : {}), ...(job.error ? { error: job.error } : {}) };
  }
  function find(fileId, id, actor) {
    authorize(actor); intakeId(fileId); intakeId(id);
    if (closed) fail("GST intake is shutting down.", 503);
    const job = jobs.get(id);
    if (!job || job.actorId !== actor.id || job.fileId !== fileId) fail("GST upload not found.", 404);
    return job;
  }
  async function cleanup(job) {
    if (job.directory) {
      await rm(job.directory, { recursive: true, force: true });
      job.directory = null; job.path = null;
    }
  }
  const releasable = job => terminal.has(job.state) && !job.directory && !job.task && !job.busy && !job.cleanupTask && !job.outcome && !job.writeDone;
  const retainedResult = job => job.result || job.outcome?.result;
  function beginCleanup(job, outcome) {
    job.outcome = outcome; job.state = "cleaning"; job.result = null; job.error = null;
  }
  function finishCleanup(job) {
    if (!job.outcome) return Promise.resolve(true);
    if (job.cleanupTask) return job.cleanupTask;
    job.state = "cleaning"; job.error = null;
    return job.cleanupTask = (async () => {
      try {
        await cleanup(job);
        const outcome = job.outcome;
        job.state = outcome.state; job.result = outcome.result || null; job.error = outcome.error || null; job.outcome = null;
        touch(job); return true;
      } catch {
        job.state = "cleanup_failed"; job.result = null; job.error = "GST temporary upload cleanup failed; retry cleanup before continuing.";
        return false;
      } finally { job.cleanupTask = null; }
    })();
  }
  function beginWrite(job) {
    job.busy = true; job.writeDone = Promise.withResolvers();
  }
  async function endWrite(job) {
    job.busy = false;
    try { if (job.outcome) await finishCleanup(job); }
    finally { job.writeDone.resolve(); job.writeDone = null; }
  }
  async function expire() {
    const at = now();
    for (const job of jobs.values()) {
      if (job.state === "cleanup_failed" && !job.task && !job.busy) await finishCleanup(job);
      if (job.expires <= at) {
        if (releasable(job)) { jobs.delete(job.id); continue; }
        beginCleanup(job, { state: "expired", error: "GST upload expired; select the original again." });
        job.controller?.abort();
        if (!job.task && !job.busy) await finishCleanup(job);
        job.expires = at + TTL;
      }
    }
  }
  function failedSource(job) {
    return { documents: [{ path: job.relativePath, name: job.name, mime: "application/octet-stream", size: job.size, digest: job.digest,
      kind: "unsupported", text: "", tables: [], warnings: ["Document extraction failed; retain the original and review this source explicitly."] }] };
  }
  async function run(job) {
    try {
      const result = await extract({ path: job.path, name: job.name, relativePath: job.relativePath }, {
        signal: job.controller.signal, temporaryRoot: job.directory,
        onProgress(value) {
          if (job.state !== "running") return;
          for (const key of ["documents", "pages"]) if (Number.isSafeInteger(value?.[key]) && value[key] >= 0) job.progress[key] = Math.min(value[key], key === "documents" ? 2000 : 200000);
          touch(job);
        }
      });
      if (job.state !== "running") return;
      fields(result, ["documents"], "extraction result"); validateGstIntakeDocuments(result.documents);
      if (!result.documents.some(document => document.path === job.relativePath && document.digest === job.digest && document.size === job.size)) fail("Extraction did not account for the uploaded original.");
      const total = [...jobs.values()].reduce((size, item) => size + (retainedResult(item) ? Buffer.byteLength(JSON.stringify(retainedResult(item))) : 0), 0);
      if (total + Buffer.byteLength(JSON.stringify(result)) > MAX_RESULT_BYTES) fail("GST extraction result capacity exceeded.", 409);
      beginCleanup(job, { state: "complete", result });
    } catch {
      if (job.state === "running") beginCleanup(job, { state: "failed", error: "GST document extraction failed; review the retained original.", result: failedSource(job) });
    } finally {
      job.controller = null;
      await finishCleanup(job); job.task = null;
    }
  }
  function pump() {
    if (closed || activeTask) return;
    const job = [...jobs.values()].find(item => item.state === "queued");
    if (!job) return;
    job.state = "running"; job.controller = new AbortController(); touch(job);
    job.task = run(job);
    activeTask = job.task.finally(() => { activeTask = null; pump(); });
  }
  async function create(fileId, body, actor) {
    authorize(actor); intakeId(fileId); fields(body, ["revision", "name", "relativePath", "size"], "upload"); revision(body.revision);
    if (typeof body.name !== "string" || !body.name.trim() || Buffer.byteLength(body.name, "utf8") > 4000 || /[\\/\u0000-\u001f\u007f]/.test(body.name)) fail("Invalid upload name.");
    intakePath(body.relativePath);
    if (!Number.isSafeInteger(body.size) || body.size < 0 || body.size > TOP_BYTES) fail("GST upload size must be between 0 and 96 MiB.", 413);
    if (closed) fail("GST intake is shutting down.", 503);
    if (creating) fail("Another GST upload is being created; retry.", 409);
    creating = true;
    creationDone = Promise.withResolvers();
    try {
      await expire();
      const detail = await gst.get(fileId);
      if (detail.file.status !== "draft" || detail.file.revision !== body.revision) fail("GST file revision changed or requires reopening.", 409);
      for (const job of jobs.values()) if (jobs.size >= MAX_JOBS && releasable(job)) jobs.delete(job.id);
      if (jobs.size >= MAX_JOBS || [...jobs.values()].reduce((size, job) => size + (job.directory ? job.size : 0), 0) + body.size > MAX_UPLOAD_BYTES) fail("GST upload capacity exceeded; finish or cancel existing uploads.", 409);
      const id = randomUUID(), directory = join(root, `upload-${id}`), path = join(directory, "source.bytes");
      await mkdir(directory, { mode: 0o700 });
      try {
        await writeFile(join(directory, "lease.json"), JSON.stringify({ kind: "opentin-gst-intake-v1", pid: process.pid }), { flag: "wx", mode: 0o600 });
        const file = await open(path, "wx", 0o600); await file.close();
      } catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
      const job = { id, actorId: actor.id, fileId, name: body.name, relativePath: body.relativePath, size: body.size, receivedBytes: 0,
        state: "uploading", progress: { documents: 0, pages: 0 }, directory, path, hasher: createHash("sha256"), lastPart: null, result: null };
      touch(job); jobs.set(id, job); return status(job);
    } finally { creating = false; creationDone.resolve(); creationDone = null; }
  }
  async function part(fileId, id, offset, request, actor, reauthorize) {
    const job = find(fileId, id, actor); await expire();
    if (!/^(?:0|[1-9]\d{0,8})$/.test(offset)) fail("Invalid GST upload offset.");
    const position = Number(offset);
    if (closed || job.state !== "uploading" || job.busy) fail("GST upload is not accepting a part.", 409);
    if (position !== job.receivedBytes && position !== job.lastPart?.offset) fail("GST part offset does not match the next byte.", 409);
    beginWrite(job);
    try {
      const bytes = await rawPart(request), current = await reauthorize(); authorize(current);
      if (current.id !== job.actorId) fail("GST upload not found.", 404);
      await expire();
      if (job.state !== "uploading" || closed) fail("GST upload is not accepting a part.", 409);
      const digest = hash(bytes);
      if (position === job.lastPart?.offset) {
        if (bytes.length !== job.lastPart.size || digest !== job.lastPart.digest) fail("Retried GST part differs from the accepted bytes.", 409);
        touch(job); return status(job);
      }
      if (job.receivedBytes + bytes.length > job.size) fail("GST part exceeds declared source size.", 413);
      const file = await open(job.path, "r+");
      try {
        let written = 0;
        while (written < bytes.length) {
          const result = await file.write(bytes, written, bytes.length - written, position + written);
          if (!result.bytesWritten) throw new Error("GST upload write failed.");
          written += result.bytesWritten;
        }
      } finally { await file.close(); }
      job.hasher.update(bytes); job.receivedBytes += bytes.length; job.lastPart = { offset: position, size: bytes.length, digest }; touch(job);
      return status(job);
    } catch (error) {
      if (!error.status && job.state === "uploading") beginCleanup(job, { state: "failed", error: "GST upload could not be saved; retry the original." });
      throw error;
    } finally { await endWrite(job); }
  }
  async function start(fileId, id, body, actor) {
    fields(body, [], "start"); const job = find(fileId, id, actor), retryingCleanup = ["cleaning", "cleanup_failed"].includes(job.state); await expire();
    if (retryingCleanup || ["cleaning", "cleanup_failed"].includes(job.state)) return status(job);
    if (["queued", "running", "complete", "failed"].includes(job.state) && job.digest) return status(job);
    if (job.state !== "uploading" || job.busy || job.receivedBytes !== job.size) fail("Finish the complete GST upload before extraction.", 409);
    job.digest = job.hasher.digest("hex"); job.hasher = null; job.state = "queued"; touch(job); pump(); return status(job);
  }
  async function get(fileId, id, actor) { const job = find(fileId, id, actor); await expire(); return status(job); }
  async function commit(fileId, id, body, actor) {
    fields(body, ["revision"], "commit"); revision(body.revision); const job = find(fileId, id, actor); await expire();
    if (closed || !["complete", "failed", "committed"].includes(job.state) || !job.digest || job.busy || job.directory || job.task || job.cleanupTask || job.outcome) fail("GST extraction is not ready to commit.", 409);
    beginWrite(job);
    try {
      const detail = await gst.commitIntake(fileId, { revision: body.revision, uploadId: id, documents: job.result?.documents || [] }, actor);
      job.state = "committed"; job.result = null; job.error = null; touch(job); return detail;
    } finally { await endWrite(job); }
  }
  async function cancel(fileId, id, body, actor) {
    fields(body, [], "cancel"); const job = find(fileId, id, actor);
    if (job.state === "committed" || job.busy) fail("GST upload cannot be cancelled during a write or after commit.", 409);
    beginCleanup(job, { state: "cancelled" }); job.controller?.abort();
    await job.task; await finishCleanup(job); return status(job);
  }
  const timer = setInterval(() => { void expire(); }, 30000); timer.unref();
  function close() {
    return closing ||= (async () => {
      closed = true; clearInterval(timer);
      await creationDone?.promise;
      for (const job of jobs.values()) { beginCleanup(job, { state: "cancelled" }); job.controller?.abort(); }
      await activeTask;
      await Promise.all([...jobs.values()].map(job => job.writeDone?.promise));
      let cleaned = true;
      for (const job of jobs.values()) if (!await finishCleanup(job)) cleaned = false;
      if (!cleaned) fail("GST temporary upload cleanup failed; restore temporary directory access and retry closing.", 503);
      jobs.clear();
      try { await rmdir(root); } catch (error) { if (!["ENOENT", "ENOTEMPTY"].includes(error.code)) throw error; }
    })().catch(error => { closing = null; throw error; });
  }
  return { create, part, start, get, commit, cancel, close };
}
