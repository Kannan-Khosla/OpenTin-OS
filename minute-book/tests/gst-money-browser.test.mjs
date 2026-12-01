import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import * as shared from "../server/gst-money.mjs";
import * as calculations from "../server/gst-calculations.mjs";

test("calculation callers share the exact browser-safe money implementation", () => {
  assert.equal(calculations.parseGstMoney, shared.parseGstMoney);
  assert.equal(calculations.formatGstMoney, shared.formatGstMoney);
  for (const value of [
    0,
    1,
    -1,
    1050,
    -4250,
    Number.MAX_SAFE_INTEGER,
    Number.MIN_SAFE_INTEGER,
  ])
    assert.equal(
      shared.parseGstMoney(shared.formatGstMoney(value), { signed: true }),
      value,
    );
  for (const value of [
    "",
    " 1",
    "1 ",
    "USD 1",
    "1.001",
    "1e2",
    "1,000",
    "90071992547409.92",
  ])
    assert.throws(
      () => shared.parseGstMoney(value),
      (error) => error.code === "GST_VALIDATION",
    );
  assert.throws(
    () => shared.parseGstMoney("1", { signed: "true" }),
    /signed must be boolean/,
  );
  assert.throws(() => shared.formatGstMoney(1.5), /safe integer cents/);
});

test("GST frontend helpers bundle for a browser without Node server dependencies", async () => {
  const result = await build({
    configFile: false,
    root: fileURLToPath(new URL("..", import.meta.url)),
    logLevel: "silent",
    build: {
      write: false,
      minify: false,
      lib: { entry: "src/gst.js", formats: ["es"], fileName: "gst-browser" },
    },
  });
  const chunks = [result]
    .flat()
    .flatMap((bundle) => bundle.output)
    .filter((item) => item.type === "chunk");
  assert.equal(chunks.length, 1);
  assert.doesNotMatch(
    chunks[0].code,
    /__vite-browser-external|node:crypto|randomUUID/,
  );
  const browser = await import(
    `data:text/javascript;base64,${Buffer.from(chunks[0].code).toString("base64")}`
  );
  assert.equal(
    browser.parseGstMoney("90071992547409.91"),
    Number.MAX_SAFE_INTEGER,
  );
  assert.equal(browser.formatGstMoney(-4250), "-42.50");
  assert.throws(() => browser.parseGstMoney("1.001"));
});
