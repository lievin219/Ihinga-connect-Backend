import assert from "node:assert/strict";
import test from "node:test";
import { HttpError } from "../src/auth/errors.js";
import { estimateRoadDistanceKm } from "../src/lib/districts.js";
import {
  parsePagination,
  rejectUnknownFields,
  requireDate,
  requireDecimal,
  requireEnum,
  requireInteger,
  requireUuid,
} from "../src/lib/validation.js";

test("shared validators accept good input and reject bad input", () => {
  assert.equal(requireDate("2026-11-15", "date"), "2026-11-15");
  assert.throws(() => requireDate("2026-02-30", "date"), HttpError);
  assert.equal(requireDecimal("12.5", "qty"), "12.5");
  assert.throws(() => requireDecimal(0, "qty"), HttpError);
  assert.equal(requireDecimal(0, "fee", undefined, { allowZero: true }), "0");
  assert.equal(requireInteger("5", "score", { min: 1, max: 5 }), 5);
  assert.throws(() => requireInteger(6, "score", { min: 1, max: 5 }), HttpError);
  assert.equal(requireEnum("kg", "unit", ["kg", "bag"]), "kg");
  assert.throws(() => requireEnum("ton", "unit", ["kg", "bag"]), HttpError);
  assert.equal(requireUuid("8F30B602-59C4-48E1-A07B-C0758B585CD8"), "8f30b602-59c4-48e1-a07b-c0758b585cd8");
  assert.throws(() => rejectUnknownFields({ a: 1, b: 2 }, ["a"]), HttpError);
  assert.deepEqual(parsePagination({}), { limit: 20, offset: 0 });
});

test("road distance estimate is plausible for Musanze to Kigali", () => {
  const km = estimateRoadDistanceKm(
    { latitude: -1.5, longitude: 29.63 },
    { latitude: -1.96, longitude: 30.04 },
  );
  assert.ok(km > 60 && km < 120, `unexpected distance ${km}`);
});
