import { test } from "node:test";
import assert from "node:assert/strict";
import { cents, inPeriod, totals } from "../src/ledger.js";

test("money and period totals exclude unsettled payments and noncash tenders from cash movement", () => {
  assert.equal(cents("19.99"), 1999);
  assert.ok(Number.isNaN(cents("19.999")));
  assert.ok(Number.isNaN(cents("-4")));
  const records = [
    { type: "sale", status: "completed", amountCents: 1999, method: "cash" },
    { type: "expense", status: "completed", amountCents: 499, method: "cash" },
    {
      type: "sale",
      status: "completed",
      amountCents: 3000,
      method: "etransfer",
    },
    { type: "sale", status: "pending", amountCents: 5000, method: "card" },
  ];
  assert.deepEqual(totals(records), { sales: 4999, expenses: 499, cash: 1500 });
  assert.equal(inPeriod({ date: "2026-09-30" }, "week", "2026-10-06"), true);
  assert.equal(inPeriod({ date: "2026-09-29" }, "week", "2026-10-06"), false);
  assert.equal(inPeriod({ date: "2026-11-01" }, "month", "2026-10-06"), false);
});
