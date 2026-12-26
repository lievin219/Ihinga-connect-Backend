import { randomUUID } from "node:crypto";
import { Router } from "express";
import { pool, withTransaction } from "../db.js";
import { asyncRoute } from "../http.js";
import { authenticate, requireRole } from "../auth/middleware.js";
import { HttpError } from "../auth/errors.js";
import { publicPayment, publicPayout } from "../payments/service.js";
import {
  optionalText,
  parsePagination,
  rejectUnknownFields,
  requireBoolean,
  requireEnum,
  requireObject,
  requireText,
  requireUuid,
} from "../lib/validation.js";

const router = Router();
const ROLES = ["farmer", "customer", "driver", "input_seller", "agronomist", "government_agent", "government", "admin"];

async function recordAction(client, adminId, action, targetType, targetId, details = {}) {
  await client.query(
    `INSERT INTO admin_actions (id, admin_id, action, target_type, target_id, details)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [randomUUID(), adminId, action, targetType, targetId, JSON.stringify(details)],
  );
}

function countsByKey(rows, key = "key") {
  return Object.fromEntries(rows.map((row) => [row[key], row.count]));
}

router.use(authenticate);

// Aggregate, anonymised figures for government staff and admins.
router.get("/stats", requireRole("admin", "government"), asyncRoute(async (request, response) => {
  const [farmers, listings, delivered, reports, checks] = await Promise.all([
    pool.query(
      `SELECT district, COUNT(*)::int AS count FROM users
       WHERE role = 'farmer' AND is_active GROUP BY district ORDER BY district`,
    ),
    pool.query(
      `SELECT INITCAP(LOWER(crop_name)) AS crop, COUNT(*)::int AS listings,
              ROUND(SUM(quantity_available * COALESCE(unit_weight_kg, 0))) AS available_kg
       FROM crop_listings WHERE is_available GROUP BY LOWER(crop_name) ORDER BY available_kg DESC NULLS LAST LIMIT 50`,
    ),
    pool.query(
      `SELECT INITCAP(LOWER(o.crop_name)) AS crop, COUNT(*)::int AS orders,
              ROUND(SUM(p.quantity * o.unit_weight_kg)) AS delivered_kg,
              ROUND(SUM(p.goods_amount_rwf)) AS value_rwf
       FROM group_orders o JOIN group_order_participants p ON p.group_order_id = o.id AND p.status = 'paid'
       WHERE o.status = 'delivered' AND o.delivered_at >= NOW() - INTERVAL '90 days'
       GROUP BY LOWER(o.crop_name) ORDER BY delivered_kg DESC LIMIT 50`,
    ),
    pool.query(
      `SELECT district, status, COUNT(*)::int AS count FROM counterfeit_reports
       WHERE created_at >= NOW() - INTERVAL '90 days' GROUP BY district, status ORDER BY district`,
    ),
    pool.query(
      `SELECT result AS key, COUNT(*)::int AS count FROM verification_checks
       WHERE created_at >= NOW() - INTERVAL '90 days' GROUP BY result`,
    ),
  ]);

  response.json({
    farmersByDistrict: farmers.rows,
    availableByCrop: listings.rows,
    deliveredLast90DaysByCrop: delivered.rows,
    counterfeitReportsLast90Days: reports.rows,
    productChecksLast90Days: countsByKey(checks.rows),
  });
}));

router.use(requireRole("admin"));

router.get("/overview", asyncRoute(async (request, response) => {
  const [users, orders, gmv, escrow, queues] = await Promise.all([
    pool.query("SELECT role AS key, COUNT(*)::int AS count FROM users WHERE is_active GROUP BY role"),
    pool.query("SELECT status AS key, COUNT(*)::int AS count FROM group_orders GROUP BY status"),
    pool.query(
      `SELECT COALESCE(SUM(p.goods_amount_rwf), 0) AS goods, COALESCE(SUM(p.transport_share_rwf), 0) AS transport
       FROM group_orders o JOIN group_order_participants p ON p.group_order_id = o.id AND p.status = 'paid'
       WHERE o.status = 'delivered' AND o.delivered_at >= NOW() - INTERVAL '30 days'`,
    ),
    pool.query(
      `SELECT
         (SELECT COALESCE(SUM(amount_rwf), 0) FROM payments WHERE status = 'succeeded') AS collected,
         (SELECT COALESCE(SUM(amount_rwf), 0) FROM payouts WHERE status <> 'failed' AND purpose = 'group_order') AS paid_out,
         (SELECT COALESCE(SUM(amount_rwf), 0) FROM payouts WHERE status <> 'failed' AND purpose <> 'group_order') AS platform_refunds`,
    ),
    pool.query(
      `SELECT
         (SELECT COUNT(*) FROM driver_profiles WHERE verification_status = 'pending')::int AS drivers_pending,
         (SELECT COUNT(*) FROM seller_profiles WHERE verification_status = 'pending')::int AS sellers_pending,
         (SELECT COUNT(*) FROM disputes WHERE status IN ('open', 'under_review'))::int AS disputes_open,
         (SELECT COUNT(*) FROM counterfeit_reports WHERE status IN ('new', 'investigating'))::int AS counterfeit_reports_open,
         (SELECT COUNT(*) FROM questions WHERE status = 'escalated')::int AS questions_waiting,
         (SELECT COUNT(*) FROM advice_articles WHERE status = 'draft')::int AS articles_to_review,
         (SELECT COUNT(*) FROM payouts WHERE status = 'failed')::int AS payouts_failed,
         (SELECT COUNT(*) FROM transport_jobs WHERE status = 'open' AND scheduled_date < CURRENT_DATE)::int AS overdue_open_jobs,
         (SELECT COUNT(*) FROM notifications WHERE sms_status = 'failed')::int AS sms_failed`,
    ),
  ]);

  const collected = Number(escrow.rows[0].collected);
  const paidOut = Number(escrow.rows[0].paid_out);
  response.json({
    activeUsersByRole: countsByKey(users.rows),
    groupOrdersByStatus: countsByKey(orders.rows),
    last30Days: { goodsDeliveredRwf: gmv.rows[0].goods, transportDeliveredRwf: gmv.rows[0].transport },
    escrow: {
      collectedRwf: collected,
      paidOutRwf: paidOut,
      heldRwf: collected - paidOut,
      platformFundedRefundsRwf: Number(escrow.rows[0].platform_refunds),
    },
    queues: queues.rows[0],
  });
}));

router.get("/users", asyncRoute(async (request, response) => {
  const { limit, offset } = parsePagination(request.query);
  const role = request.query.role ? requireEnum(request.query.role, "role", ROLES) : null;
  const search = request.query.search ? requireText(request.query.search, "search", { max: 100 }) : null;
  const active = request.query.active === undefined ? null : request.query.active === "true";
  const result = await pool.query(
    `SELECT id, full_name, phone, email, district, role, is_active, email_verified_at, created_at,
            password_hash IS NOT NULL AS has_password
     FROM users
     WHERE ($1::text IS NULL OR role = $1)
       AND ($2::text IS NULL OR full_name ILIKE '%' || $2 || '%' OR phone LIKE '%' || $2 || '%' OR email ILIKE '%' || $2 || '%')
       AND ($3::boolean IS NULL OR is_active = $3)
     ORDER BY created_at DESC LIMIT $4 OFFSET $5`,
    [role, search, active, limit, offset],
  );
  response.json({
    items: result.rows.map((row) => ({
      id: row.id,
      fullName: row.full_name,
      phone: row.phone,
      email: row.email,
      district: row.district,
      role: row.role,
      isActive: row.is_active,
      emailVerified: Boolean(row.email_verified_at),
      hasPassword: row.has_password,
      createdAt: row.created_at,
    })),
    pagination: { limit, offset },
  });
}));

// Deactivating also revokes the user's access tokens.
router.patch("/users/:userId", asyncRoute(async (request, response) => {
  const userId = requireUuid(request.params.userId, "userId");
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["isActive", "reason"]);
  const isActive = requireBoolean(body.isActive, "isActive");
  const reason = optionalText(body.reason, "reason", { max: 500 });
  if (userId === request.authUser.id) {
    throw new HttpError(409, "You cannot change your own account status.");
  }

  await withTransaction(async (client) => {
    const result = await client.query(
      `UPDATE users
       SET is_active = $2, auth_version = auth_version + CASE WHEN $2 THEN 0 ELSE 1 END, updated_at = NOW()
       WHERE id = $1`,
      [userId, isActive],
    );
    if (result.rowCount === 0) {
      throw new HttpError(404, "User not found.");
    }
    await recordAction(client, request.authUser.id, isActive ? "user.reactivated" : "user.deactivated", "user", userId, { reason });
  });
  response.status(204).end();
}));

router.patch("/listings/:listingId", asyncRoute(async (request, response) => {
  const listingId = requireUuid(request.params.listingId, "listingId");
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["isAvailable", "note"]);
  const isAvailable = requireBoolean(body.isAvailable, "isAvailable");
  const note = optionalText(body.note, "note", { max: 500 });

  await withTransaction(async (client) => {
    const result = await client.query(
      `UPDATE crop_listings
       SET is_available = $2, moderation_note = $3, moderated_by = $4, moderated_at = NOW(), updated_at = NOW()
       WHERE id = $1`,
      [listingId, isAvailable, note, request.authUser.id],
    );
    if (result.rowCount === 0) {
      throw new HttpError(404, "Listing not found.");
    }
    await recordAction(client, request.authUser.id, isAvailable ? "listing.restored" : "listing.hidden", "listing", listingId, { note });
  });
  response.status(204).end();
}));

router.get("/payments", asyncRoute(async (request, response) => {
  const { limit, offset } = parsePagination(request.query);
  const status = request.query.status ? requireEnum(request.query.status, "status", ["pending", "succeeded", "failed"]) : null;
  const result = await pool.query(
    `SELECT * FROM payments WHERE ($1::text IS NULL OR status = $1)
     ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
    [status, limit, offset],
  );
  response.json({ items: result.rows.map((row) => ({ ...publicPayment(row), payerId: row.payer_id })), pagination: { limit, offset } });
}));

