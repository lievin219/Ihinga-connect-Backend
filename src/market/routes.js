import { randomUUID } from "node:crypto";
import { Router } from "express";
import { pool } from "../db.js";
import { asyncRoute } from "../http.js";
import { authenticate, requireRole } from "../auth/middleware.js";
import { HttpError } from "../auth/errors.js";
import { resolveDistrict } from "../lib/districts.js";
import { scheduleSmsFlush } from "../notifications/service.js";
import alertsRouter, { checkPriceAlerts } from "./alerts.js";
import {
  MONEY_PATTERN,
  optionalDate,
  optionalDecimal,
  optionalText,
  parsePagination,
  rejectUnknownFields,
  requireDate,
  requireDecimal,
  requireObject,
  requireText,
  requireUuid,
} from "../lib/validation.js";

const router = Router();
const PRICE_RECORDERS = ["admin", "government", "government_agent"];

router.use("/alerts", alertsRouter);

function optionalQueryText(value, field) {
  if (value === undefined || value === "") {
    return null;
  }

  return requireText(value, field, { max: 100 });
}

router.get("/prices", asyncRoute(async (request, response) => {
  const crop = optionalQueryText(request.query.crop, "crop");
  const district = request.query.district ? await resolveDistrict(pool, request.query.district) : null;

  const official = await pool.query(
    `SELECT DISTINCT ON (LOWER(crop_name), district, COALESCE(market_name, ''))
       id, crop_name, district, market_name, price_per_kg_rwf,
       TO_CHAR(observed_on, 'YYYY-MM-DD') AS observed_on, source
     FROM market_prices
     WHERE observed_on >= CURRENT_DATE - 60
       AND ($1::text IS NULL OR crop_name ILIKE $1)
       AND ($2::text IS NULL OR district = $2)
     ORDER BY LOWER(crop_name), district, COALESCE(market_name, ''), observed_on DESC, created_at DESC`,
    [crop, district],
  );

  const listings = await pool.query(
    `SELECT INITCAP(LOWER(c.crop_name)) AS crop_name,
            COUNT(*)::int AS listing_count,
            ROUND(SUM(c.quantity_available * c.unit_weight_kg), 3) AS total_kg,
            ROUND(MIN(c.price_per_unit_rwf / c.unit_weight_kg), 2) AS min_price_per_kg_rwf,
            ROUND(AVG(c.price_per_unit_rwf / c.unit_weight_kg), 2) AS avg_price_per_kg_rwf,
            ROUND(MAX(c.price_per_unit_rwf / c.unit_weight_kg), 2) AS max_price_per_kg_rwf
     FROM crop_listings c
     JOIN users u ON u.id = c.farmer_id AND u.is_active = TRUE
     WHERE c.is_available = TRUE
       AND c.price_per_unit_rwf IS NOT NULL
       AND c.unit_weight_kg IS NOT NULL
       AND ($1::text IS NULL OR c.crop_name ILIKE $1)
       AND ($2::text IS NULL OR c.district = $2)
     GROUP BY LOWER(c.crop_name)
     ORDER BY LOWER(c.crop_name)`,
    [crop, district],
  );

  response.json({
    official: official.rows.map((row) => ({
      id: row.id,
      cropName: row.crop_name,
      district: row.district,
      marketName: row.market_name,
      pricePerKgRwf: row.price_per_kg_rwf,
      observedOn: row.observed_on,
      source: row.source,
    })),
    listings: listings.rows.map((row) => ({
      cropName: row.crop_name,
      listingCount: row.listing_count,
      totalKg: row.total_kg,
      minPricePerKgRwf: row.min_price_per_kg_rwf,
      avgPricePerKgRwf: row.avg_price_per_kg_rwf,
      maxPricePerKgRwf: row.max_price_per_kg_rwf,
    })),
  });
}));

