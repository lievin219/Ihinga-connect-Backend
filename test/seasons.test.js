import assert from "node:assert/strict";
import test from "node:test";
import { compareSeasons, previousSeason, seasonOf, seasonRange } from "../src/farmers/seasons.js";

test("dates map to Rwanda's A, B and C seasons", () => {
  assert.equal(seasonOf("2026-09-15"), "2026A");
  assert.equal(seasonOf("2027-02-10"), "2026A");
  assert.equal(seasonOf("2027-03-01"), "2027B");
  assert.equal(seasonOf("2027-07-20"), "2027C");
});

test("seasons have ranges and run B, C, A within a year", () => {
  assert.deepEqual(seasonRange("2026A"), { from: "2026-09-01", to: "2027-02-28" });
  assert.deepEqual(seasonRange("2028A"), { from: "2028-09-01", to: "2029-02-28" });
  assert.deepEqual(seasonRange("2027B"), { from: "2027-03-01", to: "2027-06-30" });
  assert.equal(seasonRange("2027D"), null);

  assert.deepEqual(["2027B", "2026A", "2026C", "2026B"].sort(compareSeasons), ["2026B", "2026C", "2026A", "2027B"]);
  assert.equal(previousSeason("2026A"), "2026C");
  assert.equal(previousSeason("2027B"), "2026A");
  assert.equal(previousSeason("2027C"), "2027B");
});