router.get("/payouts", asyncRoute(async (request, response) => {
  const { limit, offset } = parsePagination(request.query);
  const status = request.query.status ? requireEnum(request.query.status, "status", ["pending", "succeeded", "failed"]) : null;
  const result = await pool.query(
    `SELECT * FROM payouts WHERE ($1::text IS NULL OR status = $1)
     ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
    [status, limit, offset],
  );
  response.json({
    items: result.rows.map((row) => ({ ...publicPayout(row), payeeId: row.payee_id, attempts: row.attempts })),
    pagination: { limit, offset },
  });
}));

router.get("/actions", asyncRoute(async (request, response) => {
  const { limit, offset } = parsePagination(request.query);
  const result = await pool.query(
    `SELECT a.*, u.full_name AS admin_name FROM admin_actions a JOIN users u ON u.id = a.admin_id
     ORDER BY a.created_at DESC LIMIT $1 OFFSET $2`,
    [limit, offset],
  );
  response.json({
    items: result.rows.map((row) => ({
      id: row.id,
      admin: { id: row.admin_id, fullName: row.admin_name },
      action: row.action,
      targetType: row.target_type,
      targetId: row.target_id,
      details: row.details,
      createdAt: row.created_at,
    })),
    pagination: { limit, offset },
  });
}));

export default router;
