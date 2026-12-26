import { randomUUID } from "node:crypto";
import { Router } from "express";
import { pool, withTransaction } from "../db.js";
import { asyncRoute } from "../http.js";
import { authenticate, requireRole } from "../auth/middleware.js";
import { HttpError } from "../auth/errors.js";
import { resolveDistrict } from "../lib/districts.js";
import {
  MONEY_PATTERN,
  optionalDate,
  optionalDecimal,
  optionalText,
  parsePagination,
  rejectUnknownFields,
  requireBoolean,
  requireDate,
  requireDecimal,
  requireEnum,
  requireObject,
  requireText,
  requireUuid,
} from "../lib/validation.js";
import { notify, scheduleSmsFlush } from "../notifications/service.js";
import "./messages.js";

const router = Router();
const CATEGORIES = ["seed", "fertilizer", "pesticide", "herbicide", "other"];
const CATALOGUE_EDITORS = ["admin", "government"];
const PRICE_RECORDERS = ["admin", "government", "government_agent"];

function product(row) {
  return {
    id: row.id,
    name: row.name,
    category: row.category,
    crop: row.crop,
    manufacturer: row.manufacturer,
    unit: row.unit,
    registrationNumber: row.registration_number,
    description: row.description,
    isActive: row.is_active,
  };
}

function sellerProfile(row, { full = false } = {}) {
  return {
    userId: row.user_id,
    businessName: row.business_name,
    licenseNumber: row.license_number,
    district: row.district,
    province: row.province,
    sector: row.sector,
    address: row.address,
    phone: row.phone,
    verificationStatus: row.verification_status,
    ...(full ? { verificationNote: row.verification_note, reviewedAt: row.reviewed_at } : {}),
  };
}

function offer(row) {
  return {
    id: row.id,
    product: { id: row.product_id, name: row.product_name, category: row.category, unit: row.unit },
    seller: { userId: row.seller_id, businessName: row.business_name, district: row.seller_district },
    priceRwf: row.price_rwf,
    stockQuantity: row.stock_quantity,
    bulkMinQuantity: row.bulk_min_quantity,
    bulkPriceRwf: row.bulk_price_rwf,
    isActive: row.is_active,
    updatedAt: row.updated_at,
  };
}

const sellerColumns = "s.*, d.province, u.phone";
const sellerJoins = "JOIN users u ON u.id = s.user_id JOIN districts d ON d.name = s.district";
const offerColumns = `
  o.*, p.name AS product_name, p.category, p.unit, s.business_name, s.district AS seller_district
`;
const offerJoins = `
  JOIN input_products p ON p.id = o.product_id
  JOIN seller_profiles s ON s.user_id = o.seller_id
  JOIN users u ON u.id = o.seller_id AND u.is_active = TRUE
`;

// ---- Product catalogue ----

router.get("/products", asyncRoute(async (request, response) => {
  const { limit, offset } = parsePagination(request.query);
  const category = request.query.category ? requireEnum(request.query.category, "category", CATEGORIES) : null;
  const crop = request.query.crop ? requireText(request.query.crop, "crop", { max: 100 }) : null;
  const search = request.query.search ? requireText(request.query.search, "search", { max: 100 }) : null;
  const result = await pool.query(
    `SELECT * FROM input_products
     WHERE is_active = TRUE
       AND ($1::text IS NULL OR category = $1)
       AND ($2::text IS NULL OR crop ILIKE $2)
       AND ($3::text IS NULL OR name ILIKE '%' || $3 || '%')
     ORDER BY category, LOWER(name)
     LIMIT $4 OFFSET $5`,
    [category, crop, search, limit, offset],
  );
  response.json({ items: result.rows.map(product), pagination: { limit, offset } });
}));

function productValues(body, { partial }) {
  rejectUnknownFields(body, ["name", "category", "crop", "manufacturer", "unit", "registrationNumber", "description", "isActive"]);
  const values = {};
  if (!partial || Object.hasOwn(body, "name")) {
    values.name = requireText(body.name, "name", { min: 2, max: 160 });
  }
  if (!partial || Object.hasOwn(body, "category")) {
    values.category = requireEnum(body.category, "category", CATEGORIES);
  }
  if (!partial || Object.hasOwn(body, "unit")) {
    values.unit = requireText(body.unit, "unit", { max: 32 });
  }
  for (const [field, max] of [["crop", 100], ["manufacturer", 160], ["registrationNumber", 64], ["description", 1000]]) {
    if (Object.hasOwn(body, field)) {
      values[field] = optionalText(body[field], field, { max });
    }
  }
  if (Object.hasOwn(body, "isActive")) {
    values.isActive = requireBoolean(body.isActive, "isActive");
  }

  return values;
}

