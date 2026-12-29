import { Router } from "express";
import { pool } from "../db.js";
import { asyncRoute } from "../http.js";
import { authenticate, requireRole } from "../auth/middleware.js";
import { HttpError } from "../auth/errors.js";
import { compareSeasons, previousSeason, seasonOf, seasonRange } from "./seasons.js";

const router = Router();

router.use(authenticate, requireRole("farmer"));

async function loadHistory(farmerId, { from = null, to = null } = {}) {
  const range = [farmerId, from, to];
  const [plantings, inputs, questions, listings, sales, payouts] = await Promise.all([
    pool.query(
      `SELECT id, crop_name, TO_CHAR(planted_on, 'YYYY-MM-DD') AS date, area_hectares, status,
              TO_CHAR(harvested_on, 'YYYY-MM-DD') AS harvested_on, harvest_quantity_kg
       FROM plantings
       WHERE farmer_id = $1 AND ($2::date IS NULL OR planted_on >= $2) AND ($3::date IS NULL OR planted_on <= $3)`,
      range,
    ),
    pool.query(
      `SELECT g.id, p.name AS product_name, p.category, m.quantity, p.unit, g.unit_price_rwf, g.status,
              TO_CHAR(COALESCE(m.collected_at, g.confirmed_at, m.joined_at), 'YYYY-MM-DD') AS date
       FROM input_group_order_members m
       JOIN input_group_orders g ON g.id = m.order_id
       JOIN input_products p ON p.id = g.product_id
       WHERE m.farmer_id = $1 AND m.status IN ('joined', 'collected') AND g.status <> 'cancelled'
         AND ($2::date IS NULL OR m.joined_at::date >= $2) AND ($3::date IS NULL OR m.joined_at::date <= $3)`,
      range,
    ),
    pool.query(
      `SELECT id, crop_name, body, status, TO_CHAR(created_at, 'YYYY-MM-DD') AS date
       FROM questions
       WHERE farmer_id = $1 AND ($2::date IS NULL OR created_at::date >= $2) AND ($3::date IS NULL OR created_at::date <= $3)`,
      range,
    ),
    pool.query(
      `SELECT id, crop_name, quantity_available, unit, TO_CHAR(created_at, 'YYYY-MM-DD') AS date
       FROM crop_listings
       WHERE farmer_id = $1 AND ($2::date IS NULL OR created_at::date >= $2) AND ($3::date IS NULL OR created_at::date <= $3)`,
      range,
    ),
    pool.query(
      `SELECT o.id, o.crop_name, o.unit, TO_CHAR(o.delivered_at, 'YYYY-MM-DD') AS date,
              (SELECT SUM(p.quantity) FROM group_order_participants p
               WHERE p.group_order_id = o.id AND p.status = 'paid') AS quantity
       FROM group_orders o
       WHERE o.status = 'delivered'
         AND (o.farmer_id = $1 OR EXISTS (
           SELECT 1 FROM listing_contributions lc WHERE lc.listing_id = o.listing_id AND lc.farmer_id = $1))
         AND ($2::date IS NULL OR o.delivered_at::date >= $2) AND ($3::date IS NULL OR o.delivered_at::date <= $3)`,
      range,
    ),
    pool.query(
      `SELECT id, amount_rwf, kind, reference_id, TO_CHAR(created_at, 'YYYY-MM-DD') AS date
       FROM payouts
       WHERE payee_id = $1 AND kind = 'sale_proceeds' AND status <> 'failed'
         AND ($2::date IS NULL OR created_at::date >= $2) AND ($3::date IS NULL OR created_at::date <= $3)`,
      range,
    ),
  ]);

  return {
    plantings: plantings.rows,
    inputs: inputs.rows,
    questions: questions.rows,
    listings: listings.rows,
    sales: sales.rows,
    payouts: payouts.rows,
  };
}

