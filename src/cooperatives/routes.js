import { randomUUID } from "node:crypto";
import { Router } from "express";
import { pool, withTransaction } from "../db.js";
import { asyncRoute } from "../http.js";
import { authenticate, requireRole } from "../auth/middleware.js";
import { HttpError } from "../auth/errors.js";
import { cropListing, publicListingColumns, publicListingJoins } from "../crops/routes.js";
import { isKilogramUnit } from "../crops/validation.js";
import { resolveDistrict } from "../lib/districts.js";
import {
  MONEY_PATTERN,
  optionalDate,
  optionalDecimal,
  optionalText,
  parsePagination,
  rejectUnknownFields,
  requireBoolean,
  requireDecimal,
  requireEnum,
  requireObject,
  requireText,
  requireUuid,
} from "../lib/validation.js";
import { membership, requireActiveMember, requireManager } from "./service.js";

const router = Router();

function cooperative(row) {
  return {
    id: row.id,
    name: row.name,
    district: row.district,
    registrationNumber: row.registration_number,
    description: row.description,
    isVerified: row.is_verified,
    memberCount: row.member_count,
    createdAt: row.created_at,
  };
}

const coopColumns = `
  c.*, (SELECT COUNT(*)::int FROM cooperative_members m WHERE m.cooperative_id = c.id AND m.status = 'active') AS member_count
`;

async function loadCooperative(db, id) {
  const result = await db.query(`SELECT ${coopColumns} FROM cooperatives c WHERE c.id = $1`, [id]);
  if (result.rowCount === 0) {
    throw new HttpError(404, "Cooperative not found.");
  }

  return result.rows[0];
}

router.use(authenticate);

router.get("/", asyncRoute(async (request, response) => {
  const { limit, offset } = parsePagination(request.query);
  const district = request.query.district ? await resolveDistrict(pool, request.query.district) : null;
  const search = request.query.search ? requireText(request.query.search, "search", { max: 100 }) : null;
  const result = await pool.query(
    `SELECT ${coopColumns} FROM cooperatives c
     WHERE ($1::text IS NULL OR c.district = $1) AND ($2::text IS NULL OR c.name ILIKE '%' || $2 || '%')
     ORDER BY c.is_verified DESC, c.name LIMIT $3 OFFSET $4`,
    [district, search, limit, offset],
  );
  response.json({ items: result.rows.map(cooperative), pagination: { limit, offset } });
}));

router.get("/mine", asyncRoute(async (request, response) => {
  const result = await pool.query(
    `SELECT ${coopColumns}, m.role AS my_role, m.status AS my_status
     FROM cooperatives c JOIN cooperative_members m ON m.cooperative_id = c.id AND m.user_id = $1
     WHERE m.status IN ('pending', 'active')
     ORDER BY c.name`,
    [request.authUser.id],
  );
  response.json({
    items: result.rows.map((row) => ({ ...cooperative(row), myRole: row.my_role, myStatus: row.my_status })),
  });
}));

router.post("/", requireRole("farmer"), asyncRoute(async (request, response) => {
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["name", "district", "registrationNumber", "description"]);
  const id = randomUUID();
  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO cooperatives (id, name, district, registration_number, description, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        id,
        requireText(body.name, "name", { min: 2, max: 160 }),
        await resolveDistrict(client, body.district ?? request.authUser.district),
        optionalText(body.registrationNumber, "registrationNumber", { max: 64 }),
        optionalText(body.description, "description", { max: 1000 }),
        request.authUser.id,
      ],
    );
    await client.query(
      `INSERT INTO cooperative_members (cooperative_id, user_id, role, status, joined_at)
       VALUES ($1, $2, 'manager', 'active', NOW())`,
      [id, request.authUser.id],
    );
  });
  response.status(201).json({ cooperative: cooperative(await loadCooperative(pool, id)) });
}));

router.get("/:cooperativeId", asyncRoute(async (request, response) => {
  const id = requireUuid(request.params.cooperativeId, "cooperativeId");
  const row = await loadCooperative(pool, id);
  const mine = await membership(pool, id, request.authUser.id);
  response.json({
    cooperative: cooperative(row),
    myMembership: mine && ["pending", "active"].includes(mine.status) ? mine : null,
  });
}));

