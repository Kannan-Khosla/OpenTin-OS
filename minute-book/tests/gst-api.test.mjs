import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request as httpRequest } from "node:http";
import { createApp } from "../server/index.mjs";
import { gstCsvTemplate } from "../server/gst-csv.mjs";
import { fixtureDatabase } from "./fixture-database.mjs";

const profile = { businessName: "Synthetic GST Ltd.", gstNumber: "123456789RT0001", province: "AB", currency: "CAD", method: "regular", periodStart: "2025-01-01", periodEnd: "2025-12-31", reportingFrequency: "annual", periodConfirmed: true, registrationDate: "2020-01-01", intendedFilingDate: "2027-01-01", originalReturnConfirmed: true, ordinaryBusinessConfirmed: true };
const source = { kind: "sale", taxDate: "2025-08-01", documentDate: "2025-08-01", documentNumber: "S-1", party: "Synthetic Customer", netCents: 10000, taxCents: 500, otherTaxCents: 0, grossCents: 10500, taxCode: "gst5", taxPointConfirmed: true, taxReviewed: true, evidenceReference: "Retained original S-1", evidenceVerified: true, settlementType: "unpaid", settlementReason: "Invoice outstanding at year end", settlementReviewed: true };
const attestations = { recordsComplete: true, taxTreatmentReviewed: true, priorClaimsChecked: true, adjustmentsReviewed: true, bankAccountsComplete: true };
const csv = "kind,party,documentNumber,net,tax,otherTax,gross\r\nsale,Synthetic Customer,C-1,10.00,0.50,0,10.50\r\n";
const bytes = Buffer.from("%PDF-1.7\nSynthetic GST evidence");
const pdf = { name: 'synthetic "invoice".pdf', mime: "application/pdf", base64: bytes.toString("base64") };
const sha = value => createHash("sha256").update(value).digest("hex");

async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "opentin-gst-api-")), database = fixtureDatabase();
  if (database.options.databaseUrl && !["localhost", "127.0.0.1", "[::1]"].includes(new URL(database.options.databaseUrl).hostname)) throw new Error("GST fixtures require local PostgreSQL.");
  const calls = [], transport = async (...args) => { calls.push(args); throw new Error("GST fixture must never contact a provider."); };
  const setupToken = "Synthetic GST setup token only for localhost fixtures";
  const app = await createApp({ ...database.options, dbPath: join(directory, "minute-book.sqlite"), seed: false, setupToken, gstClock: () => new Date("2026-10-28T18:00:00Z"), wooTransport: transport, quickbooksTransport: transport, erpnextTransport: transport, ...options });
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => { await app.close(); await database.cleanup(); await rm(directory, { recursive: true, force: true }); });
  async function request(path, body, cookie, extra = {}) {
    const content = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = httpRequest(origin + path, { method: body === undefined ? "GET" : "POST", ...extra, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(content), "X-Minute-Book": "1", Origin: origin }), ...extra.headers } }, response => {
        const chunks = [];
        response.on("data", chunk => chunks.push(chunk));
        response.on("end", () => {
          const data = Buffer.concat(chunks), headers = new Headers();
          for (const [key, value] of Object.entries(response.headers)) for (const part of Array.isArray(value) ? value : [value]) if (part !== undefined) headers.append(key, part);
          resolve({ status: response.statusCode, body: headers.get("content-type")?.startsWith("application/json") && !headers.has("content-disposition") ? JSON.parse(data) : data.toString(), bytes: data, headers, cookie: headers.get("set-cookie")?.split(";")[0] });
        });
      });
      req.on("error", reject); req.end(content);
    });
  }
  if (options.authEnabled === false) return { request, calls };
  const owner = await request("/api/auth/setup", { username: "gst-owner", displayName: "Synthetic GST Owner", password: "Synthetic GST owner password 2030", setupToken });
  assert.equal(owner.status, 200, JSON.stringify(owner.body));
  async function account(role) {
    const password = `Synthetic GST ${role} password 2030`;
    const added = await request("/api/team", { username: `gst-${role}`, displayName: `Synthetic ${role}`, role, password }, owner.cookie);
    assert.equal(added.status, 201, JSON.stringify(added.body));
    const login = await request("/api/auth/login", { username: `gst-${role}`, password });
    return { ...login, user: added.body.user };
  }
  return { request, cookie: owner.cookie, account, calls };
}
async function create(f, setup = profile, cookie = f.cookie) {
  const response = await f.request("/api/gst/files", { profile: setup }, cookie);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body;
}
async function mutate(f, detail, path, body = {}, cookie = f.cookie) {
  const result = await f.request(`/api/gst/files/${detail.file.id}/${path}`, { revision: detail.file.revision, ...body }, cookie);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body;
}

