import { Router } from "express";
import { pool, withTransaction } from "../db.js";
import { asyncRoute } from "../http.js";
import { authenticate, requireRole } from "../auth/middleware.js";
import { HttpError } from "../auth/errors.js";
import { normalizePhone } from "../auth/validation.js";
import { resolveDistrict } from "../lib/districts.js";
import {
  optionalText,
  parsePagination,
  rejectUnknownFields,
  requireDecimal,
  requireObject,
  requireText,
  requireTimestamp,
  requireUuid,
} from "../lib/validation.js";
import { scheduleSmsFlush } from "../notifications/service.js";
import { initiateCollection, publicPayment, schedulePayoutProcessing } from "../payments/service.js";
import {
  cancelGroupOrder,
  confirmGroupOrder,
  createGroupOrder,
  joinGroupOrder,
  leaveGroupOrder,
  lockOrder,
  startParticipantPayment,
} from "./service.js";

const router = Router();

const summaryColumns = `
  o.id, o.listing_id, o.farmer_id, o.created_by, o.crop_name, o.unit, o.unit_weight_kg, o.price_per_unit_rwf,
  o.status, o.closes_at, o.distance_km, o.transport_cost_rwf, o.payment_due_at, o.cancel_reason,
  o.confirmed_at, o.ready_at, o.delivered_at, o.cancelled_at, o.created_at, o.updated_at,
  h.id AS hub_id, h.name AS hub_name, h.district AS hub_district, h.sector AS hub_sector, h.address AS hub_address,
  f.full_name AS farmer_name, COALESCE(c.district, f.district) AS pickup_district,
  (SELECT COUNT(*)::int FROM group_order_participants p
   WHERE p.group_order_id = o.id AND p.status IN ('joined', 'paid')) AS participant_count,
  (SELECT COALESCE(SUM(p.quantity), 0) FROM group_order_participants p
   WHERE p.group_order_id = o.id AND p.status IN ('joined', 'paid')) AS total_quantity,
  c.quantity_available AS listing_quantity_available
`;

const summaryJoins = `
  JOIN delivery_hubs h ON h.id = o.hub_id
  JOIN users f ON f.id = o.farmer_id
  JOIN crop_listings c ON c.id = o.listing_id
`;

function orderSummary(row) {
  return {
    id: row.id,
    listingId: row.listing_id,
    cropName: row.crop_name,
    unit: row.unit,
    unitWeightKg: row.unit_weight_kg,
    pricePerUnitRwf: row.price_per_unit_rwf,
    status: row.status,
    closesAt: row.closes_at,
    participantCount: row.participant_count,
    totalQuantity: row.total_quantity,
    totalWeightKg: (Number(row.total_quantity) * Number(row.unit_weight_kg)).toFixed(3),
    listingQuantityAvailable: row.listing_quantity_available,
    distanceKm: row.distance_km,
    transportCostRwf: row.transport_cost_rwf,
    paymentDueAt: row.payment_due_at,
    cancelReason: row.cancel_reason,
    farmer: { id: row.farmer_id, fullName: row.farmer_name, pickupDistrict: row.pickup_district },
    hub: {
      id: row.hub_id,
      name: row.hub_name,
      district: row.hub_district,
      sector: row.hub_sector,
      address: row.hub_address,
    },
    timeline: {
      createdAt: row.created_at,
      confirmedAt: row.confirmed_at,
      readyAt: row.ready_at,
      deliveredAt: row.delivered_at,
      cancelledAt: row.cancelled_at,
    },
  };
}

async function loadSummary(db, orderId) {
  const result = await db.query(
    `SELECT ${summaryColumns} FROM group_orders o ${summaryJoins} WHERE o.id = $1`,
    [orderId],
  );
  if (result.rowCount === 0) {
    throw new HttpError(404, "Group order not found.");
  }

  return result.rows[0];
}

function validateQuantity(body) {
  return requireDecimal(body.quantity, "quantity");
}

router.use(authenticate);

