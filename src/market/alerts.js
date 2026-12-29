import { randomUUID } from "node:crypto";
import { Router } from "express";
import { pool } from "../db.js";
import { asyncRoute } from "../http.js";
import { authenticate } from "../auth/middleware.js";
import { HttpError } from "../auth/errors.js";
import { resolveDistrict } from "../lib/districts.js";
import { registerMessages, t } from "../lib/i18n.js";
import {
  MONEY_PATTERN, rejectUnknownFields, requireBoolean, requireDecimal, requireEnum, requireObject, requireText, requireUuid,
} from "../lib/validation.js";
import { notify, scheduleSmsFlush } from "../notifications/service.js";

registerMessages({
  en: {
    "price_alert.market.title": "{crop}: {price} RWF/kg",
    "price_alert.market.body": "{crop} is {price} RWF/kg at {market} ({district}), {direction} your target of {target}.",
    "price_alert.listing.title": "{crop} at {price} RWF/kg",
    "price_alert.listing.body": "{farmer} in {district} listed {crop} at {price} RWF/kg, below your target of {target}. Open Ihinga to order.",
    "price_alert.above": "at or above",
    "price_alert.below": "at or below",
  },
  rw: {
    "price_alert.market.title": "{crop}: {price} RWF/kg",
    "price_alert.market.body": "{crop} igeze kuri {price} RWF/kg ku isoko rya {market} ({district}), {direction} igiciro wifuzaga cya {target}.",
    "price_alert.listing.title": "{crop} kuri {price} RWF/kg",
    "price_alert.listing.body": "{farmer} wo mu karere ka {district} yashyizeho {crop} kuri {price} RWF/kg, munsi y'igiciro wifuzaga cya {target}. Fungura Ihinga utumize.",
    "price_alert.above": "kingana cyangwa kirenze",
    "price_alert.below": "kingana cyangwa kiri munsi",
  },
});

const MAX_ACTIVE_ALERTS = 20;
/** An alert texts at most once a day, however often the price moves. */
const QUIET_HOURS = 24;

function alert(row) {
  return {
    id: row.id,
    cropName: row.crop_name,
    district: row.district,
    direction: row.direction,
    targetPricePerKgRwf: row.target_price_per_kg_rwf,
    isActive: row.is_active,
    lastTriggeredAt: row.last_triggered_at,
    lastTriggeredPriceRwf: row.last_triggered_price_rwf,
    createdAt: row.created_at,
  };
}

const round = (value) => String(Math.round(Number(value)));

/**
 * Finds alerts the new price satisfies and notifies their owners by SMS.
 * `source` is "market" (official price, both directions) or "listing" (falling prices only).
 */
export async function checkPriceAlerts(db, { source, cropName, district, pricePerKgRwf, marketName, farmerName, listingId, excludeUserId }) {
  const matched = await db.query(
    `UPDATE price_alerts a
     SET last_triggered_at = NOW(), last_triggered_price_rwf = $3
     WHERE a.is_active = TRUE
       AND LOWER(a.crop_name) = LOWER($1)
       AND (a.district IS NULL OR a.district = $2)
       AND (
         (a.direction = 'below' AND $3::numeric <= a.target_price_per_kg_rwf)
         OR (a.direction = 'above' AND $4 = 'market' AND $3::numeric >= a.target_price_per_kg_rwf)
       )
       AND (a.last_triggered_at IS NULL OR a.last_triggered_at < NOW() - make_interval(hours => $5))
       AND ($6::uuid IS NULL OR a.user_id <> $6)
     RETURNING a.id, a.user_id, a.direction, a.target_price_per_kg_rwf`,
    [cropName, district, pricePerKgRwf, source, QUIET_HOURS, excludeUserId ?? null],
  );
  if (matched.rowCount === 0) {
    return 0;
  }
  const users = await db.query("SELECT id, preferred_language FROM users WHERE id = ANY($1::uuid[])", [matched.rows.map((r) => r.user_id)]);
  const languages = new Map(users.rows.map((row) => [row.id, row.preferred_language]));

  await notify(db, matched.rows.map((row) => ({
    userId: row.user_id,
    type: source === "market" ? "price_alert.market" : "price_alert.listing",
    params: {
      crop: cropName,
      price: round(pricePerKgRwf),
      target: round(row.target_price_per_kg_rwf),
      district,
      market: marketName ?? district,
      farmer: farmerName ?? "",
      direction: t(languages.get(row.user_id) ?? "rw", `price_alert.${row.direction}`),
    },
    data: { priceAlertId: row.id, ...(listingId ? { listingId } : {}) },
    sms: true,
  })));
  return matched.rowCount;
}