test("GST requires real enabled accounts and owner authority, preserving request guards", async t => {
  const f = await fixture(t);
  assert.equal((await f.request("/api/gst/state")).status, 401);
  for (const role of ["cashier", "staff"]) {
    const user = await f.account(role);
    assert.equal((await f.request("/api/gst/state", undefined, user.cookie)).status, 403);
    assert.equal((await f.request("/api/gst/files", { profile }, user.cookie)).status, 403);
  }
  const keeper = await f.account("bookkeeper");
  assert.equal((await f.request("/api/gst/state", undefined, keeper.cookie)).status, 200);
  let detail = await create(f, {}, keeper.cookie);
  detail = await mutate(f, detail, "profile", { profile: { businessName: "Keeper preparation" } }, keeper.cookie);
  for (const action of ["approve", "reopen"]) assert.equal((await f.request(`/api/gst/files/${detail.file.id}/${action}`, { revision: detail.file.revision, reason: "Review" }, keeper.cookie)).status, 403);
  for (const [headers, status] of [[{ Origin: "https://hostile.invalid" }, 403], [{ "X-Minute-Book": "" }, 403], [{ "Content-Type": "text/plain" }, 415], [{ Host: "hostile.invalid" }, 403]]) assert.equal((await f.request("/api/gst/files", { profile }, f.cookie, { headers })).status, status);
  assert.equal((await f.request("/api/gst/files", "{", f.cookie)).status, 400);
  assert.equal((await f.request(`/api/team/${keeper.user.id}`, { disabled: true }, f.cookie)).status, 200);
  assert.equal((await f.request("/api/gst/state", undefined, keeper.cookie)).status, 401);
  assert.equal(f.calls.length, 0);
});

test("GST route allowlists reject query, body, ID, method and path ambiguity", async t => {
  const f = await fixture(t), detail = await create(f), base = `/api/gst/files/${detail.file.id}`;
  for (const path of ["/api/gst/state?x=1", "/api/gst/state?workspace=demo&workspace=store", `${base}?asOfDate=2025-01-01`, `${base}/export?format=json&format=html`, `${base}/export?format=tax`, `${base}/export?format=json&approvalId=`, `${base}/export?format=json&approvalId=x%2Fy`, "/api/gst/templates/other.csv", `${base}/profile/extra`, "/api/gst/files/bad%2Fid", `${base}/documents/bad%2Fid`]) assert.ok([400, 404].includes((await f.request(path, undefined, f.cookie)).status), path);
  for (const [path, body] of [["/api/gst/files", { profile, asOfDate: "2025-01-01" }], [base + "/profile", { revision: 1, profile: {}, injected: 1 }], [base + "/entries/bad%2Fid/delete", { revision: 1 }]]) assert.ok([400, 404].includes((await f.request(path, body, f.cookie)).status), path);
  assert.equal((await f.request(base, undefined, f.cookie, { method: "DELETE" })).status, 404);
  assert.equal((await f.request("/api/gst/state?workspace=store", undefined, f.cookie)).body.files.length, 1);
  assert.equal((await f.request(base + "/approve", { revision: 1 }, f.cookie)).status, 409);
  assert.equal((await f.request(base, undefined, f.cookie)).body.file.status, "draft");
  assert.equal(f.calls.length, 0);
});

