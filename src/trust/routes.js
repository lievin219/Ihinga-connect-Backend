import { randomUUID } from "node:crypto";
import { Router } from "express";
import { pool, withTransaction } from "../db.js";
import { asyncRoute } from "../http.js";
import { authenticate, requireRole } from "../auth/middleware.js";
import { HttpError } from "../auth/errors.js";
import {
  MONEY_PATTERN,
  optionalText,
  optionalUuid,
  parsePagination,
  rejectUnknownFields,
  requireDecimal,
  requireEnum,
  requireInteger,
  requireObject,
  requireText,
  requireUuid,
} from "../lib/validation.js";
import { notify, scheduleSmsFlush } from "../notifications/service.js";
import { createPayout, schedulePayoutProcessing } from "../payments/service.js";
import "./messages.js";

const router = Router();
const CATEGORIES = ["quality", "missing_quantity", "damage", "delay", "loss", "payment", "other"];
const DISPUTE_WINDOW_DAYS = 7;

/** Everyone who took part in an order, keyed by user id, with their role in it. */
async function orderMembers(db, orderId) {
  const order = await db.query("SELECT * FROM group_orders WHERE id = $1", [orderId]);
  if (order.rowCount === 0) {
    throw new HttpError(404, "Group order not found.");
  }

  const members = new Map([[order.rows[0].farmer_id, { role: "farmer", paidRwf: 0 }]]);
  const buyers = await db.query(
    `SELECT buyer_id, status, goods_amount_rwf, transport_share_rwf
     FROM group_order_participants
     WHERE group_order_id = $1 AND status IN ('joined', 'paid', 'refunded')`,
    [orderId],
  );
  for (const buyer of buyers.rows) {
    members.set(buyer.buyer_id, {
      role: "buyer",
      paidRwf: buyer.status === "paid"
        ? Number(buyer.goods_amount_rwf) + Number(buyer.transport_share_rwf ?? 0)
        : 0,
    });
  }
  const job = await db.query(
    "SELECT driver_id FROM transport_jobs WHERE group_order_id = $1 AND driver_id IS NOT NULL AND status <> 'cancelled'",
    [orderId],
  );
  if (job.rows[0]) {
    members.set(job.rows[0].driver_id, { role: "driver", paidRwf: 0 });
  }

  return { order: order.rows[0], members };
}

function rating(row) {
  return {
    id: row.id,
    groupOrderId: row.group_order_id,
    rater: { id: row.rater_id, fullName: row.rater_name },
    rateeId: row.ratee_id,
    rateeRole: row.ratee_role,
    score: row.score,
    comment: row.comment,
    createdAt: row.created_at,
  };
}