/** Price per kg of a listing, when it can be worked out from its unit. */
export function listingPricePerKg(listing) {
  if (listing.pricePerUnitRwf === null || listing.pricePerUnitRwf === undefined) return null;
  if (listing.unit.toLowerCase() === "kg") return Number(listing.pricePerUnitRwf);
  if (listing.unitWeightKg && Number(listing.unitWeightKg) > 0) {
    return Number((Number(listing.pricePerUnitRwf) / Number(listing.unitWeightKg)).toFixed(2));
  }
  return null;
}

export async function checkListingAlerts(listing) {
  const pricePerKg = listingPricePerKg(listing);
  if (pricePerKg === null) return;
  const count = await checkPriceAlerts(pool, {
    source: "listing",
    cropName: listing.cropName,
    district: listing.location.district,
    pricePerKgRwf: pricePerKg,
    farmerName: listing.farmer.fullName,
    listingId: listing.id,
    excludeUserId: listing.farmer.id,
  });
  if (count > 0) scheduleSmsFlush();
}

/** Creates an alert after checking the per-user cap. Shared by the API and the SMS command. */
export async function createPriceAlert(db, userId, { cropName, district, direction, target }) {
  const active = await db.query("SELECT COUNT(*)::int AS count FROM price_alerts WHERE user_id = $1 AND is_active", [userId]);
  if (active.rows[0].count >= MAX_ACTIVE_ALERTS) {
    throw new HttpError(409, `You can have up to ${MAX_ACTIVE_ALERTS} active price alerts. Turn one off first.`);
  }
  const result = await db.query(
    `INSERT INTO price_alerts (id, user_id, crop_name, district, direction, target_price_per_kg_rwf)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [randomUUID(), userId, cropName, district, direction, target],
  );
  return alert(result.rows[0]);
}

const router = Router();
router.use(authenticate);

router.get("/", asyncRoute(async (request, response) => {
  const result = await pool.query(
    "SELECT * FROM price_alerts WHERE user_id = $1 ORDER BY is_active DESC, created_at DESC",
    [request.authUser.id],
  );
  response.json({ items: result.rows.map(alert) });
}));

router.post("/", asyncRoute(async (request, response) => {
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["cropName", "district", "direction", "targetPricePerKgRwf"]);
  const values = {
    cropName: requireText(body.cropName, "cropName", { max: 100 }),
    district: body.district === undefined || body.district === null || body.district === "" ? null : await resolveDistrict(pool, body.district),
    direction: requireEnum(body.direction, "direction", ["above", "below"]),
    target: requireDecimal(body.targetPricePerKgRwf, "targetPricePerKgRwf", MONEY_PATTERN),
  };
  response.status(201).json({ alert: await createPriceAlert(pool, request.authUser.id, values) });
}));

router.patch("/:alertId", asyncRoute(async (request, response) => {
  const alertId = requireUuid(request.params.alertId, "alertId");
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["isActive"]);
  const isActive = requireBoolean(body.isActive, "isActive");
  if (isActive) {
    const active = await pool.query(
      "SELECT COUNT(*)::int AS count FROM price_alerts WHERE user_id = $1 AND is_active AND id <> $2",
      [request.authUser.id, alertId],
    );
    if (active.rows[0].count >= MAX_ACTIVE_ALERTS) {
      throw new HttpError(409, `You can have up to ${MAX_ACTIVE_ALERTS} active price alerts. Turn one off first.`);
    }
  }
  const result = await pool.query(
    "UPDATE price_alerts SET is_active = $3 WHERE id = $1 AND user_id = $2 RETURNING *",
    [alertId, request.authUser.id, isActive],
  );
  if (result.rowCount === 0) {
    throw new HttpError(404, "Price alert not found.");
  }
  response.json({ alert: alert(result.rows[0]) });
}));

router.delete("/:alertId", asyncRoute(async (request, response) => {
  const alertId = requireUuid(request.params.alertId, "alertId");
  const result = await pool.query("DELETE FROM price_alerts WHERE id = $1 AND user_id = $2", [alertId, request.authUser.id]);
  if (result.rowCount === 0) {
    throw new HttpError(404, "Price alert not found.");
  }
  response.status(204).end();
}));

export default router;
