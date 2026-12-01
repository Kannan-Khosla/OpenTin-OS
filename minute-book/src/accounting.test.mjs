import assert from "node:assert/strict";
import test from "node:test";
import { decimalAmount, exactCents, reportRows, safeQuickBooksConnectUrl } from "./accounting.js";

test("accounting money uses exact integer cents and rejects rounding guesses", () => {
  assert.equal(exactCents("12.10"), 1210);
  assert.equal(exactCents("0.01"), 1);
  assert.equal(exactCents(" 0 "), 0);
  assert.equal(decimalAmount(1210), "12.10");
  assert.equal(decimalAmount(null), "");
  for (const value of ["", "-1", "1.005", "1e2", "Infinity", "1,000.00", "9999999999999"]) assert.throws(() => exactCents(value));
});

test("report renderer preserves section, detail and summary ordering without markup", () => {
  const report = { Rows: { Row: [{ Header: { ColData: [{ value: "Income" }] }, Rows: { Row: [{ ColData: [{ value: "<script>" }, { value: "12.10" }] }] }, Summary: { ColData: [{ value: "Total" }, { value: "12.10" }] } }] } };
  assert.deepEqual(reportRows(report).rows, [
    { kind: "heading", depth: 0, cells: ["Income"] },
    { kind: "data", depth: 1, cells: ["<script>", "12.10"] },
    { kind: "summary", depth: 0, cells: ["Total", "12.10"] },
  ]);
  assert.deepEqual(reportRows(null), { rows: [], columns: [], truncated: false, error: "" });
});

test("OAuth navigation accepts only the fixed Intuit authorization endpoint", () => {
  assert.equal(safeQuickBooksConnectUrl("https://appcenter.intuit.com/connect/oauth2?state=test"), "https://appcenter.intuit.com/connect/oauth2?state=test");
  for (const url of ["javascript:alert(1)", "/#accounting", "https://appcenter.intuit.com.evil.test/connect/oauth2", "https://secret@appcenter.intuit.com/connect/oauth2", "http://appcenter.intuit.com/connect/oauth2", "https://appcenter.intuit.com/other"]) assert.equal(safeQuickBooksConnectUrl(url), null);
});


test("report row and nesting limits are explicit, including exact-limit completeness", () => {
  const row = { ColData: [{ value: "Account" }, { value: "1.00" }] };
  const exact = reportRows({ Rows: { Row: Array.from({ length: 1000 }, () => row) } });
  assert.equal(exact.rows.length, 1000); assert.equal(exact.truncated, false);
  const capped = reportRows({ Rows: { Row: Array.from({ length: 1001 }, () => row) } });
  assert.equal(capped.rows.length, 1000); assert.equal(capped.truncated, true);
  let nested = { Row: [row] };
  for (let index = 0; index < 10; index += 1) nested = { Row: [{ Header: { ColData: [{ value: "Section" }] }, Rows: nested }] };
  const deep = reportRows({ Rows: nested });
  assert.equal(deep.truncated, true); assert.equal(deep.error, "");
});

test("malformed provider report shapes fail safely instead of rendering partial financial data", () => {
  for (const report of [
    { Rows: { Row: {} } }, { Rows: [] }, { Rows: { Row: [null] } },
    { Rows: { Row: [{ ColData: {} }] } }, { Rows: { Row: [{ ColData: [null] }] } },
    { Rows: { Row: [{ ColData: [{ value: {} }] }] } },
    { Rows: { Row: [{ Header: [], Rows: { Row: [] } }] } },
    { Rows: { Row: [{ Rows: { Row: true } }] } },
    { Columns: { Column: {} } }, { Header: { ReportName: {} } },
  ]) {
    const result = reportRows(report);
    assert.match(result.error, /unreadable report/);
    assert.deepEqual(result.rows, []);
  }
});

test("provider report statuses retain partial results and distinguish unfinished reports", () => {
  const rows = { Row: [{ ColData: [{ value: "Verified amount" }, { value: "9.00" }] }] };
  const partial = reportRows({ status: "partial", partial: true, message: "Provider limited the result.", Rows: rows });
  assert.equal(partial.status, "partial");
  assert.equal(partial.truncated, true);
  assert.equal(partial.rows.length, 1);
  for (const status of ["pending", "unavailable"]) {
    const result = reportRows({ status, partial: true, message: "Try the provider later.", Rows: rows });
    assert.equal(result.status, status);
    assert.deepEqual(result.rows, []);
  }
  assert.equal(reportRows({ status: "complete", partial: true, Rows: rows }).truncated, true);
  assert.doesNotMatch(reportRows({ Rows: [] }).error, /QuickBooks|Intuit/);
});

test("provider links allow exact secure origins and sandbox literal loopback only", async () => {
  const { safeAccountingExternalUrl } = await import("./accounting.js");
  assert.equal(safeAccountingExternalUrl("https://books.example.test", "production"), "https://books.example.test/");
  assert.equal(safeAccountingExternalUrl("http://127.0.0.1:8787", "sandbox"), "http://127.0.0.1:8787/");
  assert.equal(safeAccountingExternalUrl("http://[::1]:8787", "sandbox"), "http://[::1]:8787/");
  for (const value of ["javascript:alert(1)", "//books.example.test", "https://user:secret@books.example.test", "https://books.example.test/path", "https://books.example.test?secret=x", "https://books.example.test/#part", "http://localhost:8787", "http://127.1:8787", "http://2130706433", "https://books.example.test\\@evil.test"]) assert.equal(safeAccountingExternalUrl(value, "sandbox"), null, value);
  assert.equal(safeAccountingExternalUrl("http://127.0.0.1:8787", "production"), null);
});

test("report status metadata fails safely when malformed", () => {
  for (const report of [{ status: "pending", message: {} }, { status: "unavailable", message: [] }, { partial: "yes" }, { status: "unknown" }]) {
    assert.match(reportRows(report).error, /unreadable report/);
  }
});
