import { validatePhotoReference } from "../uploads/routes.js";
import { randomUUID } from "node:crypto";
import { Router } from "express";
import rateLimit from "express-rate-limit";
import { pool, withTransaction } from "../db.js";
import { asyncRoute } from "../http.js";
import { authenticate, optionalAuthenticate, requireRole } from "../auth/middleware.js";
import { HttpError } from "../auth/errors.js";
import { resolveDistrict } from "../lib/districts.js";
import {
  optionalDate,
  optionalText,
  optionalUuid,
  parsePagination,
  rejectUnknownFields,
  requireEnum,
  requireObject,
  requireText,
  requireUuid,
} from "../lib/validation.js";
import { notify, scheduleSmsFlush } from "../notifications/service.js";
import { checkProductCode, normalizeCode } from "./service.js";

const router = Router();
const AUTHORITIES = ["admin", "government"];
const REPORT_HANDLERS = ["admin", "government", "government_agent"];
const REPORT_STATUSES = ["new", "investigating", "confirmed", "dismissed"];

const checkLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Too many checks. Try again in a minute." },
});

// ---- Seller check ----

// Is this seller licensed? Searches the official registry and Ihinga's verified sellers.
router.get("/sellers", checkLimiter, asyncRoute(async (request, response) => {
  const query = requireText(request.query.query, "query", { min: 3, max: 100 });
  const official = await pool.query(
    `SELECT license_number, business_name, district, TO_CHAR(valid_until, 'YYYY-MM-DD') AS valid_until,
            (valid_until IS NULL OR valid_until >= CURRENT_DATE) AS is_current
     FROM registered_sellers
     WHERE UPPER(license_number) = UPPER($1) OR business_name ILIKE '%' || $1 || '%'
     ORDER BY business_name LIMIT 20`,
    [query],
  );
  const ihinga = await pool.query(
    `SELECT s.user_id, s.business_name, s.license_number, s.district, s.verification_status,
            EXISTS (SELECT 1 FROM registered_sellers r
                    WHERE UPPER(r.license_number) = UPPER(s.license_number)
                      AND (r.valid_until IS NULL OR r.valid_until >= CURRENT_DATE)) AS on_official_registry
     FROM seller_profiles s
     WHERE UPPER(s.license_number) = UPPER($1) OR s.business_name ILIKE '%' || $1 || '%'
     ORDER BY s.business_name LIMIT 20`,
    [query],
  );

  response.json({
    officialRegistry: official.rows.map((row) => ({
      licenseNumber: row.license_number,
      businessName: row.business_name,
      district: row.district,
      validUntil: row.valid_until,
      isCurrent: row.is_current,
    })),
    ihingaSellers: ihinga.rows.map((row) => ({
      userId: row.user_id,
      businessName: row.business_name,
      licenseNumber: row.license_number,
      district: row.district,
      verificationStatus: row.verification_status,
      onOfficialRegistry: row.on_official_registry,
    })),
  });
}));

// Bulk import of the official registry (up to 500 rows per call).
router.post("/registry", authenticate, requireRole(...AUTHORITIES), asyncRoute(async (request, response) => {
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["sellers", "source"]);
  if (!Array.isArray(body.sellers) || body.sellers.length === 0 || body.sellers.length > 500) {
    throw new HttpError(400, "sellers must be an array of 1 to 500 entries.");
  }

  const source = optionalText(body.source, "source", { max: 200 });
  const rows = [];
  for (const [index, entry] of body.sellers.entries()) {
    const item = requireObject(entry);
    rows.push({
      licenseNumber: requireText(item.licenseNumber, `sellers[${index}].licenseNumber`, { min: 3, max: 64 }).toUpperCase(),
      businessName: requireText(item.businessName, `sellers[${index}].businessName`, { min: 2, max: 160 }),
      district: item.district ? await resolveDistrict(pool, item.district, `sellers[${index}].district`) : null,
      validUntil: optionalDate(item.validUntil, `sellers[${index}].validUntil`),
    });
  }

  await withTransaction(async (client) => {
    for (const row of rows) {
      await client.query(
        `INSERT INTO registered_sellers (license_number, business_name, district, valid_until, source, imported_by)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (license_number) DO UPDATE SET
           business_name = EXCLUDED.business_name, district = EXCLUDED.district, valid_until = EXCLUDED.valid_until,
           source = EXCLUDED.source, imported_by = EXCLUDED.imported_by, updated_at = NOW()`,
        [row.licenseNumber, row.businessName, row.district, row.validUntil, source, request.authUser.id],
      );
    }
  });
  response.json({ imported: rows.length });
}));

// ---- Product codes ----

