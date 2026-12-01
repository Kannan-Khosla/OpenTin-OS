import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createLedger, businessDate, configureBusinessTimezone } from "../server/ledger.mjs";
async function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "minute-book-operations-"));
  const path = join(directory, "book.sqlite");
  const databaseUrl = process.env.MINUTE_BOOK_TEST_DATABASE_URL;
  const namespace = "minute_book_test_" + randomUUID().replaceAll("-", "");
  const options = { dbPath: path, databaseUrl, namespace, seed: false };
  let ledger = await createLedger(options);
  const peers = [];
  t.after(async () => {
    for (const peer of peers) await peer.close();
    if (databaseUrl) await ledger.database.exec(`DROP SCHEMA "${namespace}" CASCADE`);
    await ledger.close();
    rmSync(directory, {
      recursive: true,
      force: true
    });
  });
  return {
    get book() {
      return ledger;
    },
    async openPeer(overrides = {}) {
      const peer = await createLedger({ ...options, ...overrides });
      peers.push(peer);
      return peer;
    },
    async restart() {
      await ledger.close();
      ledger = await createLedger(options);
      return ledger;
    }
  };
}
const expense = (overrides = {}) => ({
  merchant: "Paper supplier",
  category: "Inventory & supplies",
  amountCents: 1000,
  method: "cash",
  date: businessDate(),
  note: "",
  idempotencyKey: randomUUID(),
  ...overrides
});
test("separate app instances serialize stock, idempotency, reversals and drawer ownership", async t => {
  const api = await fixture(t);
  const book = api.book;
  const peer = await api.openPeer();
  await book.database.prepare("INSERT INTO products(id,name,sku,price_cents,stock,category) VALUES('last','Last item','LAST',1000,1,'Supplies')").run();
  const sale = () => ({ items: [{ productId: "last", quantity: 1 }], method: "cash", cashReceivedCents: 1000, idempotencyKey: randomUUID() });
  const competing = await Promise.allSettled([book.sale(sale()), peer.sale(sale())]);
  assert.equal(competing.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(competing.filter(result => result.status === "rejected").length, 1);
  assert.equal((await book.database.prepare("SELECT stock FROM products WHERE id='last'").get()).stock, 0);
  assert.equal((await peer.report()).totals.grossSalesCents, 1000);
  const expenseBody = expense({ amountCents: 500 });
  const saved = await Promise.all([book.expense(expenseBody), peer.expense(expenseBody)]);
  assert.equal(saved[0].transaction.id, saved[1].transaction.id);
  const reverseBody = { reason: "Duplicate receipt", idempotencyKey: randomUUID() };
  const reversed = await Promise.all([book.reverseExpense(saved[0].transaction.id, reverseBody), peer.reverseExpense(saved[0].transaction.id, reverseBody)]);
  assert.equal(reversed[0].transaction.id, reversed[1].transaction.id);
  assert.equal((await book.report()).totals.netExpensesCents, 0);
  assert.equal((await book.history()).total, 3);
  const opening = await Promise.allSettled([book.openCash(open()), peer.openCash(open())]);
  assert.equal(opening.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(opening.filter(result => result.status === "rejected").length, 1);
  const sessionId = (await book.cashState()).active.id;
  const closing = await Promise.allSettled([
    book.closeCash({ sessionId, countedCents: 2000, idempotencyKey: randomUUID() }),
    peer.closeCash({ sessionId, countedCents: 2000, idempotencyKey: randomUUID() }),
  ]);
  assert.equal(closing.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(closing.filter(result => result.status === "rejected").length, 1);
  assert.equal((await peer.cashState()).recent.length, 1);
});
const open = (openingCents = 2000) => ({
  openingCents,
  note: "Counted float",
  idempotencyKey: randomUUID()
});
test("overlapping app startups seed the demo book once with complete projections", async t => {
  const api = await fixture(t);
  const [left, right] = await Promise.all([api.openPeer({ seed: true }), api.openPeer({ seed: true })]);
  const [first, second] = await Promise.all([left.state(), right.data()]);
  assert.equal(first.products.length, 7);
  assert.equal(first.transactions.length, 10);
  assert.deepEqual(first, second);
  assert.equal((await left.history()).total, 10);
  assert.equal((await right.report()).totals.entryCount, 9);
  const delivered = first.outbox.filter(event => event.status === "delivered");
  assert.equal(delivered.length, 2);
  assert.ok(delivered.every(event => first.transactions.find(row => row.id === event.transactionId).syncStatus === "synced"));
});
test("expense reversal is append-only, reasoned, repeat-safe and survives restart", async t => {
  const api = await fixture(t);
  const original = (await api.book.expense(expense())).transaction;
  await assert.rejects(async () => await api.book.reverseExpense(original.id, {
    reason: "  ",
    idempotencyKey: randomUUID()
  }), /reason/i);
  const body = {
    reason: "Entered twice",
    idempotencyKey: randomUUID()
  };
  const reversal = (await api.book.reverseExpense(original.id, body)).transaction;
  assert.equal(reversal.type, "expense_reversal");
  assert.equal(reversal.signedAmountCents, 1000);
  assert.equal((await api.book.transaction(original.id)).amountCents, 1000);
  assert.equal((await api.book.transaction(original.id)).reversedBy, reversal.id);
  assert.equal((await api.book.database.prepare("SELECT COUNT(*) AS n FROM transactions").get()).n, 1);
  assert.equal((await api.book.reverseExpense(original.id, body)).transaction.id, reversal.id);
  await assert.rejects(async () => await api.book.reverseExpense(original.id, {
    ...body,
    reason: "Different"
  }), /different details/);
  await assert.rejects(async () => await api.book.reverseExpense(original.id, {
    reason: "Again",
    idempotencyKey: randomUUID()
  }), /already reversed/);
  const restarted = await api.restart();
  assert.equal((await restarted.reverseExpense(original.id, body)).original.reversedBy, reversal.id);
  assert.equal((await restarted.history({
    type: "expenses"
  })).total, 2);
  assert.equal((await restarted.report()).totals.netExpensesCents, 0);
  assert.equal((await restarted.report()).totals.expenseReversalsCents, 1000);
  assert.equal((await restarted.report()).categories[0].reversalCount, 1);
  await assert.rejects(async () => await restarted.database.prepare("UPDATE book_postings SET amount_cents=2").run(), /cannot be changed/);
  await assert.rejects(async () => await restarted.database.prepare("DELETE FROM book_postings").run(), /cannot be deleted/);
});
test("history, SQL reports and CSV cover more than 1,000 legacy rows and backfill original times", async t => {
  const api = await fixture(t);
  const db = api.book.database;
  const insert = db.prepare("INSERT INTO transactions(id,type,description,amount_cents,method,category,date,created_at,status,sync_status,reference,note) VALUES(?,'expense',?,100,?,'Other',?,'2020-01-03T12:00:00.000Z','completed','not_required','','')");
  await db.transaction(async () => {
    for (let index = 0; index < 1205; index++) await insert.run("legacy_" + index, index === 0 ? "Older special receipt" : "Legacy receipt " + index, index % 2 ? "card" : "cash", index < 1000 ? "2020-01-01" : "2020-01-02");
  });
  const book = await api.restart();
  assert.equal((await book.state()).transactions.length, 1000);
  assert.equal((await book.state()).historyTruncated, true);
  assert.equal((await book.report()).totals.netExpensesCents, 120500);
  assert.equal((await book.report({
    from: "2020-01-02",
    to: "2020-01-02"
  })).totals.entryCount, 205);
  assert.equal((await book.history({
    page: 7,
    pageSize: 200
  })).transactions.length, 5);
  assert.equal((await book.history({
    search: "Older special"
  })).transactions[0].id, "legacy_0");
  assert.equal((await book.transaction("legacy_0")).recordedAt, "2020-01-03T12:00:00.000Z");
  assert.equal((await book.csv()).split("\r\n").length, 1207);
  assert.equal((await book.csv({
    from: "2020-01-02",
    to: "2020-01-02"
  })).split("\r\n").length, 207);
  await book.openCash(open());
  assert.equal((await book.cashState()).active.cashOutCents, 0);
  await book.expense(expense({
    amountCents: 150,
    date: "2019-01-01"
  }));
  assert.equal((await book.cashState()).active.cashOutCents, 150);
});
test("filters are bounded, literal and inclusive; CSV guards formulas in new audit fields", async t => {
  const {
    book
  } = await fixture(t);
  const first = (await book.expense(expense({
    merchant: "=HYPERLINK(test)",
    reference: "@external",
    note: 'Quote "yes"',
    date: "2020-02-29"
  }))).transaction;
  await book.expense(expense({
    merchant: "100%_matched",
    method: "card",
    date: "2020-03-01"
  }));
  await book.reverseExpense(first.id, {
    reason: "=SUM(A1)",
    idempotencyKey: randomUUID()
  });
  assert.equal((await book.history({
    from: "2020-02-29",
    to: "2020-02-29",
    method: "cash",
    status: "completed"
  })).total, 1);
  assert.equal((await book.history({
    search: "%_"
  })).total, 1);
  assert.equal((await book.history({
    search: "' OR 1=1 --"
  })).total, 0);
  assert.equal((await book.history({
    page: "1",
    pageSize: "2"
  })).hasNextPage, true);
  await assert.rejects(async () => await book.history({
    from: "2020-02-30"
  }), /real date/);
  await assert.rejects(async () => await book.history({
    from: "2021-01-01",
    to: "2020-01-01"
  }), /before/);
  await assert.rejects(async () => await book.history({
    page: -1
  }), /Page/);
  await assert.rejects(async () => await book.history({
    pageSize: 201
  }), /Page size/);
  await assert.rejects(async () => await book.history({
    type: "sql"
  }), /type filter/);
  await assert.rejects(async () => await book.report({
    method: "cash"
  }), /unsupported/);
  const csv = await book.csv({
    type: "expenses"
  });
  assert.match(csv, /"'=HYPERLINK\(test\)"/);
  assert.match(csv, /"'@external"/);
  assert.match(csv, /"'=SUM\(A1\)"/);
  assert.match(csv, /Quote ""yes""/);
  assert.equal((await book.csv({
    search: "does not exist"
  })).split("\r\n").length, 2);
  await assert.rejects(async () => await book.transaction("missing"), error => error.status === 404);
});
test("drawer counts recorded cash once, including backdated expenses and reversals, with immutable variance snapshots", async t => {
  const api = await fixture(t);
  const book = api.book;
  await book.expense(expense({
    amountCents: 500
  })); // Already included in the counted opening float.
  const start = open(10000);
  const actor = {
    id: "u-1",
    displayName: "Owner",
    role: "owner"
  };
  const sessionId = (await book.openCash(start, actor)).session.id;
  assert.equal((await book.openCash(start, actor)).session.id, sessionId);
  await assert.rejects(async () => await book.openCash(open()), /already open/);
  const backdated = (await book.expense(expense({
    amountCents: 1200,
    date: "2020-01-01"
  }))).transaction;
  await book.expense(expense({
    amountCents: 999,
    method: "card"
  }));
  await book.reverseExpense(backdated.id, {
    reason: "Duplicate receipt",
    idempotencyKey: randomUUID()
  });
  await book.expense(expense({
    amountCents: 700
  }));
  await book.database.prepare("INSERT INTO products(id,name,sku,price_cents,stock,category) VALUES('p','Paper','P',1250,10,'Supplies')").run();
  const body = {
    items: [{
      productId: "p",
      quantity: 2
    }],
    method: "cash",
    cashReceivedCents: 3000,
    idempotencyKey: randomUUID()
  };
  await book.sale(body);
  await book.sale(body);
  const deposit = {
    sessionId,
    direction: "in",
    amountCents: 500,
    note: "Extra change",
    idempotencyKey: randomUUID()
  };
  await book.moveCash(deposit, actor);
  await book.moveCash(deposit, actor);
  await book.moveCash({
    sessionId: (await book.cashState()).active?.id || "closed-session",
    direction: "out",
    amountCents: 2000,
    note: "Bank deposit",
    idempotencyKey: randomUUID()
  }, actor);
  const current = (await book.cashState()).active;
  assert.equal(current.cashInCents, 3700);
  assert.equal(current.cashOutCents, 1900);
  assert.equal(current.expectedCents, 10300);
  assert.deepEqual(current.movements.map(entry => entry.type), ["opening", "deposit", "withdrawal"]);
  assert.equal(current.openedBy.name, "Owner");
  const closing = {
    sessionId,
    countedCents: 10250,
    note: "Short 50 cents",
    idempotencyKey: randomUUID()
  };
  const closed = (await book.closeCash(closing, actor)).session;
  assert.equal(closed.varianceCents, -50);
  assert.equal((await book.closeCash(closing, actor)).session.id, sessionId);
  await book.expense(expense({
    amountCents: 200
  }));
  const restarted = await api.restart();
  assert.deepEqual((await restarted.cashState()).recent[0], closed);
  assert.equal((await restarted.cashState()).active, null);
  await restarted.openCash(open(10250));
  assert.equal((await restarted.cashState()).active.expectedCents, 10250);
  await assert.rejects(async () => await restarted.closeCash({
    sessionId,
    countedCents: 10000,
    idempotencyKey: randomUUID()
  }), /session changed/);
  await assert.rejects(async () => await restarted.moveCash({
    sessionId,
    direction: "out",
    amountCents: 100,
    note: "Old open dialog",
    idempotencyKey: randomUUID()
  }), /session changed/);
  assert.equal((await restarted.closeCash(closing, actor)).session.id, sessionId); // A retry remains bound to the old, already closed drawer.
  assert.equal((await restarted.cashState()).active.expectedCents, 10250);
  assert.equal((await restarted.report()).totals.entryCount, 7); // Opening/deposit/withdrawal never count as revenue or expenses.
});
test("drawer rejects invalid movements, key reuse, unresolved cash and negative expected cash", async t => {
  const {
    book
  } = await fixture(t);
  await assert.rejects(async () => await book.openCash({
    openingCents: -1,
    idempotencyKey: randomUUID()
  }), /Opening amount/);
  await assert.rejects(async () => await book.moveCash({
    sessionId: (await book.cashState()).active?.id || "closed-session",
    direction: "in",
    amountCents: 1,
    note: "Change",
    idempotencyKey: randomUUID()
  }), /session changed or closed/);
  await book.openCash(open(100));
  await assert.rejects(async () => await book.moveCash({
    sessionId: (await book.cashState()).active?.id || "closed-session",
    direction: "out",
    amountCents: 101,
    note: "Bank",
    idempotencyKey: randomUUID()
  }), /exceeds/);
  await assert.rejects(async () => await book.moveCash({
    sessionId: (await book.cashState()).active?.id || "closed-session",
    direction: "in",
    amountCents: 10,
    note: "",
    idempotencyKey: randomUUID()
  }), /reason/);
  const movement = {
    sessionId: (await book.cashState()).active.id,
    direction: "in",
    amountCents: 10,
    note: "Change",
    idempotencyKey: randomUUID()
  };
  await book.moveCash(movement);
  await assert.rejects(async () => await book.moveCash({
    ...movement,
    amountCents: 20
  }), /different details/);
  await book.database.prepare("INSERT INTO transactions(id,type,description,amount_cents,method,category,date,created_at,status,sync_status) VALUES('uncertain','sale','Unknown cash',1,'cash','Product sales',?,?,'pending','not_required')").run(businessDate(), new Date().toISOString());
  assert.match((await book.cashState()).active.closeBlockedReason, /unresolved/);
  await assert.rejects(async () => await book.closeCash({
    sessionId: (await book.cashState()).active.id,
    countedCents: 110,
    idempotencyKey: randomUUID()
  }), /unresolved/);
  await book.database.prepare("UPDATE transactions SET status='cancelled' WHERE id='uncertain'").run();
  await book.expense(expense({
    amountCents: 200
  }));
  await assert.rejects(async () => await book.closeCash({
    sessionId: (await book.cashState()).active.id,
    countedCents: 0,
    idempotencyKey: randomUUID()
  }), /exceeds|exceed/);
  await book.moveCash({
    sessionId: (await book.cashState()).active?.id || "closed-session",
    direction: "in",
    amountCents: 100,
    note: "Float replenishment",
    idempotencyKey: randomUUID()
  });
  assert.equal((await book.cashState()).active.closeBlockedReason, "");
  assert.equal((await book.closeCash({
    sessionId: (await book.cashState()).active.id,
    countedCents: 10,
    idempotencyKey: randomUUID()
  })).session.varianceCents, 0);
});
test("business timezone applies consistently to new dates and rejects invalid zones", () => {
  const instant = new Date("2020-01-01T01:00:00.000Z");
  try {
    configureBusinessTimezone("America/Edmonton");
    assert.equal(businessDate(instant), "2019-12-31");
    configureBusinessTimezone("Asia/Tokyo");
    assert.equal(businessDate(instant), "2020-01-01");
    assert.throws(() => configureBusinessTimezone("not/a/timezone"), /timezone/);
    assert.equal(businessDate(instant), "2020-01-01");
  } finally {
    configureBusinessTimezone("America/Edmonton");
  }
});