const productColumns = {
  name: "name",
  category: "category",
  crop: "crop",
  manufacturer: "manufacturer",
  unit: "unit",
  registrationNumber: "registration_number",
  description: "description",
  isActive: "is_active",
};

router.post("/products", authenticate, requireRole(...CATALOGUE_EDITORS), asyncRoute(async (request, response) => {
  const values = productValues(requireObject(request.body), { partial: false });
  const entries = Object.entries(values);
  const result = await pool.query(
    `INSERT INTO input_products (id, created_by, ${entries.map(([field]) => productColumns[field]).join(", ")})
     VALUES ($1, $2, ${entries.map((_, index) => `$${index + 3}`).join(", ")})
     RETURNING *`,
    [randomUUID(), request.authUser.id, ...entries.map(([, value]) => value)],
  );
  response.status(201).json({ product: product(result.rows[0]) });
}));

router.patch("/products/:productId", authenticate, requireRole(...CATALOGUE_EDITORS), asyncRoute(async (request, response) => {
  const id = requireUuid(request.params.productId, "productId");
  const entries = Object.entries(productValues(requireObject(request.body), { partial: true }));
  if (entries.length === 0) {
    throw new HttpError(400, "At least one product field is required.");
  }

  const result = await pool.query(
    `UPDATE input_products
     SET ${entries.map(([field], index) => `${productColumns[field]} = $${index + 1}`).join(", ")}, updated_at = NOW()
     WHERE id = $${entries.length + 1}
     RETURNING *`,
    [...entries.map(([, value]) => value), id],
  );
  if (result.rowCount === 0) {
    throw new HttpError(404, "Product not found.");
  }

  response.json({ product: product(result.rows[0]) });
}));

// ---- Subsidized prices ----

// Current subsidized prices for a district; district prices override the national price.
router.get("/prices", asyncRoute(async (request, response) => {
  const district = request.query.district ? await resolveDistrict(pool, request.query.district) : null;
  const productId = request.query.productId ? requireUuid(request.query.productId, "productId") : null;
  const category = request.query.category ? requireEnum(request.query.category, "category", CATEGORIES) : null;
  const result = await pool.query(
    `SELECT DISTINCT ON (p.id)
       p.id AS product_id, p.name, p.category, p.unit, sp.price_rwf, sp.season, sp.district,
       TO_CHAR(sp.valid_from, 'YYYY-MM-DD') AS valid_from, TO_CHAR(sp.valid_to, 'YYYY-MM-DD') AS valid_to, sp.source
     FROM subsidized_prices sp
     JOIN input_products p ON p.id = sp.product_id AND p.is_active = TRUE
     WHERE sp.valid_from <= CURRENT_DATE
       AND (sp.valid_to IS NULL OR sp.valid_to >= CURRENT_DATE)
       AND (sp.district IS NULL OR sp.district = $1)
       AND ($2::uuid IS NULL OR p.id = $2)
       AND ($3::text IS NULL OR p.category = $3)
     ORDER BY p.id, (sp.district IS NOT NULL) DESC, sp.valid_from DESC, sp.created_at DESC`,
    [district, productId, category],
  );
  response.json({
    district,
    items: result.rows
      .sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name))
      .map((row) => ({
        product: { id: row.product_id, name: row.name, category: row.category, unit: row.unit },
        priceRwf: row.price_rwf,
        season: row.season,
        scope: row.district ? "district" : "national",
        validFrom: row.valid_from,
        validTo: row.valid_to,
        source: row.source,
      })),
  });
}));

router.post("/prices", authenticate, requireRole(...PRICE_RECORDERS), asyncRoute(async (request, response) => {
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["productId", "district", "season", "priceRwf", "validFrom", "validTo", "source"]);
  const productId = requireUuid(body.productId, "productId");
  const validFrom = requireDate(body.validFrom, "validFrom");
  const validTo = optionalDate(body.validTo, "validTo");
  if (validTo && validTo < validFrom) {
    throw new HttpError(400, "validTo must be on or after validFrom.");
  }

  const id = randomUUID();
  const result = await pool.query(
    `INSERT INTO subsidized_prices (id, product_id, district, season, price_rwf, valid_from, valid_to, source, recorded_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING id`,
    [
      id,
      productId,
      body.district === undefined || body.district === null ? null : await resolveDistrict(pool, body.district),
      requireText(body.season, "season", { max: 32 }),
      requireDecimal(body.priceRwf, "priceRwf", MONEY_PATTERN, { allowZero: true }),
      validFrom,
      validTo,
      optionalText(body.source, "source", { max: 200 }),
      request.authUser.id,
    ],
  );
  response.status(201).json({ id: result.rows[0].id });
}));

// ---- Sellers ----