router.patch("/:cooperativeId", asyncRoute(async (request, response) => {
  const id = requireUuid(request.params.cooperativeId, "cooperativeId");
  await requireManager(pool, id, request.authUser);
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["name", "registrationNumber", "description"]);
  const updates = {};
  if (Object.hasOwn(body, "name")) updates.name = requireText(body.name, "name", { min: 2, max: 160 });
  if (Object.hasOwn(body, "registrationNumber")) {
    updates.registration_number = optionalText(body.registrationNumber, "registrationNumber", { max: 64 });
  }
  if (Object.hasOwn(body, "description")) updates.description = optionalText(body.description, "description", { max: 1000 });
  const entries = Object.entries(updates);
  if (entries.length === 0) {
    throw new HttpError(400, "At least one cooperative field is required.");
  }

  await pool.query(
    `UPDATE cooperatives SET ${entries.map(([column], index) => `${column} = $${index + 1}`).join(", ")},
       updated_at = NOW()
     WHERE id = $${entries.length + 1}`,
    [...entries.map(([, value]) => value), id],
  );
  response.json({ cooperative: cooperative(await loadCooperative(pool, id)) });
}));

router.post("/:cooperativeId/verify", requireRole("admin"), asyncRoute(async (request, response) => {
  const id = requireUuid(request.params.cooperativeId, "cooperativeId");
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["isVerified"]);
  const result = await pool.query(
    "UPDATE cooperatives SET is_verified = $2, updated_at = NOW() WHERE id = $1",
    [id, requireBoolean(body.isVerified, "isVerified")],
  );
  if (result.rowCount === 0) {
    throw new HttpError(404, "Cooperative not found.");
  }

  response.json({ cooperative: cooperative(await loadCooperative(pool, id)) });
}));

// ---- Membership ----

router.post("/:cooperativeId/join", requireRole("farmer"), asyncRoute(async (request, response) => {
  const id = requireUuid(request.params.cooperativeId, "cooperativeId");
  await loadCooperative(pool, id);
  const result = await pool.query(
    `INSERT INTO cooperative_members (cooperative_id, user_id) VALUES ($1, $2)
     ON CONFLICT (cooperative_id, user_id) DO UPDATE SET status = 'pending', role = 'member'
     WHERE cooperative_members.status IN ('left', 'removed')
     RETURNING status`,
    [id, request.authUser.id],
  );
  if (result.rowCount === 0) {
    throw new HttpError(409, "You have already asked to join or are a member.");
  }

  response.status(202).json({ status: "pending" });
}));

router.post("/:cooperativeId/leave", asyncRoute(async (request, response) => {
  const id = requireUuid(request.params.cooperativeId, "cooperativeId");
  const managers = await pool.query(
    "SELECT user_id FROM cooperative_members WHERE cooperative_id = $1 AND role = 'manager' AND status = 'active'",
    [id],
  );
  if (managers.rowCount === 1 && managers.rows[0].user_id === request.authUser.id) {
    throw new HttpError(409, "Name another manager before you leave.");
  }

  const result = await pool.query(
    `UPDATE cooperative_members SET status = 'left'
     WHERE cooperative_id = $1 AND user_id = $2 AND status IN ('pending', 'active')`,
    [id, request.authUser.id],
  );
  if (result.rowCount === 0) {
    throw new HttpError(404, "You are not a member of this cooperative.");
  }

  response.status(204).end();
}));

router.get("/:cooperativeId/members", asyncRoute(async (request, response) => {
  const id = requireUuid(request.params.cooperativeId, "cooperativeId");
  const mine = await requireActiveMember(pool, id, request.authUser);
  const isManager = mine?.role === "manager" || request.authUser.role === "admin";
  const result = await pool.query(
    `SELECT m.user_id, m.role, m.status, m.joined_at, u.full_name, u.district, u.phone
     FROM cooperative_members m JOIN users u ON u.id = m.user_id
     WHERE m.cooperative_id = $1 AND m.status IN ('active', 'pending')
     ORDER BY m.role, u.full_name`,
    [id],
  );
  response.json({
    items: result.rows
      .filter((row) => isManager || row.status === "active")
      .map((row) => ({
        userId: row.user_id,
        fullName: row.full_name,
        district: row.district,
        role: row.role,
        status: row.status,
        joinedAt: row.joined_at,
        ...(isManager ? { phone: row.phone } : {}),
      })),
  });
}));