// Open group orders that buyers can still join.
router.get("/", asyncRoute(async (request, response) => {
  const { limit, offset } = parsePagination(request.query);
  const crop = request.query.crop ? requireText(request.query.crop, "crop", { max: 100 }) : null;
  const hubDistrict = request.query.district ? await resolveDistrict(pool, request.query.district) : null;
  const listingId = request.query.listingId ? requireUuid(request.query.listingId, "listingId") : null;

  const result = await pool.query(
    `SELECT ${summaryColumns}
     FROM group_orders o ${summaryJoins}
     WHERE o.status = 'open'
       AND (o.closes_at IS NULL OR o.closes_at > NOW())
       AND ($1::text IS NULL OR o.crop_name ILIKE $1)
       AND ($2::text IS NULL OR h.district = $2)
       AND ($3::uuid IS NULL OR o.listing_id = $3)
     ORDER BY o.created_at DESC, o.id
     LIMIT $4 OFFSET $5`,
    [crop, hubDistrict, listingId, limit, offset],
  );

  response.json({ items: result.rows.map(orderSummary), pagination: { limit, offset } });
}));

// Orders the user takes part in: as a buyer, or as the farmer selling.
router.get("/mine", asyncRoute(async (request, response) => {
  const { limit, offset } = parsePagination(request.query);
  const result = await pool.query(
    `SELECT ${summaryColumns}
     FROM group_orders o ${summaryJoins}
     WHERE o.farmer_id = $1
        OR EXISTS (SELECT 1 FROM group_order_participants p WHERE p.group_order_id = o.id AND p.buyer_id = $1)
     ORDER BY o.created_at DESC, o.id
     LIMIT $2 OFFSET $3`,
    [request.authUser.id, limit, offset],
  );

  response.json({ items: result.rows.map(orderSummary), pagination: { limit, offset } });
}));

router.get("/:orderId", asyncRoute(async (request, response) => {
  const orderId = requireUuid(request.params.orderId, "orderId");
  const row = await loadSummary(pool, orderId);
  const user = request.authUser;
  const participants = await pool.query(
    `SELECT p.id, p.buyer_id, p.quantity, p.goods_amount_rwf, p.transport_share_rwf, p.status, p.joined_at, p.paid_at,
            u.full_name, u.district
     FROM group_order_participants p JOIN users u ON u.id = p.buyer_id
     WHERE p.group_order_id = $1
     ORDER BY p.joined_at, p.id`,
    [orderId],
  );
  const mine = participants.rows.find((p) => p.buyer_id === user.id && ["joined", "paid"].includes(p.status));
  const isFarmer = row.farmer_id === user.id;
  const isMember = isFarmer || participants.rows.some((p) => p.buyer_id === user.id) || user.role === "admin";

  if (!isMember && row.status !== "open") {
    throw new HttpError(404, "Group order not found.");
  }

  const order = orderSummary(row);
  if (isMember) {
    order.participants = participants.rows
      .filter((p) => ["joined", "paid"].includes(p.status) || p.buyer_id === user.id || user.role === "admin")
      .map((p) => ({
        id: p.id,
        buyer: { id: p.buyer_id, fullName: p.full_name, district: p.district },
        quantity: p.quantity,
        goodsAmountRwf: p.goods_amount_rwf,
        transportShareRwf: p.transport_share_rwf,
        status: p.status,
        joinedAt: p.joined_at,
        paidAt: p.paid_at,
      }));
  }
  if (mine) {
    order.myParticipation = {
      quantity: mine.quantity,
      goodsAmountRwf: mine.goods_amount_rwf,
      transportShareRwf: mine.transport_share_rwf,
      amountDueRwf: mine.transport_share_rwf === null
        ? null
        : String(Number(mine.goods_amount_rwf) + Number(mine.transport_share_rwf)),
      status: mine.status,
    };
    if (mine.status === "paid" && ["ready_for_pickup", "in_transit"].includes(row.status)) {
      const code = await pool.query("SELECT delivery_code FROM group_orders WHERE id = $1", [orderId]);
      // Buyers hand this code to the driver at the hub to confirm delivery.
      order.myParticipation.deliveryCode = code.rows[0].delivery_code;
    }
  }

  response.json({ order });
}));

