import test from "node:test";
import assert from "node:assert/strict";
import { checkoutItems } from "./checkoutItems.js";

test("location-based checkout sends explicit location IDs without inventing a bucket", () => {
  const lines = [{ id: 7, name: "Tin", quantity: 2, selectionMode: "location", locations: [{ id: "12", available: 3 }] }];
  assert.deepEqual(checkoutItems(lines, { store: true, locations: { 7: "12" } }), [{ productId: 7, quantity: 2, locationId: "12" }]);
  assert.throws(() => checkoutItems(lines, { store: true, bucket: "real" }), /Choose the stock location/);
  assert.throws(() => checkoutItems(lines, { store: true, locations: { 7: "elsewhere" } }), /Choose the stock location/);
  assert.throws(() => checkoutItems([{ ...lines[0], quantity: 4 }], { store: true, locations: { 7: "12" } }), /not have enough/);
});

test("legacy bucket checkout and local samples keep their original contracts", () => {
  const lines = [{ id: 4, name: "Tin", quantity: 1 }];
  assert.deepEqual(checkoutItems(lines, { store: true, bucket: "fake" }), [{ productId: 4, quantity: 1, bucket: "fake" }]);
  assert.deepEqual(checkoutItems(lines, { store: false }), [{ productId: 4, quantity: 1 }]);
  assert.throws(() => checkoutItems(lines, { store: true, bucket: "warehouse" }), /Choose the stock bucket/);
});