router.post("/:cooperativeId/members/:userId", asyncRoute(async (request, response) => {
  const id = requireUuid(request.params.cooperativeId, "cooperativeId");
  const userId = requireUuid(request.params.userId, "userId");
  await requireManager(pool, id, request.authUser);
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["action", "role"]);
  const action = requireEnum(body.action, "action", ["approve", "remove", "set_role"]);
  if (userId === request.authUser.id && action !== "approve") {
    throw new HttpError(409, "Managers cannot remove or demote themselves; ask another manager.");
  }

  let result;
  if (action === "approve") {
    result = await pool.query(
      `UPDATE cooperative_members SET status = 'active', joined_at = NOW()
       WHERE cooperative_id = $1 AND user_id = $2 AND status = 'pending'`,
      [id, userId],
    );
  } else if (action === "remove") {
    result = await pool.query(
      `UPDATE cooperative_members SET status = 'removed'
       WHERE cooperative_id = $1 AND user_id = $2 AND status IN ('pending', 'active')`,
      [id, userId],
    );
  } else {
    result = await pool.query(
      `UPDATE cooperative_members SET role = $3
       WHERE cooperative_id = $1 AND user_id = $2 AND status = 'active'`,
      [id, userId, requireEnum(body.role, "role", ["manager", "member"])],
    );
  }
  if (result.rowCount === 0) {
    throw new HttpError(404, "Member not found in a state that allows this action.");
  }

  response.status(204).end();
}));

// ---- Shared sale listings ----

router.post("/:cooperativeId/listings", requireRole("farmer"), asyncRoute(async (request, response) => {
  const id = requireUuid(request.params.cooperativeId, "cooperativeId");
  await requireManager(pool, id, request.authUser);
  const body = requireObject(request.body);
  rejectUnknownFields(body, [
    "cropName", "unit", "unitWeightKg", "pricePerUnitRwf", "qualityGrade", "availableFrom", "district",
    "description", "isPerishable", "contributions",
  ]);
  if (!Array.isArray(body.contributions) || body.contributions.length < 1 || body.contributions.length > 200) {
    throw new HttpError(400, "contributions must list 1 to 200 members with their quantity.");
  }

  const unit = requireText(body.unit, "unit", { max: 32 });
  const unitWeightKg = isKilogramUnit(unit) ? "1" : requireDecimal(body.unitWeightKg, "unitWeightKg");
  const contributions = body.contributions.map((entry, index) => {
    const item = requireObject(entry);
    return {
      farmerId: requireUuid(item.farmerId, `contributions[${index}].farmerId`),
      quantity: requireDecimal(item.quantity, `contributions[${index}].quantity`),
    };
  });
  if (new Set(contributions.map((c) => c.farmerId)).size !== contributions.length) {
    throw new HttpError(400, "Each member can appear only once in contributions.");
  }
  const total = contributions.reduce((sum, c) => sum + Number(c.quantity), 0);
  const grade = body.qualityGrade === undefined || body.qualityGrade === null
    ? null
    : requireEnum(String(body.qualityGrade).toUpperCase(), "qualityGrade", ["A", "B", "C"]);

  const listingId = await withTransaction(async (client) => {
    const active = await client.query(
      `SELECT user_id FROM cooperative_members
       WHERE cooperative_id = $1 AND status = 'active' AND user_id = ANY($2::uuid[])`,
      [id, contributions.map((c) => c.farmerId)],
    );
    if (active.rowCount !== contributions.length) {
      throw new HttpError(400, "Every contributor must be an active member of the cooperative.");
    }

    const coop = await loadCooperative(client, id);
    const newId = randomUUID();
    await client.query(
      `INSERT INTO crop_listings (
         id, farmer_id, cooperative_id, crop_name, quantity_available, unit, unit_weight_kg, price_per_unit_rwf,
         quality_grade, available_from, district, description, is_perishable
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, COALESCE($10::date, CURRENT_DATE), $11, $12, $13)`,
      [
        newId,
        request.authUser.id,
        id,
        requireText(body.cropName, "cropName", { max: 100 }),
        total.toFixed(3),
        unit,
        unitWeightKg,
        optionalDecimal(body.pricePerUnitRwf, "pricePerUnitRwf", MONEY_PATTERN),
        grade,
        optionalDate(body.availableFrom, "availableFrom"),
        body.district ? await resolveDistrict(client, body.district) : coop.district,
        optionalText(body.description, "description", { max: 1000 }),
        body.isPerishable === undefined ? false : requireBoolean(body.isPerishable, "isPerishable"),
      ],
    );
    for (const contribution of contributions) {
      await client.query(
        "INSERT INTO listing_contributions (listing_id, farmer_id, quantity) VALUES ($1, $2, $3)",
        [newId, contribution.farmerId, contribution.quantity],
      );
    }
    return newId;
  });

  const listing = await pool.query(
    `SELECT ${publicListingColumns} FROM crop_listings c ${publicListingJoins} WHERE c.id = $1`,
    [listingId],
  );
  response.status(201).json({ listing: { ...cropListing(listing.rows[0]), contributions } });
}));

