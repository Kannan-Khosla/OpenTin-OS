import { fail } from "./ledger.mjs";
import { gstCsvTemplate } from "./gst-csv.mjs";
import { renderGstReport } from "./gst-reports.mjs";
import { renderGstPdf } from "./gst-pdf.mjs";

const filePath = /^\/api\/gst\/files\/([A-Za-z0-9_-]{1,100})(?:\/(.*))?$/;
const itemPath = /^(entries|accounts|bank-rows|adjustments)\/([A-Za-z0-9_-]{1,100})\/delete$/;
const actions = { profile: "saveProfile", entries: "saveEntry", accounts: "saveAccount", "bank-rows": "saveBankRow", matches: "saveMatch", adjustments: "saveAdjustment", attestations: "saveAttestations", "import/preview": "importPreview", "import/commit": "importCommit", documents: "saveDocument", approve: "approve", reopen: "reopen" };
const deletes = { entries: "deleteEntry", accounts: "deleteAccount", "bank-rows": "deleteBankRow", adjustments: "deleteAdjustment" };

function query(url, allowed = []) {
  for (const key of url.searchParams.keys()) if (!["workspace", ...allowed].includes(key) || url.searchParams.getAll(key).length !== 1) fail("Send each supported GST filter once.");
  return Object.fromEntries(url.searchParams);
}
function attachment(response, { body, mime, filename }, maximum) {
  if (!Buffer.isBuffer(body) || body.length > maximum) fail("GST download capacity exceeded.", 413);
  const name = filename.replace(/[^A-Za-z0-9 ._-]/g, "_").slice(0, 160) || "gst-download";
  response.setHeader("Content-Type", mime);
  response.setHeader("Content-Disposition", `attachment; filename="${name}"`);
  response.setHeader("Content-Length", body.length);
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.writeHead(200);
  response.end(body);
  return true;
}

export function createGstApi({ gst, intakeJobs }) {
  return async function gstApi(request, response, url, { user, body, send, reauthorize }) {
    if (url.pathname !== "/api/gst" && !url.pathname.startsWith("/api/gst/")) return false;
    if (!gst) fail("GST requires enabled account authentication.", 503);
    if (!user || user.disabled || !["owner", "bookkeeper"].includes(user.role)) fail("Your account cannot access GST preparation.", 403);
    const path = url.pathname.match(filePath), suffix = path?.[2];
    const values = query(url, request.method === "GET" && suffix === "export" ? ["format", "approvalId"] : []);
    const done = result => { send(200, result); return true; };
    const intake = suffix?.match(/^intake\/uploads\/([A-Za-z0-9_-]{1,100})(?:\/(.*))?$/);
    if (intake && request.method === "GET" && intake[2] === undefined) return done(await intakeJobs.get(path[1], intake[1], user));
    if (request.method === "POST" && suffix?.startsWith("intake/")) {
      if (!request.headers.origin) fail("The request Origin is required.", 403);
      if (suffix === "intake/uploads") return done(await intakeJobs.create(path[1], body, user));
      if (suffix === "intake/review") return done(await gst.reviewIntake(path[1], body, user));
      if (intake) {
        const action = intake[2];
        if (action?.startsWith("parts/")) return done(await intakeJobs.part(path[1], intake[1], action.slice(6), request, user, reauthorize));
        if (["start", "commit", "cancel"].includes(action)) return done(await intakeJobs[action](path[1], intake[1], body, user));
      }
      fail("GST intake endpoint not found.", 404);
    }
    if (request.method === "GET") {
      if (url.pathname === "/api/gst/state") return done(await gst.state());
      const template = url.pathname.match(/^\/api\/gst\/templates\/(entries|bank)\.csv$/);
      if (template) return attachment(response, { body: Buffer.from(gstCsvTemplate(template[1]), "utf8"), mime: "text/csv; charset=utf-8", filename: `gst-${template[1]}-template.csv` }, 64 * 1024);
      if (path && suffix === undefined) return done(await gst.get(path[1]));
      const document = suffix?.match(/^documents\/([A-Za-z0-9_-]{1,100})$/);
      if (document) {
        const file = await gst.getDocument(path[1], document[1]);
        return attachment(response, { body: file.data, mime: file.mime, filename: file.name }, 4 * 1024 * 1024);
      }
      if (suffix === "export") {
        if (!["html", "csv", "json", "zip", "pdf"].includes(values.format)) fail("Choose a supported GST export format.");
        const bundle = await gst.exportFiles(path[1], Object.hasOwn(values, "approvalId") ? { approvalId: values.approvalId } : {});
        return attachment(response, values.format === "pdf" ? await renderGstPdf(bundle) : renderGstReport(bundle, values.format), 128 * 1024 * 1024);
      }
    } else if (request.method === "POST") {
      if (url.pathname === "/api/gst/files") return done(await gst.create(body, user));
      if (path && Object.hasOwn(actions, suffix)) {
        if (["approve", "reopen"].includes(suffix) && user.role !== "owner") fail("An owner account is required for GST approval or reopening.", 403);
        if (["import/preview", "import/commit"].includes(suffix) && typeof body?.csv === "string" && Buffer.byteLength(body.csv, "utf8") > 3 * 1024 * 1024) fail("GST CSV must be no larger than 3 MiB.", 413);
        return done(await gst[actions[suffix]](path[1], body, user));
      }
      const item = suffix?.match(itemPath);
      if (item) return done(await gst[deletes[item[1]]](path[1], item[2], body, user));
    }
    fail("GST endpoint not found.", 404);
  };
}
