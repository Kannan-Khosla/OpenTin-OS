import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fixtureDatabase } from "./fixture-database.mjs";

test("allowlisted Heroku release includes the native GST runtime and public CRA assets", async t => {
  const scratch = await mkdtemp(join(tmpdir(), "opentin-heroku-runtime-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const result = spawnSync(process.env.OPENTIN_GST_PYTHON || "python3", [
    fileURLToPath(new URL("../scripts/stage-heroku-release.py", import.meta.url))
  ], { encoding: "utf8", env: { ...process.env, TMPDIR: scratch } });
  assert.equal(result.status, 0, result.stderr);
  const release = result.stdout.trim();
  assert.equal(dirname(release), scratch);
  const read = path => readFile(join(release, path));
  const aptfile = await read("Aptfile").catch(() => null);
  assert.ok(aptfile, "staged release must contain Aptfile for native OCR/PDF tools");
  assert.deepEqual(aptfile.toString().trim().split(/\r?\n/), [
    "tesseract-ocr", "tesseract-ocr-eng", "poppler-utils", "libvips-tools"
  ]);
  const requirements = (await read("requirements.txt")).toString();
  assert.match(requirements, /^-r inventory\/backend\/requirements\.txt$/m);
  assert.match(requirements, /^-r server\/gst-intake-requirements\.txt$/m);
  assert.deepEqual((await read("server/gst-intake-requirements.txt")).toString().trim().split(/\r?\n/), [
    "pypdf==6.21.3", "openpyxl==3.1.5", "Pillow==13.0.0"
  ]);
  assert.match((await read("inventory/backend/requirements.txt")).toString(), /^reportlab==4\.4\.9$/m);
  const manifest = JSON.parse(await read("server/forms/cra-gst-working-copy.json"));
  const template = await read("server/forms/cra-gst-working-copy.pdf");
  assert.equal(template.length, manifest.bytes);
  assert.equal(createHash("sha256").update(template).digest("hex"), manifest.sha256);
  for (const path of [".git", ".env", "data", "inventory/backend/.env", "inventory/backend/data"]) {
    await assert.rejects(access(join(release, path)), { code: "ENOENT" }, path);
  }
});

const databaseUrl = process.env.MINUTE_BOOK_TEST_DATABASE_URL;
test("Heroku release and PORT runtime persist private records across a process restart", {
  skip: !databaseUrl,
  timeout: 20000
}, async t => {
  const database = fixtureDatabase();
  const probe = createServer();
  await new Promise(resolve => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const origin = "https://minute-book-fixture.example";
  const setupToken = "Synthetic Heroku setup token for this fixture only";
  const env = {
    ...process.env,
    DATABASE_URL: databaseUrl,
    MINUTE_BOOK_NAMESPACE: database.options.namespacePrefix,
    MINUTE_BOOK_SETTINGS_KEY: database.options.settingsKey,
    MINUTE_BOOK_SETUP_TOKEN: setupToken,
    MINUTE_BOOK_PUBLIC_ORIGIN: origin,
    DYNO: "web.fixture",
    PORT: String(port),
    NODE_ENV: "production"
  };
  let running;
  async function stop() {
    if (!running || running.exitCode !== null) return;
    const child = running;
    const ended = new Promise((resolve, reject) => {
      child.once("exit", code => code === 0 ? resolve() : reject(new Error(`Fixture server exited ${code}`)));
    });
    child.kill("SIGTERM");
    await ended;
  }
  t.after(async () => {
    await stop();
    await database.cleanup();
  });
  async function migration() {
    const child = spawn(process.execPath, ["scripts/migrate-database.mjs"], {
      env,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", value => {
      output += value;
    });
    const code = await new Promise(resolve => child.once("exit", resolve));
    assert.equal(code, 0, output);
    assert.ok(!output.includes(databaseUrl));
    assert.ok(!output.includes(setupToken));
  }
  async function start() {
    running = spawn(process.execPath, ["server/index.mjs"], {
      env,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let output = "";
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Fixture server did not listen")), 7000);
      running.stdout.on("data", value => {
        output += value;
        if (output.includes("Minute Book:")) {
          clearTimeout(timeout);
          resolve();
        }
      });
      running.stderr.on("data", () => {});
      running.once("error", error => {
        clearTimeout(timeout);
        reject(error);
      });
      running.once("exit", code => {
        clearTimeout(timeout);
        reject(new Error(`Fixture server exited ${code}`));
      });
    });
  }
  async function request(path, {
    body,
    cookie,
    secure = true,
    withOrigin = true
  } = {}) {
    return fetch(`http://127.0.0.1:${port}${path}`, {
      method: body ? "POST" : "GET",
      redirect: "manual",
      headers: {
        Host: new URL(origin).host,
        "X-Forwarded-Proto": secure ? "https" : "http",
        ...(cookie ? {
          Cookie: cookie
        } : {}),
        ...(body ? {
          "Content-Type": "application/json",
          "X-Minute-Book": "1",
          ...(withOrigin ? {
            Origin: origin
          } : {})
        } : {})
      },
      ...(body ? {
        body: JSON.stringify(body)
      } : {})
    });
  }
  await migration();
  await migration();
  await start();
  const redirect = await request("/?install=1", {
    secure: false
  });
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.get("location"), `${origin}/?install=1`);
  assert.equal((await request("/")).status, 200);
  assert.equal((await request("/api/state")).status, 401);
  assert.equal((await request("/data/accounts.sqlite")).status, 404);
  const owner = {
    username: "fixture",
    displayName: "Fixture owner",
    password: "A local process fixture password 2030",
    setupToken
  };
  assert.equal((await request("/api/auth/setup", {
    body: owner,
    withOrigin: false
  })).status, 403);
  const setup = await request("/api/auth/setup", {
    body: owner
  });
  assert.equal(setup.status, 200);
  const cookie = setup.headers.get("set-cookie").split(";")[0];
  assert.match(setup.headers.get("set-cookie"), /Secure/);
  const state = await (await request("/api/state?workspace=store", {
    cookie
  })).json();
  assert.equal(state.transactions.length, 0);
  const body = {
    merchant: "Restart fixture",
    category: "Other",
    amountCents: 199,
    method: "cash",
    date: state.businessDate,
    idempotencyKey: randomUUID()
  };
  const saved = await (await request("/api/expenses?workspace=store", {
    cookie,
    body
  })).json();
  assert.equal(saved.transaction.amountCents, 199);
  await stop();
  await migration();
  await start();
  const after = await (await request("/api/state?workspace=store", {
    cookie
  })).json();
  assert.equal(after.transactions[0].id, saved.transaction.id);
  const repeated = await (await request("/api/expenses?workspace=store", {
    cookie,
    body
  })).json();
  assert.equal(repeated.transaction.id, saved.transaction.id);
  assert.equal((await (await request("/api/history?workspace=store", {
    cookie
  })).json()).total, 1);
  const connection = await (await request("/api/woocommerce/settings", {
    cookie
  })).json();
  assert.equal(connection.configured, false);
});