// Everything the farmer did, oldest first. Optional ?season=2026A limits it to one season.
router.get("/me/timeline", asyncRoute(async (request, response) => {
  let range = {};
  if (request.query.season !== undefined) {
    range = seasonRange(String(request.query.season));
    if (!range) {
      throw new HttpError(400, "season must look like 2026A, 2026B or 2026C.");
    }
  }

  const history = await loadHistory(request.authUser.id, range);
  const events = [
    ...history.plantings.map((row) => ({
      type: "planted", date: row.date, plantingId: row.id, cropName: row.crop_name, areaHectares: row.area_hectares,
    })),
    ...history.plantings.filter((row) => row.harvested_on).map((row) => ({
      type: "harvested", date: row.harvested_on, plantingId: row.id, cropName: row.crop_name,
      quantityKg: row.harvest_quantity_kg,
    })),
    ...history.inputs.map((row) => ({
      type: "bought_input", date: row.date, inputGroupOrderId: row.id, productName: row.product_name,
      category: row.category, quantity: row.quantity, unit: row.unit, unitPriceRwf: row.unit_price_rwf,
    })),
    ...history.questions.map((row) => ({
      type: "asked_question", date: row.date, questionId: row.id, cropName: row.crop_name, status: row.status,
    })),
    ...history.listings.map((row) => ({
      type: "listed_harvest", date: row.date, listingId: row.id, cropName: row.crop_name,
    })),
    ...history.sales.map((row) => ({
      type: "delivered_sale", date: row.date, groupOrderId: row.id, cropName: row.crop_name,
      quantity: row.quantity, unit: row.unit,
    })),
    ...history.payouts.map((row) => ({
      type: "got_paid", date: row.date, payoutId: row.id, amountRwf: row.amount_rwf, groupOrderId: row.reference_id,
    })),
  ].sort((a, b) => a.date.localeCompare(b.date) || a.type.localeCompare(b.type));

  response.json({ season: request.query.season ?? null, events });
}));

// Season-by-season totals, comparison with the previous season, what worked per crop, and alerts.
router.get("/me/summary", asyncRoute(async (request, response) => {
  const history = await loadHistory(request.authUser.id);
  const seasons = new Map();
  const season = (label) => {
    if (!seasons.has(label)) {
      seasons.set(label, {
        season: label, plantings: 0, hectares: 0, harvestKg: 0, inputSpendRwf: 0, salesRwf: 0, questions: 0,
      });
    }
    return seasons.get(label);
  };

  for (const row of history.plantings) {
    const entry = season(seasonOf(row.date));
    entry.plantings += 1;
    entry.hectares += Number(row.area_hectares ?? 0);
    entry.harvestKg += Number(row.harvest_quantity_kg ?? 0);
  }
  for (const row of history.inputs) {
    if (row.unit_price_rwf !== null) {
      season(seasonOf(row.date)).inputSpendRwf += Math.round(Number(row.quantity) * Number(row.unit_price_rwf));
    }
  }
  for (const row of history.payouts) {
    season(seasonOf(row.date)).salesRwf += Number(row.amount_rwf);
  }
  for (const row of history.questions) {
    season(seasonOf(row.date)).questions += 1;
  }

  const ordered = [...seasons.values()].sort((a, b) => compareSeasons(b.season, a.season));
  for (const entry of ordered) {
    entry.hectares = Number(entry.hectares.toFixed(3));
    const previous = seasons.get(previousSeason(entry.season));
    entry.salesChangeRwf = previous ? entry.salesRwf - previous.salesRwf : null;
  }

  // What worked: best yield per hectare for each crop in past harvests.
  const crops = new Map();
  for (const row of history.plantings) {
    if (row.status !== "harvested" || !row.harvest_quantity_kg || !row.area_hectares) {
      continue;
    }
    const yieldPerHa = Number(row.harvest_quantity_kg) / Number(row.area_hectares);
    const best = crops.get(row.crop_name.toLowerCase());
    if (!best || yieldPerHa > best.bestYieldKgPerHectare) {
      crops.set(row.crop_name.toLowerCase(), {
        cropName: row.crop_name,
        bestYieldKgPerHectare: Math.round(yieldPerHa),
        season: seasonOf(row.date),
        plantingId: row.id,
      });
    }
  }

  const alerts = await pool.query(
    `SELECT 'counterfeit_confirmed' AS type, COALESCE(product_name, product_code, seller_name) AS subject,
            TO_CHAR(updated_at, 'YYYY-MM-DD') AS date
     FROM counterfeit_reports
     WHERE district = $1 AND status = 'confirmed' AND updated_at >= NOW() - INTERVAL '60 days'
     UNION ALL
     SELECT 'recalled_product_checked', p.name, TO_CHAR(MAX(vc.created_at), 'YYYY-MM-DD')
     FROM verification_checks vc
     JOIN product_codes pc ON pc.code = vc.code AND pc.status = 'recalled'
     JOIN input_products p ON p.id = pc.product_id
     WHERE vc.checked_by = $2
     GROUP BY p.name
     UNION ALL
     SELECT 'pest_confirmed', crop_name || ': ' || advice, TO_CHAR(created_at, 'YYYY-MM-DD')
     FROM pest_alerts
     WHERE district = $1 AND created_at >= NOW() - INTERVAL '60 days'
     ORDER BY 3 DESC
     LIMIT 20`,
    [request.authUser.district, request.authUser.id],
  );

  response.json({
    currentSeason: seasonOf(new Date()),
    seasons: ordered,
    whatWorked: [...crops.values()].sort((a, b) => a.cropName.localeCompare(b.cropName)),
    alerts: alerts.rows,
  });
}));

export default router;
