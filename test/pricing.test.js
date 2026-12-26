import assert from "node:assert/strict";
import test from "node:test";
import { goodsAmount, quoteTransport, shareTransport } from "../src/orders/pricing.js";

const rates = { baseFeeRwf: 5000, perKmRwf: 400, perTonneKmRwf: 150 };

test("transport quote grows with distance and weight", () => {
  assert.equal(quoteTransport({ distanceKm: 0, weightKg: 0 }, rates), 5000);
  assert.equal(quoteTransport({ distanceKm: 100, weightKg: 0 }, rates), 45000);
  assert.equal(quoteTransport({ distanceKm: 100, weightKg: 2000 }, rates), 75000);
});

test("transport is shared by weight and goods are priced per unit", () => {
  assert.deepEqual(shareTransport(75000, [500, 1500]), [18750, 56250]);
  assert.equal(goodsAmount("2.5", "1200.50"), 3001);
});