router.post("/prices", authenticate, requireRole(...PRICE_RECORDERS), asyncRoute(async (request, response) => {
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["cropName", "district", "marketName", "pricePerKgRwf", "observedOn", "source"]);
  const price = {
    cropName: requireText(body.cropName, "cropName", { max: 100 }),
    district: await resolveDistrict(pool, body.district),
    marketName: optionalText(body.marketName, "marketName", { max: 120 }),
    pricePerKgRwf: requireDecimal(body.pricePerKgRwf, "pricePerKgRwf", MONEY_PATTERN),
    observedOn: requireDate(body.observedOn, "observedOn"),
    source: optionalText(body.source, "source", { max: 200 }),
  };

  const id = randomUUID();
  await pool.query(
    `INSERT INTO market_prices (id, crop_name, district, market_name, price_per_kg_rwf, observed_on, source, recorded_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [id, price.cropName, price.district, price.marketName, price.pricePerKgRwf, price.observedOn, price.source,
      request.authUser.id],
  );

  // Only today's and recent prices should text people: an old price entered late is history.
  const ageDays = (Date.now() - new Date(`${price.observedOn}T00:00:00Z`).getTime()) / 86_400_000;
  if (ageDays <= 3) {
    const alerted = await checkPriceAlerts(pool, {
      source: "market",
      cropName: price.cropName,
      district: price.district,
      pricePerKgRwf: price.pricePerKgRwf,
      marketName: price.marketName,
    });
    if (alerted > 0) scheduleSmsFlush();
  }

  response.status(201).json({ price: { id, ...price } });
}));

function produceRequest(row) {
  return {
    id: row.id,
    cropName: row.crop_name,
    quantityKg: row.quantity_kg,
    maxPricePerKgRwf: row.max_price_per_kg_rwf,
    district: row.district,
    neededBy: row.needed_by,
    notes: row.notes,
    isOpen: row.is_open,
    buyer: { fullName: row.buyer_name, district: row.buyer_district },
    createdAt: row.created_at,
  };
}

const requestColumns = `
  r.id, r.crop_name, r.quantity_kg, r.max_price_per_kg_rwf, r.district,
  TO_CHAR(r.needed_by, 'YYYY-MM-DD') AS needed_by, r.notes, r.is_open, r.created_at,
  u.full_name AS buyer_name, u.district AS buyer_district
`;

router.get("/requests", authenticate, asyncRoute(async (request, response) => {
  const { limit, offset } = parsePagination(request.query);
  const crop = optionalQueryText(request.query.crop, "crop");
  const district = request.query.district ? await resolveDistrict(pool, request.query.district) : null;
  const result = await pool.query(
    `SELECT ${requestColumns}
     FROM produce_requests r
     JOIN users u ON u.id = r.buyer_id AND u.is_active = TRUE
     WHERE r.is_open = TRUE
       AND (r.needed_by IS NULL OR r.needed_by >= CURRENT_DATE)
       AND ($1::text IS NULL OR r.crop_name ILIKE $1)
       AND ($2::text IS NULL OR r.district = $2)
     ORDER BY r.created_at DESC, r.id
     LIMIT $3 OFFSET $4`,
    [crop, district, limit, offset],
  );

  response.json({ items: result.rows.map(produceRequest), pagination: { limit, offset } });
}));

router.get("/requests/mine", authenticate, requireRole("customer"), asyncRoute(async (request, response) => {
  const result = await pool.query(
    `SELECT ${requestColumns}
     FROM produce_requests r
     JOIN users u ON u.id = r.buyer_id
     WHERE r.buyer_id = $1
     ORDER BY r.created_at DESC, r.id`,
    [request.authUser.id],
  );

  response.json({ items: result.rows.map(produceRequest) });
}));

router.post("/requests", authenticate, requireRole("customer"), asyncRoute(async (request, response) => {
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["cropName", "quantityKg", "maxPricePerKgRwf", "district", "neededBy", "notes"]);
  const id = randomUUID();
  await pool.query(
    `INSERT INTO produce_requests (id, buyer_id, crop_name, quantity_kg, max_price_per_kg_rwf, district, needed_by, notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      id,
      request.authUser.id,
      requireText(body.cropName, "cropName", { max: 100 }),
      requireDecimal(body.quantityKg, "quantityKg"),
      optionalDecimal(body.maxPricePerKgRwf, "maxPricePerKgRwf", MONEY_PATTERN),
      await resolveDistrict(pool, body.district ?? request.authUser.district),
      optionalDate(body.neededBy, "neededBy"),
      optionalText(body.notes, "notes", { max: 500 }),
    ],
  );

  const created = await pool.query(
    `SELECT ${requestColumns} FROM produce_requests r JOIN users u ON u.id = r.buyer_id WHERE r.id = $1`,
    [id],
  );
  response.status(201).json({ request: produceRequest(created.rows[0]) });
}));

router.delete("/requests/:requestId", authenticate, requireRole("customer"), asyncRoute(async (request, response) => {
  const id = requireUuid(request.params.requestId, "requestId");
  const result = await pool.query(
    "UPDATE produce_requests SET is_open = FALSE WHERE id = $1 AND buyer_id = $2",
    [id, request.authUser.id],
  );

  if (result.rowCount === 0) {
    throw new HttpError(404, "Produce request not found.");
  }

  response.status(204).end();
}));

export default router;
