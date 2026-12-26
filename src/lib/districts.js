import { HttpError } from "../auth/errors.js";

// Resolves a district name case-insensitively to its canonical spelling.
export async function resolveDistrict(db, value, field = "district") {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new HttpError(400, `${field} must be a Rwandan district name.`);
  }

  const result = await db.query(
    "SELECT name FROM districts WHERE LOWER(name) = LOWER($1)",
    [value.trim()],
  );
  if (result.rowCount === 0) {
    throw new HttpError(400, `${field} must be one of Rwanda's 30 districts.`);
  }

  return result.rows[0].name;
}

// Great-circle distance multiplied by a road factor, rounded to 0.1 km.
export function estimateRoadDistanceKm(from, to, roadFactor = 1.3) {
  const toRadians = (degrees) => (degrees * Math.PI) / 180;
  const earthRadiusKm = 6371;
  const dLat = toRadians(to.latitude - from.latitude);
  const dLng = toRadians(to.longitude - from.longitude);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(toRadians(from.latitude)) * Math.cos(toRadians(to.latitude)) * Math.sin(dLng / 2) ** 2;
  const straightLine = 2 * earthRadiusKm * Math.asin(Math.sqrt(a));
  return Math.round(straightLine * roadFactor * 10) / 10;
}