// Approved sellers, nearest first: same district, then same province.
router.get("/sellers", asyncRoute(async (request, response) => {
  const { limit, offset } = parsePagination(request.query);
  const district = request.query.district ? await resolveDistrict(pool, request.query.district) : null;
  const productId = request.query.productId ? requireUuid(request.query.productId, "productId") : null;
  const result = await pool.query(
    `SELECT ${sellerColumns},
            CASE WHEN s.district = $1 THEN 0
                 WHEN d.province = (SELECT province FROM districts WHERE name = $1) THEN 1
                 ELSE 2 END AS distance_rank
     FROM seller_profiles s ${sellerJoins}
     WHERE s.verification_status = 'approved' AND u.is_active = TRUE
       AND ($2::uuid IS NULL OR EXISTS (
         SELECT 1 FROM seller_offers o
         WHERE o.seller_id = s.user_id AND o.product_id = $2 AND o.is_active AND o.stock_quantity > 0
       ))
     ORDER BY distance_rank, s.business_name
     LIMIT $3 OFFSET $4`,
    [district, productId, limit, offset],
  );
  response.json({
    items: result.rows.map((row) => ({
      ...sellerProfile(row),
      proximity: ["same_district", "same_province", "elsewhere"][row.distance_rank],
    })),
    pagination: { limit, offset },
  });
}));

router.get("/sellers/me", authenticate, requireRole("input_seller"), asyncRoute(async (request, response) => {
  const result = await pool.query(`SELECT ${sellerColumns} FROM seller_profiles s ${sellerJoins} WHERE s.user_id = $1`, [request.authUser.id]);
  if (result.rowCount === 0) {
    throw new HttpError(404, "You have not created a seller profile yet.");
  }

  response.json({ profile: sellerProfile(result.rows[0], { full: true }) });
}));

// Any change sends the profile back for verification.
router.put("/sellers/me", authenticate, requireRole("input_seller"), asyncRoute(async (request, response) => {
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["businessName", "licenseNumber", "district", "sector", "address"]);
  await pool.query(
    `INSERT INTO seller_profiles (user_id, business_name, license_number, district, sector, address)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (user_id) DO UPDATE SET
       business_name = EXCLUDED.business_name,
       license_number = EXCLUDED.license_number,
       district = EXCLUDED.district,
       sector = EXCLUDED.sector,
       address = EXCLUDED.address,
       verification_status = CASE
         WHEN seller_profiles.verification_status = 'suspended' THEN 'suspended'
         ELSE 'pending'
       END,
       updated_at = NOW()`,
    [
      request.authUser.id,
      requireText(body.businessName, "businessName", { min: 2, max: 160 }),
      requireText(body.licenseNumber, "licenseNumber", { min: 3, max: 64 }),
      await resolveDistrict(pool, body.district ?? request.authUser.district),
      optionalText(body.sector, "sector"),
      optionalText(body.address, "address", { max: 300 }),
    ],
  );
  const result = await pool.query(`SELECT ${sellerColumns} FROM seller_profiles s ${sellerJoins} WHERE s.user_id = $1`, [request.authUser.id]);
  response.json({ profile: sellerProfile(result.rows[0], { full: true }) });
}));

router.get("/sellers/queue", authenticate, requireRole("admin"), asyncRoute(async (request, response) => {
  const { limit, offset } = parsePagination(request.query);
  const status = request.query.status
    ? requireEnum(request.query.status, "status", ["pending", "approved", "rejected", "suspended"])
    : "pending";
  const result = await pool.query(
    `SELECT ${sellerColumns} FROM seller_profiles s ${sellerJoins}
     WHERE s.verification_status = $1
     ORDER BY s.updated_at, s.user_id
     LIMIT $2 OFFSET $3`,
    [status, limit, offset],
  );
  response.json({ items: result.rows.map((row) => sellerProfile(row, { full: true })), pagination: { limit, offset } });
}));

router.post("/sellers/:userId/review", authenticate, requireRole("admin"), asyncRoute(async (request, response) => {
  const userId = requireUuid(request.params.userId, "userId");
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["decision", "note"]);
  const decision = requireEnum(body.decision, "decision", ["approved", "rejected", "suspended"]);
  const note = optionalText(body.note, "note", { max: 500 });

  await withTransaction(async (client) => {
    const result = await client.query(
      `UPDATE seller_profiles
       SET verification_status = $2, verification_note = $3, reviewed_by = $4, reviewed_at = NOW(), updated_at = NOW()
       WHERE user_id = $1`,
      [userId, decision, note, request.authUser.id],
    );
    if (result.rowCount === 0) {
      throw new HttpError(404, "Seller profile not found.");
    }
    await notify(client, {
      userId, type: "seller.reviewed", params: { status: decision, note: note ?? "" }, sms: true,
    });
  });
  scheduleSmsFlush();
  const result = await pool.query(`SELECT ${sellerColumns} FROM seller_profiles s ${sellerJoins} WHERE s.user_id = $1`, [userId]);
  response.json({ profile: sellerProfile(result.rows[0], { full: true }) });
}));