router.get("/products/:code", checkLimiter, optionalAuthenticate, asyncRoute(async (request, response) => {
  const outcome = await checkProductCode(pool, request.params.code, {
    userId: request.authUser?.id ?? null,
    channel: "web",
    district: request.authUser ? await resolveDistrict(pool, request.authUser.district).catch(() => null) : null,
  });
  const advice = {
    genuine: "This code is registered. Check that the packaging is sealed and matches the product shown.",
    recalled: "This batch has been recalled. Do not use it; return it to the seller and report it.",
    expired: "This product is past its expiry date. Do not use it.",
    unknown: "This code is not registered. The product may be fake: do not buy it and report the seller.",
  }[outcome.result];
  response.json({ ...outcome, advice });
}));

router.post("/codes", authenticate, requireRole(...AUTHORITIES), asyncRoute(async (request, response) => {
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["productId", "batchNumber", "expiresOn", "codes"]);
  const productId = requireUuid(body.productId, "productId");
  const batchNumber = requireText(body.batchNumber, "batchNumber", { max: 64 });
  const expiresOn = optionalDate(body.expiresOn, "expiresOn");
  if (!Array.isArray(body.codes) || body.codes.length === 0 || body.codes.length > 1000) {
    throw new HttpError(400, "codes must be an array of 1 to 1000 codes.");
  }
  const codes = body.codes.map((value, index) => {
    const code = normalizeCode(value);
    if (!code) {
      throw new HttpError(400, `codes[${index}] must be 6 to 40 letters, digits or dashes.`);
    }
    return code;
  });

  const inserted = await withTransaction(async (client) => {
    const product = await client.query("SELECT 1 FROM input_products WHERE id = $1", [productId]);
    if (product.rowCount === 0) {
      throw new HttpError(404, "Product not found.");
    }
    const result = await client.query(
      `INSERT INTO product_codes (code, product_id, batch_number, expires_on, registered_by)
       SELECT UNNEST($1::text[]), $2, $3, $4, $5
       ON CONFLICT (code) DO NOTHING`,
      [codes, productId, batchNumber, expiresOn, request.authUser.id],
    );
    return result.rowCount;
  });
  response.status(201).json({ registered: inserted, skippedExisting: codes.length - inserted });
}));

router.post("/recalls", authenticate, requireRole(...AUTHORITIES), asyncRoute(async (request, response) => {
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["productId", "batchNumber"]);
  const result = await pool.query(
    "UPDATE product_codes SET status = 'recalled' WHERE product_id = $1 AND batch_number = $2 AND status = 'valid'",
    [requireUuid(body.productId, "productId"), requireText(body.batchNumber, "batchNumber", { max: 64 })],
  );
  response.json({ recalled: result.rowCount });
}));

// ---- Counterfeit reports ----