function dispute(row) {
  return {
    id: row.id,
    groupOrderId: row.group_order_id,
    cropName: row.crop_name,
    openedBy: { id: row.opened_by, fullName: row.opener_name },
    againstUserId: row.against_user_id,
    category: row.category,
    description: row.description,
    status: row.status,
    resolutionNote: row.resolution_note,
    refund: row.refund_amount_rwf === null
      ? null
      : { userId: row.refund_user_id, amountRwf: row.refund_amount_rwf },
    resolvedAt: row.resolved_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const disputeColumns = "d.*, o.crop_name, u.full_name AS opener_name";
const disputeJoins = "JOIN group_orders o ON o.id = d.group_order_id JOIN users u ON u.id = d.opened_by";

router.use(authenticate);

// ---- Ratings ----

router.post("/orders/:orderId/ratings", asyncRoute(async (request, response) => {
  const orderId = requireUuid(request.params.orderId, "orderId");
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["rateeId", "score", "comment"]);
  const rateeId = requireUuid(body.rateeId, "rateeId");
  const score = requireInteger(body.score, "score", { min: 1, max: 5 });
  const comment = optionalText(body.comment, "comment", { max: 500 });

  const { order, members } = await orderMembers(pool, orderId);
  if (order.status !== "delivered") {
    throw new HttpError(409, "Ratings open once the order has been delivered.");
  }
  if (!members.has(request.authUser.id)) {
    throw new HttpError(404, "Group order not found.");
  }
  if (rateeId === request.authUser.id || !members.has(rateeId)) {
    throw new HttpError(400, "You can rate the farmer, buyers or driver of this order, but not yourself.");
  }

  const result = await pool.query(
    `INSERT INTO ratings (id, group_order_id, rater_id, ratee_id, ratee_role, score, comment)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (group_order_id, rater_id, ratee_id) DO NOTHING
     RETURNING *`,
    [randomUUID(), orderId, request.authUser.id, rateeId, members.get(rateeId).role, score, comment],
  );
  if (result.rowCount === 0) {
    throw new HttpError(409, "You have already rated this person for this order.");
  }

  response.status(201).json({ rating: rating({ ...result.rows[0], rater_name: request.authUser.full_name }) });
}));

router.get("/orders/:orderId/ratings", asyncRoute(async (request, response) => {
  const orderId = requireUuid(request.params.orderId, "orderId");
  const { members } = await orderMembers(pool, orderId);
  if (!members.has(request.authUser.id) && request.authUser.role !== "admin") {
    throw new HttpError(404, "Group order not found.");
  }

  const result = await pool.query(
    `SELECT r.*, u.full_name AS rater_name
     FROM ratings r JOIN users u ON u.id = r.rater_id
     WHERE r.group_order_id = $1 ORDER BY r.created_at`,
    [orderId],
  );
  response.json({ items: result.rows.map(rating) });
}));

// Shared trust record: ratings plus who delivered, paid and fulfilled their orders.
router.get("/users/:userId", asyncRoute(async (request, response) => {
  const userId = requireUuid(request.params.userId, "userId");
  const user = await pool.query(
    "SELECT id, full_name, district, role, created_at FROM users WHERE id = $1 AND is_active = TRUE",
    [userId],
  );
  if (user.rowCount === 0) {
    throw new HttpError(404, "User not found.");
  }

  const [ratings, farmer, buyer, driver, disputes, recent] = await Promise.all([
    pool.query(
      `SELECT ratee_role, COUNT(*)::int AS count, ROUND(AVG(score), 2) AS average
       FROM ratings WHERE ratee_id = $1 GROUP BY ratee_role`,
      [userId],
    ),
    pool.query(
      `SELECT COUNT(*) FILTER (WHERE status = 'delivered')::int AS delivered,
              COUNT(*) FILTER (WHERE status = 'cancelled' AND confirmed_at IS NOT NULL)::int AS cancelled_after_confirming
       FROM group_orders WHERE farmer_id = $1`,
      [userId],
    ),
    pool.query(
      `SELECT COUNT(*) FILTER (WHERE p.status IN ('paid', 'refunded'))::int AS paid,
              COUNT(*) FILTER (WHERE p.status = 'joined' AND o.status = 'cancelled')::int AS unpaid_when_cancelled
       FROM group_order_participants p JOIN group_orders o ON o.id = p.group_order_id
       WHERE p.buyer_id = $1`,
      [userId],
    ),
    pool.query(
      `SELECT COUNT(*) FILTER (WHERE status = 'delivered')::int AS delivered,
              COUNT(*) FILTER (WHERE status = 'delivered' AND delivered_at::date <= scheduled_date + 1)::int AS on_time,
              (SELECT COUNT(*)::int FROM driver_no_shows WHERE driver_id = $1 AND kind = 'no_show') AS no_shows,
              (SELECT COUNT(*)::int FROM driver_no_shows WHERE driver_id = $1 AND kind = 'late_withdrawal') AS late_withdrawals
       FROM transport_jobs WHERE driver_id = $1`,
      [userId],
    ),
    pool.query(
      `SELECT COUNT(*) FILTER (WHERE status = 'resolved')::int AS upheld_against
       FROM disputes WHERE against_user_id = $1`,
      [userId],
    ),
    pool.query(
      `SELECT r.*, u.full_name AS rater_name
       FROM ratings r JOIN users u ON u.id = r.rater_id
       WHERE r.ratee_id = $1 AND r.comment IS NOT NULL
       ORDER BY r.created_at DESC LIMIT 10`,
      [userId],
    ),
  ]);

  response.json({
    user: {
      id: user.rows[0].id,
      fullName: user.rows[0].full_name,
      district: user.rows[0].district,
      role: user.rows[0].role,
      memberSince: user.rows[0].created_at,
    },
    ratings: Object.fromEntries(ratings.rows.map((row) => [row.ratee_role, { count: row.count, average: row.average }])),
    asFarmer: {
      ordersDelivered: farmer.rows[0].delivered,
      ordersCancelledAfterConfirming: farmer.rows[0].cancelled_after_confirming,
    },
    asBuyer: {
      ordersPaid: buyer.rows[0].paid,
      ordersLeftUnpaid: buyer.rows[0].unpaid_when_cancelled,
    },
    asDriver: {
      deliveries: driver.rows[0].delivered,
      onTimeDeliveries: driver.rows[0].on_time,
      missedPickups: driver.rows[0].no_shows,
      lateWithdrawals: driver.rows[0].late_withdrawals,
    },
    disputesUpheldAgainst: disputes.rows[0].upheld_against,
    recentReviews: recent.rows.map(rating),
  });
}));

// ---- Disputes ----

router.post("/orders/:orderId/disputes", asyncRoute(async (request, response) => {
  const orderId = requireUuid(request.params.orderId, "orderId");
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["category", "description", "againstUserId"]);
  const category = requireEnum(body.category, "category", CATEGORIES);
  const description = requireText(body.description, "description", { min: 10, max: 2000 });
  const againstUserId = optionalUuid(body.againstUserId, "againstUserId");

  const created = await withTransaction(async (client) => {
    const { order, members } = await orderMembers(client, orderId);
    if (!members.has(request.authUser.id)) {
      throw new HttpError(404, "Group order not found.");
    }
    if (order.status === "open") {
      throw new HttpError(409, "Disputes can be opened once the farmer has confirmed the order.");
    }
    if (order.delivered_at && order.delivered_at < new Date(Date.now() - DISPUTE_WINDOW_DAYS * 86400 * 1000)) {
      throw new HttpError(409, `Disputes must be opened within ${DISPUTE_WINDOW_DAYS} days of delivery.`);
    }
    if (againstUserId && (!members.has(againstUserId) || againstUserId === request.authUser.id)) {
      throw new HttpError(400, "againstUserId must be another member of this order.");
    }

    const id = randomUUID();
    await client.query(
      `INSERT INTO disputes (id, group_order_id, opened_by, against_user_id, category, description)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, orderId, request.authUser.id, againstUserId, category, description],
    );

    const admins = await client.query("SELECT id FROM users WHERE role = 'admin' AND is_active = TRUE");
    await notify(client, admins.rows.map((admin) => ({
      userId: admin.id,
      type: "dispute.opened",
      params: { category, crop: order.crop_name },
      data: { disputeId: id, groupOrderId: orderId },
    })));
    if (againstUserId) {
      await notify(client, {
        userId: againstUserId,
        type: "dispute.against",
        params: { category, crop: order.crop_name },
        data: { disputeId: id, groupOrderId: orderId },
        sms: true,
      });
    }

    const row = await client.query(`SELECT ${disputeColumns} FROM disputes d ${disputeJoins} WHERE d.id = $1`, [id]);
    return row.rows[0];
  });

  scheduleSmsFlush();
  response.status(201).json({ dispute: dispute(created) });
}));

router.get("/disputes/mine", asyncRoute(async (request, response) => {
  const result = await pool.query(
    `SELECT ${disputeColumns} FROM disputes d ${disputeJoins}
     WHERE d.opened_by = $1 OR d.against_user_id = $1
     ORDER BY d.created_at DESC`,
    [request.authUser.id],
  );
  response.json({ items: result.rows.map(dispute) });
}));

router.get("/disputes", requireRole("admin"), asyncRoute(async (request, response) => {
  const { limit, offset } = parsePagination(request.query);
  const status = request.query.status === undefined
    ? null
    : requireEnum(request.query.status, "status", ["open", "under_review", "resolved", "rejected"]);
  const result = await pool.query(
    `SELECT ${disputeColumns} FROM disputes d ${disputeJoins}
     WHERE ($1::text IS NULL OR d.status = $1)
     ORDER BY d.created_at, d.id
     LIMIT $2 OFFSET $3`,
    [status, limit, offset],
  );
  response.json({ items: result.rows.map(dispute), pagination: { limit, offset } });
}));

router.get("/disputes/:disputeId", asyncRoute(async (request, response) => {
  const id = requireUuid(request.params.disputeId, "disputeId");
  const result = await pool.query(`SELECT ${disputeColumns} FROM disputes d ${disputeJoins} WHERE d.id = $1`, [id]);
  const row = result.rows[0];
  const user = request.authUser;
  if (!row || (row.opened_by !== user.id && row.against_user_id !== user.id && user.role !== "admin")) {
    throw new HttpError(404, "Dispute not found.");
  }

  response.json({ dispute: dispute(row) });
}));

// Admin decision. A refund is paid to a buyer of the order from platform funds,
// capped at what that buyer paid, because escrow may already have been released.
router.post("/disputes/:disputeId/review", requireRole("admin"), asyncRoute(async (request, response) => {
  const id = requireUuid(request.params.disputeId, "disputeId");
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["status", "note", "refund"]);
  const status = requireEnum(body.status, "status", ["under_review", "resolved", "rejected"]);
  const note = optionalText(body.note, "note", { max: 2000 });
  let refund = null;
  if (body.refund !== undefined && body.refund !== null) {
    if (status !== "resolved") {
      throw new HttpError(400, "A refund can only be given when resolving a dispute.");
    }
    const refundBody = requireObject(body.refund);
    rejectUnknownFields(refundBody, ["userId", "amountRwf"]);
    refund = {
      userId: requireUuid(refundBody.userId, "refund.userId"),
      amountRwf: requireDecimal(refundBody.amountRwf, "refund.amountRwf", MONEY_PATTERN),
    };
  }

  const updated = await withTransaction(async (client) => {
    const locked = await client.query("SELECT * FROM disputes WHERE id = $1 FOR UPDATE", [id]);
    const current = locked.rows[0];
    if (!current) {
      throw new HttpError(404, "Dispute not found.");
    }
    if (["resolved", "rejected"].includes(current.status)) {
      throw new HttpError(409, "This dispute is already closed.");
    }

    if (refund) {
      const { members } = await orderMembers(client, current.group_order_id);
      const member = members.get(refund.userId);
      if (!member || member.role !== "buyer") {
        throw new HttpError(400, "Refunds go to a buyer of this order.");
      }
      if (Number(refund.amountRwf) > member.paidRwf) {
        throw new HttpError(400, `The refund cannot exceed what the buyer paid (${member.paidRwf} RWF).`);
      }
      await createPayout(client, {
        payeeId: refund.userId,
        amountRwf: refund.amountRwf,
        kind: "refund",
        purpose: "dispute",
        referenceId: id,
      });
    }

    const closing = status !== "under_review";
    await client.query(
      `UPDATE disputes
       SET status = $2, resolution_note = COALESCE($3, resolution_note),
           refund_user_id = $4, refund_amount_rwf = $5,
           resolved_by = CASE WHEN $6 THEN $7::uuid ELSE resolved_by END,
           resolved_at = CASE WHEN $6 THEN NOW() ELSE resolved_at END,
           updated_at = NOW()
       WHERE id = $1`,
      [id, status, note, refund?.userId ?? null, refund?.amountRwf ?? null, closing, request.authUser.id],
    );

    const order = await client.query("SELECT crop_name FROM group_orders WHERE id = $1", [current.group_order_id]);
    await notify(client, [current.opened_by, current.against_user_id].filter(Boolean).map((userId) => ({
      userId,
      type: "dispute.updated",
      params: { status, crop: order.rows[0].crop_name, note: note ?? "" },
      data: { disputeId: id },
      sms: closing,
    })));

    const row = await client.query(`SELECT ${disputeColumns} FROM disputes d ${disputeJoins} WHERE d.id = $1`, [id]);
    return row.rows[0];
  });

  scheduleSmsFlush();
  schedulePayoutProcessing();
  response.json({ dispute: dispute(updated) });
}));

export default router;
