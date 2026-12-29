import { checkListingAlerts } from "../market/alerts.js";
import { validatePhotoReference } from "../uploads/routes.js";
import { randomUUID } from "node:crypto";
import { Router } from "express";
import { pool } from "../db.js";
import { asyncRoute } from "../http.js";
import { authenticate, requireRole } from "../auth/middleware.js";
import { HttpError } from "../auth/errors.js";
import { resolveDistrict } from "../lib/districts.js";
import { notify, scheduleSmsFlush } from "../notifications/service.js";
import {
  isKilogramUnit,
  validateCropCreate,
  validateCropId,
  validateCropListQuery,
  validateCropUpdate,
} from "./validation.js";

const router = Router();

export function cropListing(row) {
  return {
    id: row.id,
    cropName: row.crop_name,
    quantityAvailable: row.quantity_available,
    unit: row.unit,
    unitWeightKg: row.unit_weight_kg,
    pricePerUnitRwf: row.price_per_unit_rwf,
    qualityGrade: row.quality_grade,
    availableFrom: row.available_from,
    isAvailable: row.is_available,
    isPerishable: row.is_perishable,
    description: row.description,
    photoUrl: row.photo_url,
    cooperativeId: row.cooperative_id,
    location: {
      district: row.district,
      province: row.province,
      sector: row.sector,
    },
    farmer: {
      id: row.farmer_id,
      fullName: row.farmer_name,
      district: row.farmer_district,
    },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export const publicListingColumns = `
  c.id, c.farmer_id, c.crop_name, c.quantity_available, c.unit, c.unit_weight_kg, c.price_per_unit_rwf,
  c.quality_grade, TO_CHAR(c.available_from, 'YYYY-MM-DD') AS available_from,
  c.is_available, c.is_perishable, c.description, c.photo_url, c.cooperative_id, c.district, d.province, c.sector,
  c.created_at, c.updated_at,
  u.full_name AS farmer_name, u.district AS farmer_district
`;

export const publicListingJoins = `
  JOIN users u ON u.id = c.farmer_id AND u.is_active = TRUE
  LEFT JOIN districts d ON d.name = c.district
`;

async function loadListing(cropId) {
  const listing = await pool.query(
    `SELECT ${publicListingColumns}
     FROM crop_listings c
     ${publicListingJoins}
     WHERE c.id = $1`,
    [cropId],
  );
  return cropListing(listing.rows[0]);
}

router.get("/", asyncRoute(async (request, response) => {
  const filters = validateCropListQuery(request.query);
  const conditions = ["c.is_available = TRUE"];
  const values = [];
  const add = (value, condition) => {
    values.push(value);
    conditions.push(condition.replace("?", `$${values.length}`));
  };

  if (filters.search) {
    add(`%${filters.search}%`, "c.crop_name ILIKE ?");
  }
  if (filters.district) {
    add(filters.district, "COALESCE(c.district, u.district) ILIKE ?");
  }
  if (filters.province) {
    add(filters.province, "d.province ILIKE ?");
  }
  if (filters.availableBy) {
    add(filters.availableBy, "c.available_from <= ?::date");
  }
  if (filters.minQuantity) {
    add(filters.minQuantity, "c.quantity_available >= ?::numeric");
  }
  if (filters.maxPrice) {
    add(filters.maxPrice, "c.price_per_unit_rwf <= ?::numeric");
  }
  if (filters.qualityGrade) {
    add(filters.qualityGrade, "c.quality_grade = ?");
  }

  values.push(filters.limit, filters.offset);
  const result = await pool.query(
    `SELECT ${publicListingColumns}
     FROM crop_listings c
     ${publicListingJoins}
     WHERE ${conditions.join(" AND ")}
     ORDER BY c.created_at DESC, c.id
     LIMIT $${values.length - 1} OFFSET $${values.length}`,
    values,
  );

  response.json({
    items: result.rows.map(cropListing),
    pagination: { limit: filters.limit, offset: filters.offset },
  });
}));

router.get("/mine", authenticate, requireRole("farmer"), asyncRoute(async (request, response) => {
  const result = await pool.query(
    `SELECT ${publicListingColumns}
     FROM crop_listings c
     ${publicListingJoins}
     WHERE c.farmer_id = $1
     ORDER BY c.created_at DESC, c.id`,
    [request.authUser.id],
  );

  response.json({ items: result.rows.map(cropListing) });
}));

router.post("/", authenticate, requireRole("farmer"), asyncRoute(async (request, response) => {
  const crop = validateCropCreate(request.body);
  crop.photoUrl = await validatePhotoReference(pool, crop.photoUrl, request.authUser.id);
  let district;
  if (crop.district) {
    district = await resolveDistrict(pool, crop.district);
  } else {
    try {
      district = await resolveDistrict(pool, request.authUser.district);
    } catch {
      throw new HttpError(400, "district is required because your profile district is not a known district.");
    }
  }

  const id = randomUUID();
  await pool.query(
    `INSERT INTO crop_listings (
       id, farmer_id, crop_name, quantity_available, unit, price_per_unit_rwf,
       unit_weight_kg, quality_grade, available_from, district, sector, description, is_perishable, photo_url
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, COALESCE($9::date, CURRENT_DATE), $10, $11, $12, $13, $14)`,
    [
      id,
      request.authUser.id,
      crop.cropName,
      crop.quantityAvailable,
      crop.unit,
      crop.pricePerUnitRwf,
      crop.unitWeightKg,
      crop.qualityGrade,
      crop.availableFrom,
      district,
      crop.sector ?? request.authUser.sector,
      crop.description,
      crop.isPerishable,
      crop.photoUrl,
    ],
  );

  const listing = await loadListing(id);
  await notifyMatchingBuyers(listing);
  await checkListingAlerts(listing);
  response.status(201).json({ listing });
}));

// Tells buyers with an open request for the same crop in the same province about a new listing.
async function notifyMatchingBuyers(listing) {
  const buyers = await pool.query(
    `SELECT DISTINCT r.buyer_id
     FROM produce_requests r
     JOIN districts rd ON rd.name = r.district
     JOIN districts ld ON ld.name = $2
     WHERE r.is_open = TRUE
       AND LOWER(r.crop_name) = LOWER($1)
       AND rd.province = ld.province
       AND (r.needed_by IS NULL OR r.needed_by >= CURRENT_DATE)
     LIMIT 200`,
    [listing.cropName, listing.location.district],
  );
  if (buyers.rowCount === 0) {
    return;
  }

  await notify(pool, buyers.rows.map((row) => ({
    userId: row.buyer_id,
    type: "market.match",
    params: {
      crop: listing.cropName,
      farmer: listing.farmer.fullName,
      district: listing.location.district,
      quantity: listing.quantityAvailable,
      unit: listing.unit,
    },
    data: { listingId: listing.id },
    sms: true,
  })));
  scheduleSmsFlush();
}

// The farmer's name and district for anyone signed in. The phone number only for buyers who
// have paid for one of this farmer's orders (or admins), so deals and payments stay in the app.
router.get("/:cropId/contact", authenticate, asyncRoute(async (request, response) => {
  const cropId = validateCropId(request.params.cropId);
  const result = await pool.query(
    `SELECT u.id, u.full_name, u.phone, u.district,
            EXISTS (
              SELECT 1 FROM group_orders o
              JOIN group_order_participants p ON p.group_order_id = o.id
              WHERE o.farmer_id = u.id AND p.buyer_id = $2 AND p.status = 'paid'
            ) AS has_paid_order
     FROM crop_listings c
     JOIN users u ON u.id = c.farmer_id AND u.is_active = TRUE
     WHERE c.id = $1 AND c.is_available = TRUE`,
    [cropId, request.authUser.id],
  );

  if (result.rowCount === 0) {
    throw new HttpError(404, "Available crop listing not found.");
  }

  const row = result.rows[0];
  const phoneShared = row.has_paid_order || row.id === request.authUser.id || request.authUser.role === "admin";
  response.json({
    contact: {
      fullName: row.full_name,
      district: row.district,
      phone: phoneShared ? row.phone : null,
      phoneShared,
    },
  });
}));

router.get("/:cropId", asyncRoute(async (request, response) => {
  const cropId = validateCropId(request.params.cropId);
  const result = await pool.query(
    `SELECT ${publicListingColumns}
     FROM crop_listings c
     ${publicListingJoins}
     WHERE c.id = $1 AND c.is_available = TRUE`,
    [cropId],
  );

  if (result.rowCount === 0) {
    throw new HttpError(404, "Available crop listing not found.");
  }

  response.json({ listing: cropListing(result.rows[0]) });
}));

router.patch("/:cropId", authenticate, requireRole("farmer"), asyncRoute(async (request, response) => {
  const cropId = validateCropId(request.params.cropId);
  const updates = validateCropUpdate(request.body);
  if (Object.hasOwn(updates, "photoUrl")) {
    updates.photoUrl = await validatePhotoReference(pool, updates.photoUrl, request.authUser.id);
  }
  if (updates.district) {
    updates.district = await resolveDistrict(pool, updates.district);
  }
  if (updates.unit && isKilogramUnit(updates.unit)) {
    if (updates.unitWeightKg !== undefined && updates.unitWeightKg !== null && Number(updates.unitWeightKg) !== 1) {
      throw new HttpError(400, "unitWeightKg must be 1 when the unit is kilograms.");
    }
    updates.unitWeightKg = "1";
  }

  const columns = {
    cropName: "crop_name",
    quantityAvailable: "quantity_available",
    unit: "unit",
    pricePerUnitRwf: "price_per_unit_rwf",
    isAvailable: "is_available",
    unitWeightKg: "unit_weight_kg",
    qualityGrade: "quality_grade",
    availableFrom: "available_from",
    district: "district",
    sector: "sector",
    description: "description",
    isPerishable: "is_perishable",
    photoUrl: "photo_url",
  };
  const values = [];
  const assignments = Object.entries(updates).map(([field, value]) => {
    values.push(value);
    return `${columns[field]} = $${values.length}`;
  });

  values.push(cropId, request.authUser.id);
  const result = await pool.query(
    `UPDATE crop_listings
     SET ${assignments.join(", ")}, updated_at = NOW()
     WHERE id = $${values.length - 1} AND farmer_id = $${values.length}
     RETURNING id`,
    values,
  );

  if (result.rowCount === 0) {
    throw new HttpError(404, "Crop listing not found.");
  }

  response.json({ listing: await loadListing(cropId) });
}));

router.delete("/:cropId", authenticate, requireRole("farmer"), asyncRoute(async (request, response) => {
  const cropId = validateCropId(request.params.cropId);
  const result = await pool.query(
    "DELETE FROM crop_listings WHERE id = $1 AND farmer_id = $2",
    [cropId, request.authUser.id],
  );

  if (result.rowCount === 0) {
    throw new HttpError(404, "Crop listing not found.");
  }

  response.status(204).end();
}));

export default router;