function report(row) {
  return {
    id: row.id,
    reporter: { id: row.reporter_id, fullName: row.reporter_name },
    sellerUserId: row.seller_user_id,
    sellerName: row.seller_name,
    productCode: row.product_code,
    productName: row.product_name,
    description: row.description,
    district: row.district,
    photoUrl: row.photo_url,
    status: row.status,
    resolutionNote: row.resolution_note,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const reportColumns = "r.*, u.full_name AS reporter_name";
const reportJoins = "JOIN users u ON u.id = r.reporter_id";

function reportSubject(row) {
  return row.product_name ?? row.product_code ?? row.seller_name ?? "a product";
}

router.post("/reports", authenticate, asyncRoute(async (request, response) => {
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["sellerUserId", "sellerName", "productCode", "productName", "description", "district", "photoUrl"]);
  const values = {
    sellerUserId: optionalUuid(body.sellerUserId, "sellerUserId"),
    sellerName: optionalText(body.sellerName, "sellerName", { max: 160 }),
    productCode: body.productCode ? normalizeCode(body.productCode) ?? String(body.productCode).slice(0, 40) : null,
    productName: optionalText(body.productName, "productName", { max: 160 }),
    description: requireText(body.description, "description", { min: 10, max: 2000 }),
    district: await resolveDistrict(pool, body.district ?? request.authUser.district),
    photoUrl: optionalText(body.photoUrl, "photoUrl", { max: 500 }),
  };
  if (!values.sellerUserId && !values.sellerName && !values.productCode && !values.productName) {
    throw new HttpError(400, "Name the seller or the product (name or code) you are reporting.");
  }
  values.photoUrl = await validatePhotoReference(pool, values.photoUrl, request.authUser.id);

  const created = await withTransaction(async (client) => {
    const id = randomUUID();
    await client.query(
      `INSERT INTO counterfeit_reports (id, reporter_id, seller_user_id, seller_name, product_code, product_name,
                                        description, district, photo_url)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [id, request.authUser.id, values.sellerUserId, values.sellerName, values.productCode, values.productName,
        values.description, values.district, values.photoUrl],
    );
    const handlers = await client.query(
      `SELECT id FROM users
       WHERE is_active = TRUE AND (role = 'government' OR (role = 'government_agent' AND district = $1))`,
      [values.district],
    );
    const row = (await client.query(`SELECT ${reportColumns} FROM counterfeit_reports r ${reportJoins} WHERE r.id = $1`, [id])).rows[0];
    await notify(client, handlers.rows.map((handler) => ({
      userId: handler.id,
      type: "counterfeit.new",
      params: { district: values.district, subject: reportSubject(row) },
      data: { counterfeitReportId: id },
      sms: true,
    })));
    return row;
  });
  scheduleSmsFlush();
  response.status(201).json({ report: report(created) });
}));

router.get("/reports/mine", authenticate, asyncRoute(async (request, response) => {
  const result = await pool.query(
    `SELECT ${reportColumns} FROM counterfeit_reports r ${reportJoins} WHERE r.reporter_id = $1 ORDER BY r.created_at DESC`,
    [request.authUser.id],
  );
  response.json({ items: result.rows.map(report) });
}));

// Government agents see their own district; government staff and admins see everything.
router.get("/reports", authenticate, requireRole(...REPORT_HANDLERS), asyncRoute(async (request, response) => {
  const { limit, offset } = parsePagination(request.query);
  const status = request.query.status ? requireEnum(request.query.status, "status", REPORT_STATUSES) : null;
  let district = request.query.district ? await resolveDistrict(pool, request.query.district) : null;
  if (request.authUser.role === "government_agent") {
    district = request.authUser.district;
  }
  const result = await pool.query(
    `SELECT ${reportColumns} FROM counterfeit_reports r ${reportJoins}
     WHERE ($1::text IS NULL OR r.status = $1) AND ($2::text IS NULL OR r.district = $2)
     ORDER BY r.created_at DESC LIMIT $3 OFFSET $4`,
    [status, district, limit, offset],
  );
  response.json({ items: result.rows.map(report), pagination: { limit, offset } });
}));

router.patch("/reports/:reportId", authenticate, requireRole(...REPORT_HANDLERS), asyncRoute(async (request, response) => {
  const id = requireUuid(request.params.reportId, "reportId");
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["status", "note"]);
  const status = requireEnum(body.status, "status", REPORT_STATUSES.filter((s) => s !== "new"));
  const note = optionalText(body.note, "note", { max: 2000 });

  const updated = await withTransaction(async (client) => {
    const result = await client.query(
      `UPDATE counterfeit_reports
       SET status = $2, resolution_note = COALESCE($3, resolution_note), handled_by = $4, updated_at = NOW()
       WHERE id = $1 AND ($5::text IS NULL OR district = $5)
       RETURNING *`,
      [id, status, note, request.authUser.id,
        request.authUser.role === "government_agent" ? request.authUser.district : null],
    );
    if (result.rowCount === 0) {
      throw new HttpError(404, "Report not found.");
    }
    const row = result.rows[0];
    await notify(client, {
      userId: row.reporter_id,
      type: "counterfeit.updated",
      params: { status, subject: reportSubject(row), note: note ?? "" },
      data: { counterfeitReportId: id },
      sms: ["confirmed", "dismissed"].includes(status),
    });
    return (await client.query(`SELECT ${reportColumns} FROM counterfeit_reports r ${reportJoins} WHERE r.id = $1`, [id])).rows[0];
  });
  scheduleSmsFlush();
  response.json({ report: report(updated) });
}));

// Aggregate data for the agriculture authority: checks and reports per district over a period.
router.get("/stats", authenticate, requireRole(...REPORT_HANDLERS), asyncRoute(async (request, response) => {
  const days = request.query.days === undefined ? 30 : Number(request.query.days);
  if (!Number.isInteger(days) || days < 1 || days > 365) {
    throw new HttpError(400, "days must be an integer between 1 and 365.");
  }

  const checks = await pool.query(
    `SELECT COALESCE(district, 'Unknown') AS district, result, COUNT(*)::int AS count
     FROM verification_checks WHERE created_at >= NOW() - make_interval(days => $1)
     GROUP BY 1, 2 ORDER BY 1, 2`,
    [days],
  );
  const reports = await pool.query(
    `SELECT district, status, COUNT(*)::int AS count
     FROM counterfeit_reports WHERE created_at >= NOW() - make_interval(days => $1)
     GROUP BY 1, 2 ORDER BY 1, 2`,
    [days],
  );
  response.json({ days, checks: checks.rows, reports: reports.rows });
}));

export default router;