test("GST owner lifecycle exports exact frozen versions and private evidence without provider calls", async t => {
  const f = await fixture(t);
  const initial = await f.request("/api/gst/state?workspace=demo", undefined, f.cookie);
  assert.deepEqual(initial.body.files, []); assert.equal(initial.body.defaults.periodStart, "2025-01-01");
  let d = await create(f), id = d.file.id;
  d = await mutate(f, d, "entries", { entry: source });
  d = await mutate(f, d, "documents", pdf);
  assert.equal(d.documents[0].data, undefined); assert.equal(d.documents[0].url, undefined);
  const attachment = await f.request(`/api/gst/files/${id}/documents/${d.documents[0].id}`, undefined, f.cookie);
  assert.equal(attachment.status, 200); assert.deepEqual(attachment.bytes, bytes); assert.equal(attachment.headers.get("content-type"), "application/pdf");
  assert.match(attachment.headers.get("content-disposition"), /^attachment; filename="[^"\r\n]+"$/);
  assert.equal(attachment.headers.get("cache-control"), "no-store"); assert.equal(attachment.headers.get("x-content-type-options"), "nosniff");
  const foreign = await create(f);
  assert.equal((await f.request(`/api/gst/files/${foreign.file.id}/documents/${d.documents[0].id}`, undefined, f.cookie)).status, 404);
  d = await mutate(f, d, "attestations", { attestations });
  assert.deepEqual(d.calculation.issues, []); assert.deepEqual(d.reconciliation.issues, []);
  d = await mutate(f, d, "approve");
  assert.equal(d.file.status, "approved"); assert.equal(d.asOfDate, "2026-10-28");
  const approval = d.approvals[0], prefix = `/api/gst/files/${id}/export`;
  let original, originalPdf;
  for (const [format, mime] of [["html", "text/html"], ["csv", "text/csv"], ["json", "application/json"], ["zip", "application/zip"], ["pdf", "application/pdf"]]) {
    const download = await f.request(`${prefix}?format=${format}`, undefined, f.cookie);
    assert.equal(download.status, 200, download.body); assert.ok(download.headers.get("content-type").startsWith(mime)); assert.match(download.headers.get("content-disposition"), /^attachment; filename="[^"\r\n]+"$/);
    assert.equal(download.headers.get("cache-control"), "no-store"); assert.equal(download.headers.get("x-content-type-options"), "nosniff");
    if (format === "json") { original = download.bytes; assert.equal(sha(original), approval.digest); }
    if (format === "zip") assert.equal(download.bytes.subarray(0, 2).toString(), "PK");
    if (format === "pdf") { originalPdf = download.bytes; assert.equal(originalPdf.subarray(0, 5).toString(), "%PDF-"); assert.equal(Number(download.headers.get("content-length")), originalPdf.length); }
  }
  assert.equal((await f.request(`/api/gst/files/${id}/profile`, { revision: d.file.revision, profile: {} }, f.cookie)).status, 409);
  d = await mutate(f, d, "reopen", { reason: "Synthetic review correction" });
  d = await mutate(f, d, "profile", { profile: { businessName: "Corrected synthetic name" } });
  assert.deepEqual((await f.request(`${prefix}?format=json&approvalId=${approval.id}`, undefined, f.cookie)).bytes, original);
  assert.deepEqual((await f.request(`${prefix}?format=pdf&approvalId=${approval.id}`, undefined, f.cookie)).bytes, originalPdf);
  const draftPdf = await f.request(`${prefix}?format=pdf`, undefined, f.cookie);
  assert.equal(draftPdf.status, 200); assert.notDeepEqual(draftPdf.bytes, originalPdf);
  assert.equal((await f.request(`${prefix}?format=pdf&approvalId=${approval.id}`, undefined)).status, 401);
  const current = await f.request(`${prefix}?format=json`, undefined, f.cookie); assert.equal(JSON.parse(current.body).file.status, "draft");
  for (const kind of ["entries", "bank"]) {
    const template = await f.request(`/api/gst/templates/${kind}.csv?workspace=demo`, undefined, f.cookie);
    assert.equal(template.status, 200); assert.equal(template.body, gstCsvTemplate(kind)); assert.ok(template.headers.get("content-type").startsWith("text/csv")); assert.match(template.headers.get("content-disposition"), /attachment/);
  }
  const audit = (await f.request("/api/audit", undefined, f.cookie)).body.events;
  assert.ok(audit.some(event => event.action === "gst.file.approve" && event.workspace === "gst"));
  assert.equal((await f.request("/api/accounting/documents/unknown/post", { revision: 1 }, f.cookie)).status, 423);
  assert.equal(f.calls.length, 0);
});

