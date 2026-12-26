import assert from "node:assert/strict";
import test from "node:test";
import { applyPercentDeduction, splitProportionally } from "../src/lib/money.js";

test("proportional split always adds up to the total in whole francs", () => {
  assert.deepEqual(splitProportionally(10000, [1, 1, 1]), [3334, 3333, 3333]);
  assert.deepEqual(splitProportionally(7001, [100, 300]), [1750, 5251]);
  assert.deepEqual(splitProportionally(5, [0, 0]), [3, 2]);
  assert.deepEqual(splitProportionally(0, [1, 2]), [0, 0]);

  const parts = splitProportionally(123457, ["12.5", "40.25", "7"]);
  assert.equal(parts.reduce((sum, part) => sum + part, 0), 123457);
});

test("percentage deductions round to whole francs", () => {
  assert.deepEqual(applyPercentDeduction(10000, 0), { net: 10000, fee: 0 });
  assert.deepEqual(applyPercentDeduction(10001, 2.5), { net: 9751, fee: 250 });
});