router.get("/:cooperativeId/listings", asyncRoute(async (request, response) => {
  const id = requireUuid(request.params.cooperativeId, "cooperativeId");
  await requireActiveMember(pool, id, request.authUser);
  const listings = await pool.query(
    `SELECT ${publicListingColumns} FROM crop_listings c ${publicListingJoins}
     WHERE c.cooperative_id = $1 ORDER BY c.created_at DESC`,
    [id],
  );
  const contributions = await pool.query(
    `SELECT lc.listing_id, lc.farmer_id, lc.quantity, u.full_name
     FROM listing_contributions lc JOIN users u ON u.id = lc.farmer_id
     JOIN crop_listings c ON c.id = lc.listing_id
     WHERE c.cooperative_id = $1`,
    [id],
  );
  response.json({
    items: listings.rows.map((row) => ({
      ...cropListing(row),
      contributions: contributions.rows
        .filter((c) => c.listing_id === row.id)
        .map((c) => ({ farmerId: c.farmer_id, fullName: c.full_name, quantity: c.quantity })),
    })),
  });
}));

// Manager overview: members, shared listings, orders and money paid out to members.
router.get("/:cooperativeId/dashboard", asyncRoute(async (request, response) => {
  const id = requireUuid(request.params.cooperativeId, "cooperativeId");
  if (request.authUser.role !== "admin") {
    await requireManager(pool, id, request.authUser);
  }

  const [members, listings, orders, payouts] = await Promise.all([
    pool.query(
      `SELECT status, COUNT(*)::int AS count FROM cooperative_members WHERE cooperative_id = $1 GROUP BY status`,
      [id],
    ),
    pool.query(
      `SELECT COUNT(*) FILTER (WHERE is_available)::int AS available,
              COUNT(*)::int AS total
       FROM crop_listings WHERE cooperative_id = $1`,
      [id],
    ),
    pool.query(
      `SELECT o.status, COUNT(*)::int AS count,
              COALESCE(SUM((SELECT SUM(p.goods_amount_rwf) FROM group_order_participants p
                            WHERE p.group_order_id = o.id AND p.status = 'paid')), 0) AS goods_rwf
       FROM group_orders o JOIN crop_listings c ON c.id = o.listing_id
       WHERE c.cooperative_id = $1
       GROUP BY o.status`,
      [id],
    ),
    pool.query(
      `SELECT u.id, u.full_name, COALESCE(SUM(po.amount_rwf), 0) AS total_rwf
       FROM payouts po
       JOIN group_orders o ON o.id = po.reference_id AND po.purpose = 'group_order'
       JOIN crop_listings c ON c.id = o.listing_id
       JOIN users u ON u.id = po.payee_id
       WHERE c.cooperative_id = $1 AND po.kind = 'sale_proceeds' AND po.status <> 'failed'
       GROUP BY u.id, u.full_name
       ORDER BY total_rwf DESC`,
      [id],
    ),
  ]);

  const ordersByStatus = Object.fromEntries(orders.rows.map((row) => [row.status, row.count]));
  response.json({
    members: Object.fromEntries(members.rows.map((row) => [row.status, row.count])),
    listings: listings.rows[0],
    orders: ordersByStatus,
    salesDeliveredRwf: orders.rows.find((row) => row.status === "delivered")?.goods_rwf ?? "0",
    memberEarnings: payouts.rows.map((row) => ({ userId: row.id, fullName: row.full_name, totalRwf: row.total_rwf })),
  });
}));

export default router;