test("GST PDF text failures are safe 409 errors and exact Unicode fallback downloads remain available", async t => {
  const f = await fixture(t), detail = await create(f, { ...profile, businessName: "Synthetic 李 Ł Inc." }), base = `/api/gst/files/${detail.file.id}`;
  const before = (await f.request(base, undefined, f.cookie)).body;
  const rejected = await f.request(`${base}/export?format=pdf`, undefined, f.cookie);
  assert.equal(rejected.status, 409);
  assert.match(rejected.body.error, /HTML, CSV or JSON/); assert.doesNotMatch(rejected.body.error, /李|Ł/);
  for (const format of ["html", "csv", "json"]) {
    const fallback = await f.request(`${base}/export?format=${format}`, undefined, f.cookie);
    assert.equal(fallback.status, 200); assert.equal(fallback.headers.get("cache-control"), "no-store");
    if (format === "html" || format === "json") assert.ok(fallback.body.includes("Synthetic 李 Ł Inc."));
  }
  assert.deepEqual((await f.request(base, undefined, f.cookie)).body, before);
  assert.equal(f.calls.length, 0);
});

test("GST HTTP profile blanks clear facts after reopen without erasing omitted fields or frozen approvals", async t => {
  const f = await fixture(t); let d = await create(f), id = d.file.id, base = `/api/gst/files/${id}`;
  d = await mutate(f, d, "entries", { entry: source });
  d = await mutate(f, d, "attestations", { attestations });
  d = await mutate(f, d, "approve");
  const approval = d.approvals[0], frozen = await f.request(`${base}/export?format=json`, undefined, f.cookie);
  assert.equal((await f.request(`${base}/profile`, { revision: d.file.revision, profile: { businessName: "", registrationDate: "" } }, f.cookie)).status, 409);
  d = await mutate(f, d, "reopen", { reason: "Reverify missing profile facts" });
  d = await mutate(f, d, "profile", { profile: { businessName: " \t", gstNumber: "", reportingFrequency: " ", registrationDate: "", intendedFilingDate: " " } });
  for (const key of ["businessName", "gstNumber", "reportingFrequency", "registrationDate", "intendedFilingDate"]) assert.equal(Object.hasOwn(d.file.profile, key), false, key);
  assert.equal(d.file.profile.periodStart, profile.periodStart); assert.equal(d.file.profile.periodEnd, profile.periodEnd); assert.equal(d.file.profile.province, "AB"); assert.equal(d.file.profile.periodConfirmed, true);
  for (const code of ["business_name_required", "gst_number_required", "registration_date_required", "intended_filing_date_required", "reporting_period_confirmation_required"]) assert.ok(d.calculation.issues.some(issue => issue.code === code), code);
  d = await mutate(f, d, "attestations", { attestations });
  assert.equal((await f.request(`${base}/approve`, { revision: d.file.revision }, f.cookie)).status, 409);
  for (const invalid of [{ registrationDate: "not-a-date" }, { intendedFilingDate: null }, { businessName: false }, { reportingFrequency: "yearly" }, { unknown: "" }]) assert.equal((await f.request(`${base}/profile`, { revision: d.file.revision, profile: invalid }, f.cookie)).status, 400);
  const old = await f.request(`${base}/export?format=json&approvalId=${approval.id}`, undefined, f.cookie);
  assert.deepEqual(old.bytes, frozen.bytes); assert.equal(JSON.parse(old.body).file.profile.registrationDate, profile.registrationDate);
  const incomplete = await create(f, { businessName: "", gstNumber: " ", periodStart: " ", periodEnd: "", registrationDate: "", intendedFilingDate: "" });
  assert.equal(Object.hasOwn(incomplete.file.profile, "periodStart"), false); assert.equal(Object.hasOwn(incomplete.file.profile, "periodEnd"), false);
  const listed = (await f.request("/api/gst/state", undefined, f.cookie)).body.files;
  const cleared = listed.find(file => file.id === id), created = listed.find(file => file.id === incomplete.file.id);
  assert.equal(cleared.businessName, ""); assert.equal(cleared.periodStart, profile.periodStart); assert.equal(created.businessName, ""); assert.equal(created.periodStart, ""); assert.equal(created.periodEnd, "");
  assert.equal(f.calls.length, 0);
});

