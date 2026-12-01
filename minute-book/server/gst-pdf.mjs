import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { checkedBundle } from "./gst-reports.mjs";
import { formatGstMoney } from "./gst-calculations.mjs";

const workerPath = fileURLToPath(new URL("./gst-pdf.py", import.meta.url));
const maximum = 8 * 1024 * 1024;
const fail = (message, code = "GST_PDF_RENDER", status = 503) => Object.assign(new Error(message), { code, status });
let activeWorkers = 0;

export async function renderGstPdf(bundle) {
  const snapshot = checkedBundle(bundle, "pdf"), { file, calculation } = snapshot;
  const blockers = [...calculation.issues.slice(0, 100), ...snapshot.reconciliation.issues.slice(0, Math.max(0, 100 - calculation.issues.length))];
  const payload = JSON.stringify({
    profile: file.profile,
    lines: Object.fromEntries(Object.entries(calculation.lines).map(([line, cents]) => [line, cents === null ? "" : line === "101" ? String(BigInt(cents) / 100n) : formatGstMoney(cents)])),
    status: bundle.approval ? "Prepared - Not submitted" : "DRAFT - Not ready for filing - Not submitted",
    facts: [
      ["File ID", file.id], ["Revision", file.revision], ["Source revision", bundle.approval?.sourceRevision ?? "None - draft"],
      ["As of date", snapshot.asOfDate], ["Rules version", calculation.rulesVersion],
      ["Approval ID", bundle.approval?.id ?? "None - draft"], ["Snapshot SHA-256", createHash("sha256").update(bundle.snapshotJson).digest("hex")],
      ["Approved at", snapshot.approvedAt ?? "None - draft"], ["Approver", snapshot.approvedBy?.displayName ?? "None - draft"], ["Approver ID", snapshot.approvedBy?.id ?? "None - draft"]
    ],
    blockerCount: calculation.issues.length + snapshot.reconciliation.issues.length,
    blockers: blockers.map(issue => `${issue.code}: ${issue.message}`)
  });
  if (Buffer.byteLength(payload) > 512 * 1024) throw fail("GST PDF preparation exceeds the 512 KiB printable summary limit. Download the exact JSON and supporting ZIP.", "GST_REPORT_CAPACITY", 409);
  if (activeWorkers >= 2) throw fail("GST PDF preparation is busy. Retry shortly.", "GST_PDF_BUSY");
  activeWorkers++;
  let body;
  try { body = await new Promise((resolve, reject) => {
    const worker = spawn(process.env.OPENTIN_GST_PYTHON || process.env.OPENTIN_PYTHON || "python3", [workerPath], { stdio: ["pipe", "pipe", "ignore"], shell: false });
    const chunks = []; let length = 0, failure;
    const stop = error => { failure ||= error; worker.kill("SIGKILL"); };
    const timer = setTimeout(() => stop(fail("GST PDF preparation timed out.")), 15000);
    worker.stdout.on("data", chunk => {
      length += chunk.length;
      if (length > maximum) stop(fail("GST PDF exceeds the 8 MiB output limit.", "GST_REPORT_CAPACITY", 409));
      else chunks.push(chunk);
    });
    worker.on("error", () => { failure ||= fail("GST PDF worker could not start. Check the configured Python runtime."); });
    worker.on("close", code => {
      clearTimeout(timer);
      if (!failure && code === 65) return reject(fail("Some identity or preparation text cannot be reproduced faithfully within the CRA PDF. Download HTML, CSV or JSON to preserve the exact text.", "GST_PDF_TEXT", 409));
      if (failure || code !== 0) return reject(failure || fail("GST PDF preparation failed. Check the template and Python runtime."));
      const bytes = Buffer.concat(chunks);
      if (!bytes.subarray(0, 5).equals(Buffer.from("%PDF-"))) return reject(fail("GST PDF worker returned an invalid document."));
      resolve(bytes);
    });
    worker.stdin.on("error", () => {});
    worker.stdin.end(payload);
  }); } finally { activeWorkers--; }
  return { body, mime: "application/pdf", filename: `gst-${file.id}-r${file.revision}-${bundle.approval?.id ?? "draft"}.pdf` };
}