router.post("/", requireRole("customer"), asyncRoute(async (request, response) => {
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["listingId", "quantity", "hubId", "closesAt"]);
  const listingId = requireUuid(body.listingId, "listingId");
  const hubId = requireUuid(body.hubId, "hubId");
  const quantity = validateQuantity(body);
  const closesAt = body.closesAt === undefined || body.closesAt === null
    ? null
    : requireTimestamp(body.closesAt, "closesAt");
  if (closesAt && closesAt <= new Date()) {
    throw new HttpError(400, "closesAt must be in the future.");
  }

  const order = await withTransaction((client) => createGroupOrder(client, {
    buyer: request.authUser, listingId, quantity, hubId, closesAt,
  }));
  scheduleSmsFlush();
  response.status(201).json({ order: orderSummary(await loadSummary(pool, order.id)) });
}));

router.post("/:orderId/join", requireRole("customer"), asyncRoute(async (request, response) => {
  const orderId = requireUuid(request.params.orderId, "orderId");
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["quantity"]);
  const quantity = validateQuantity(body);

  await withTransaction(async (client) => {
    const order = await lockOrder(client, orderId);
    await joinGroupOrder(client, order, request.authUser, quantity);
  });
  scheduleSmsFlush();
  response.json({ order: orderSummary(await loadSummary(pool, orderId)) });
}));

router.post("/:orderId/leave", requireRole("customer"), asyncRoute(async (request, response) => {
  const orderId = requireUuid(request.params.orderId, "orderId");
  await withTransaction(async (client) => {
    const order = await lockOrder(client, orderId);
    await leaveGroupOrder(client, order, request.authUser.id);
  });
  response.json({ order: orderSummary(await loadSummary(pool, orderId)) });
}));

router.post("/:orderId/confirm", requireRole("farmer"), asyncRoute(async (request, response) => {
  const orderId = requireUuid(request.params.orderId, "orderId");
  await withTransaction(async (client) => {
    const order = await lockOrder(client, orderId);
    if (order.farmer_id !== request.authUser.id) {
      throw new HttpError(404, "Group order not found.");
    }
    await confirmGroupOrder(client, order);
  });
  scheduleSmsFlush();
  response.json({ order: orderSummary(await loadSummary(pool, orderId)) });
}));

router.post("/:orderId/pay", requireRole("customer"), asyncRoute(async (request, response) => {
  const orderId = requireUuid(request.params.orderId, "orderId");
  const body = requireObject(request.body ?? {});
  rejectUnknownFields(body, ["phone"]);
  const phone = body.phone === undefined ? request.authUser.phone : normalizePhone(body.phone);

  const payment = await withTransaction(async (client) => {
    const order = await lockOrder(client, orderId);
    return startParticipantPayment(client, order, request.authUser, phone);
  });
  const started = await initiateCollection(payment.id);
  response.status(202).json({ payment: publicPayment(started) });
}));

router.post("/:orderId/cancel", requireRole("farmer", "admin"), asyncRoute(async (request, response) => {
  const orderId = requireUuid(request.params.orderId, "orderId");
  const body = requireObject(request.body ?? {});
  rejectUnknownFields(body, ["reason"]);
  const reason = optionalText(body.reason, "reason", { max: 300 }) ?? "Cancelled.";

  await withTransaction(async (client) => {
    const order = await lockOrder(client, orderId);
    if (request.authUser.role === "farmer" && order.farmer_id !== request.authUser.id) {
      throw new HttpError(404, "Group order not found.");
    }
    await cancelGroupOrder(client, order, reason);
  });
  scheduleSmsFlush();
  schedulePayoutProcessing();
  response.json({ order: orderSummary(await loadSummary(pool, orderId)) });
}));

export default router;