test("GST accounts, movements, matches and deletions dispatch to the historical file", async t => {
  const f = await fixture(t); let d = await create(f);
  d = await mutate(f, d, "entries", { entry: source }); const entryId = d.file.entries[0].id;
  d = await mutate(f, d, "accounts", { account: { name: "Synthetic bank", type: "bank", periodStart: "2025-01-01", periodEnd: "2025-12-31", openingCents: 0, closingCents: 10500 } }); const accountId = d.file.accounts[0].id;
  d = await mutate(f, d, "bank-rows", { row: { accountId, date: "2025-08-01", reference: "BANK-1", amountCents: 10500 } }); const rowId = d.file.bankRows[0].id;
  d = await mutate(f, d, "matches", { match: { bankRowId: rowId, allocations: [{ entryId, amountCents: 10500 }] } }); assert.equal(d.file.matches.length, 1);
  d = await mutate(f, d, "adjustments", { adjustment: { kind: "manual", line: "104", amountCents: 1, date: "2025-12-31", reference: "A-1", reason: "Synthetic adjustment", evidenceReference: "Retained calculation", reviewed: true, eligibilityConfirmed: true } });
  d = await mutate(f, d, `adjustments/${d.file.adjustments[0].id}/delete`); assert.equal(d.file.adjustments.length, 0);
  d = await mutate(f, d, `entries/${entryId}/delete`); assert.equal(d.file.matches.length, 0);
  d = await mutate(f, d, `bank-rows/${rowId}/delete`);
  d = await mutate(f, d, `accounts/${accountId}/delete`); assert.equal(d.file.accounts.length, 0);
  assert.equal(f.calls.length, 0);
});

test("GST import is atomic and repeat-safe; only dedicated upload paths receive larger body limits", async t => {
  const f = await fixture(t); let d = await create(f), base = `/api/gst/files/${d.file.id}`;
  const body = { revision: 1, kind: "entries", csv };
  const p = await f.request(base + "/import/preview", body, f.cookie); assert.equal(p.status, 200); assert.equal(p.body.rows.length, 1);
  const committed = await f.request(base + "/import/commit", { ...body, digest: p.body.digest }, f.cookie); assert.equal(committed.status, 200); d = committed.body;
  assert.deepEqual((await f.request(base + "/import/commit", { ...body, digest: p.body.digest }, f.cookie)).body, d);
  const changed = csv.replace("C-1", "C-2"); assert.equal((await f.request(base + "/import/commit", { ...body, csv: changed, digest: sha("entries\0" + changed) }, f.cookie)).status, 409);
  const invalidCsv = changed + "sale,X,C-3,wrong,0,0,1\r\n", invalidBody = { ...body, revision: 2, csv: invalidCsv };
  const invalid = await f.request(base + "/import/preview", invalidBody, f.cookie); assert.equal(invalid.body.errors[0].row, 3);
  assert.equal((await f.request(base + "/import/commit", { ...invalidBody, digest: invalid.body.digest }, f.cookie)).status, 400);
  assert.equal((await f.request(base, undefined, f.cookie)).body.file.entries.length, 1);
  const largeCsv = "description\n" + "a".repeat(70000);
  assert.equal((await f.request(base + "/import/preview", { ...body, revision: 2, csv: largeCsv }, f.cookie)).status, 200);
  assert.equal((await f.request(base + "/profile", { revision: 2, profile: { businessName: "a".repeat(70000) } }, f.cookie)).status, 413);
  assert.equal((await f.request(base + "/import/preview", { ...body, revision: 2, csv: "a".repeat(3 * 1024 * 1024 + 1) }, f.cookie)).status, 413);
  const largePdf = Buffer.alloc(70000, 32); largePdf.write("%PDF-");
  d = await mutate(f, d, "documents", { ...pdf, base64: largePdf.toString("base64") });
  assert.equal((await f.request(base + "/documents", { revision: d.file.revision, ...pdf, base64: Buffer.alloc(4 * 1024 * 1024 + 1).toString("base64") }, f.cookie)).status, 413);
  assert.equal((await f.request(base + "/import/preview", { ...body, revision: d.file.revision, csv: "a".repeat(8 * 1024 * 1024) }, f.cookie)).status, 413);
  assert.equal(f.calls.length, 0);
});

test("GST is unavailable when authentication is disabled", async t => {
  const f = await fixture(t, { authEnabled: false });
  for (const [path, body] of [["/api/gst/state", undefined], ["/api/gst/files", { profile }]]) assert.ok([401, 503].includes((await f.request(path, body)).status));
  assert.equal(f.calls.length, 0);
});
