import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createApp } from "../server/index.mjs";
import { fixtureDatabase } from "./fixture-database.mjs";

// Exercise the production request handler without opening a socket. A streamed
// body lets the test revoke access at the exact authorization/side-effect boundary.
function startRequest(app, path, {
  cookie,
  post = false
} = {}) {
  const request = new PassThrough();
  request.socket = {
    localPort: 4318
  };
  request.method = post ? "POST" : "GET";
  request.url = path;
  request.headers = {
    host: "127.0.0.1:4318",
    ...(cookie ? {
      cookie
    } : {}),
    ...(post ? {
      "content-type": "application/json",
      "x-minute-book": "1"
    } : {})
  };
  const headers = new Map();
  let resolveResponse;
  const result = new Promise(resolve => {
    resolveResponse = resolve;
  });
  const response = {
    headersSent: false,
    setHeader(name, value) {
      headers.set(name.toLowerCase(), value);
    },
    writeHead(status) {
      this.status = status;
      this.headersSent = true;
    },
    end(body) {
      resolveResponse({
        status: this.status,
        body: body ? JSON.parse(String(body)) : null,
        cookie: headers.get("set-cookie")?.split(";")[0]
      });
    }
  };
  app.server.emit("request", request, response);
  return {
    request,
    result
  };
}
test("revoking staff while an expense body is streaming prevents the ledger write", {
  timeout: 10000
}, async t => {
  const directory = mkdtempSync(join(tmpdir(), "opentin-revocation-race-"));
  const database = fixtureDatabase();
  const app = await createApp({
    dbPath: join(directory, "minute-book.sqlite"),
    storeDbPath: join(directory, "store.sqlite"),
    authDbPath: join(directory, "accounts.sqlite"),
    settingsPath: join(directory, "woocommerce.json"),
    seed: false,
    ...database.options,
    publicOrigin: "",
    setupToken: "Synthetic isolated setup token for this test"
  });
  t.after(async () => {
    try {
      await app.close().catch(error => {
        if (error.code !== "ERR_SERVER_NOT_RUNNING") throw error;
      });
    } finally {
      await database.cleanup();
      rmSync(directory, {
        recursive: true,
        force: true
      });
    }
  });
  async function call(path, body, cookie) {
    const pending = startRequest(app, path, {
      cookie,
      post: body !== undefined
    });
    pending.request.end(body === undefined ? undefined : JSON.stringify(body));
    return pending.result;
  }
  const owner = await call("/api/auth/setup", {
    username: "owner",
    displayName: "Owner",
    password: "Owner synthetic test passphrase 2030",
    setupToken: "Synthetic isolated setup token for this test"
  });
  assert.equal(owner.status, 200);
  const member = await call("/api/team", {
    username: "staff",
    displayName: "Staff",
    role: "staff",
    password: "Staff synthetic test passphrase 2030"
  }, owner.cookie);
  assert.equal(member.status, 201);
  const staff = await call("/api/auth/login", {
    username: "staff",
    password: "Staff synthetic test passphrase 2030"
  });
  assert.equal(staff.status, 200);
  const initial = await call("/api/state", undefined, staff.cookie);
  assert.equal(initial.status, 200);
  const body = JSON.stringify({
    merchant: "Revoked request must not save",
    category: "Other",
    amountCents: 100,
    method: "cash",
    date: initial.body.businessDate,
    note: "Synthetic streaming-body regression",
    idempotencyKey: randomUUID()
  });
  const pending = startRequest(app, "/api/expenses", {
    cookie: staff.cookie,
    post: true
  });
  // The handler has authenticated the staff session and is waiting for readBody.
  for (let attempt = 0; pending.request.listenerCount("data") === 0 && attempt < 100; attempt++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(pending.request.listenerCount("data") > 0);
  pending.request.write(body.slice(0, 20));
  const disabled = await call(`/api/team/${member.body.user.id}`, {
    disabled: true
  }, owner.cookie);
  assert.equal(disabled.status, 200);
  pending.request.end(body.slice(20));
  assert.equal((await pending.result).status, 401);
  const history = await call("/api/history", undefined, owner.cookie);
  assert.equal(history.status, 200);
  assert.equal(history.body.total, 0, "revoked request must not commit before its 401 response");
  assert.deepEqual(history.body.transactions, []);
  const audit = await call("/api/audit", undefined, owner.cookie);
  assert.equal(audit.status, 200);
  assert.equal(audit.body.events.some(event => event.action === "expense.create"), false);
});