router.get("/sellers/:userId", asyncRoute(async (request, response) => {
  const userId = requireUuid(request.params.userId, "userId");
  const result = await pool.query(
    `SELECT ${sellerColumns} FROM seller_profiles s ${sellerJoins}
     WHERE s.user_id = $1 AND s.verification_status = 'approved' AND u.is_active = TRUE`,
    [userId],
  );
  if (result.rowCount === 0) {
    throw new HttpError(404, "Seller not found.");
  }

  const offers = await pool.query(
    `SELECT ${offerColumns} FROM seller_offers o ${offerJoins}
     WHERE o.seller_id = $1 AND o.is_active = TRUE AND p.is_active = TRUE
     ORDER BY p.category, p.name`,
    [userId],
  );
  response.json({ seller: sellerProfile(result.rows[0]), offers: offers.rows.map(offer) });
}));

// ---- Offers ----

router.get("/offers", asyncRoute(async (request, response) => {
  const { limit, offset } = parsePagination(request.query);
  const productId = request.query.productId ? requireUuid(request.query.productId, "productId") : null;
  const district = request.query.district ? await resolveDistrict(pool, request.query.district) : null;
  const result = await pool.query(
    `SELECT ${offerColumns} FROM seller_offers o ${offerJoins}
     WHERE o.is_active = TRUE AND p.is_active = TRUE AND s.verification_status = 'approved'
       AND o.stock_quantity > 0
       AND ($1::uuid IS NULL OR o.product_id = $1)
       AND ($2::text IS NULL OR s.district = $2)
     ORDER BY o.price_rwf, o.id
     LIMIT $3 OFFSET $4`,
    [productId, district, limit, offset],
  );
  response.json({ items: result.rows.map(offer), pagination: { limit, offset } });
}));

router.get("/offers/mine", authenticate, requireRole("input_seller"), asyncRoute(async (request, response) => {
  const result = await pool.query(
    `SELECT ${offerColumns} FROM seller_offers o ${offerJoins} WHERE o.seller_id = $1 ORDER BY p.name`,
    [request.authUser.id],
  );
  response.json({ items: result.rows.map(offer) });
}));

// Create or replace the seller's offer for a product.
router.put("/offers", authenticate, requireRole("input_seller"), asyncRoute(async (request, response) => {
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["productId", "priceRwf", "stockQuantity", "bulkMinQuantity", "bulkPriceRwf", "isActive"]);
  const profile = await pool.query("SELECT verification_status FROM seller_profiles WHERE user_id = $1", [request.authUser.id]);
  if (profile.rows[0]?.verification_status !== "approved") {
    throw new HttpError(403, "Your seller profile must be approved before you can publish offers.");
  }

  const priceRwf = requireDecimal(body.priceRwf, "priceRwf", MONEY_PATTERN);
  const bulkMinQuantity = optionalDecimal(body.bulkMinQuantity, "bulkMinQuantity");
  const bulkPriceRwf = optionalDecimal(body.bulkPriceRwf, "bulkPriceRwf", MONEY_PATTERN);
  if ((bulkMinQuantity === null) !== (bulkPriceRwf === null)) {
    throw new HttpError(400, "bulkMinQuantity and bulkPriceRwf must be given together.");
  }
  if (bulkPriceRwf !== null && Number(bulkPriceRwf) >= Number(priceRwf)) {
    throw new HttpError(400, "bulkPriceRwf must be lower than priceRwf.");
  }

  const result = await pool.query(
    `INSERT INTO seller_offers (id, seller_id, product_id, price_rwf, stock_quantity, bulk_min_quantity, bulk_price_rwf, is_active)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (seller_id, product_id) DO UPDATE SET
       price_rwf = EXCLUDED.price_rwf,
       stock_quantity = EXCLUDED.stock_quantity,
       bulk_min_quantity = EXCLUDED.bulk_min_quantity,
       bulk_price_rwf = EXCLUDED.bulk_price_rwf,
       is_active = EXCLUDED.is_active,
       updated_at = NOW()
     RETURNING id`,
    [
      randomUUID(),
      request.authUser.id,
      requireUuid(body.productId, "productId"),
      priceRwf,
      requireDecimal(body.stockQuantity, "stockQuantity", undefined, { allowZero: true }),
      bulkMinQuantity,
      bulkPriceRwf,
      body.isActive === undefined ? true : requireBoolean(body.isActive, "isActive"),
    ],
  );
  const created = await pool.query(`SELECT ${offerColumns} FROM seller_offers o ${offerJoins} WHERE o.id = $1`, [result.rows[0].id]);
  response.json({ offer: offer(created.rows[0]) });
}));

export default router;
