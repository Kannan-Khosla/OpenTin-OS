import test from "node:test";
import assert from "node:assert/strict";
import { canManageCounterSale, transactionChannel } from "./transactionDisplay.js";

test("website events cannot use counter-sale payment and fulfilment controls", () => {
  for (const type of ["sale", "refund"]) assert.equal(canManageCounterSale({ source: "woocommerce", channel: "website", type, status: "completed", paymentVerified: true }), false);
  assert.equal(canManageCounterSale({ source: "woocommerce", type: "sale" }), true);
  assert.equal(canManageCounterSale({ source: "woocommerce", type: "refund" }), false);
  assert.equal(transactionChannel({ source: "woocommerce", channel: "website" }), "Website");
});
