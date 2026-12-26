import { randomUUID } from "node:crypto";
import { Router } from "express";
import { pool, withTransaction } from "../db.js";
import { asyncRoute } from "../http.js";
import { authenticate, requireRole } from "../auth/middleware.js";
import { HttpError } from "../auth/errors.js";
import { resolveDistrict } from "../lib/districts.js";
import { toFrancs } from "../lib/money.js";
import {
  optionalText,
  parsePagination,
  rejectUnknownFields,
  requireDecimal,
  requireObject,
  requireTimestamp,
  requireUuid,
} from "../lib/validation.js";
import { notify, scheduleSmsFlush } from "../notifications/service.js";
import "./messages.js";

const router = Router();

const orderColumns = `
  g.*, p.name AS product_name, p.unit, p.category,
  o.price_rwf, o.bulk_min_quantity, o.bulk_price_rwf,
  s.business_name, s.district AS seller_district, s.address AS seller_address,
  (SELECT COALESCE(SUM(m.quantity), 0) FROM input_group_order_members m
   WHERE m.order_id = g.id AND m.status IN ('joined', 'collected')) AS total_quantity,
  (SELECT COUNT(*)::int FROM input_group_order_members m
   WHERE m.order_id = g.id AND m.status IN ('joined', 'collected')) AS member_count
`;
const orderJoins = `
  JOIN input_products p ON p.id = g.product_id
  JOIN seller_offers o ON o.id = g.offer_id
  JOIN seller_profiles s ON s.user_id = g.seller_id
`;

function inputOrder(row) {
  const total = Number(row.total_quantity);
  const bulkReached = row.bulk_min_quantity !== null && total >= Number(row.bulk_min_quantity);
  return {
    id: row.id,
    status: row.status,
    product: { id: row.product_id, name: row.product_name, unit: row.unit, category: row.category },
    seller: {
      userId: row.seller_id,
      businessName: row.business_name,
      district: row.seller_district,
      address: row.seller_address,
    },
    district: row.district,
    memberCount: row.member_count,
    totalQuantity: row.total_quantity,
    pricing: {
      regularPriceRwf: row.price_rwf,
      bulkMinQuantity: row.bulk_min_quantity,
      bulkPriceRwf: row.bulk_price_rwf,
      bulkReached,
      quantityToBulk: row.bulk_min_quantity === null || bulkReached
        ? null
        : (Number(row.bulk_min_quantity) - total).toFixed(3),
      unitPriceRwf: row.unit_price_rwf,
    },
    closesAt: row.closes_at,
    cancelReason: row.cancel_reason,
    createdAt: row.created_at,
    confirmedAt: row.confirmed_at,
    readyAt: row.ready_at,
    fulfilledAt: row.fulfilled_at,
  };
}

async function load(db, id) {
  const result = await db.query(`SELECT ${orderColumns} FROM input_group_orders g ${orderJoins} WHERE g.id = $1`, [id]);
  if (result.rowCount === 0) {
    throw new HttpError(404, "Input group order not found.");
  }

  return result.rows[0];
}

async function lock(client, id) {
  const result = await client.query("SELECT * FROM input_group_orders WHERE id = $1 FOR UPDATE", [id]);
  if (result.rowCount === 0) {
    throw new HttpError(404, "Input group order not found.");
  }

  return result.rows[0];
}

async function members(db, orderId) {
  const result = await db.query(
    `SELECT m.*, u.full_name FROM input_group_order_members m JOIN users u ON u.id = m.farmer_id
     WHERE m.order_id = $1 AND m.status IN ('joined', 'collected') ORDER BY m.joined_at`,
    [orderId],
  );
  return result.rows;
}

router.use(authenticate);

router.get("/", requireRole("farmer"), asyncRoute(async (request, response) => {
  const { limit, offset } = parsePagination(request.query);
  const district = await resolveDistrict(pool, request.query.district ?? request.authUser.district);
  const result = await pool.query(
    `SELECT ${orderColumns} FROM input_group_orders g ${orderJoins}
     WHERE g.status = 'open' AND g.district = $1 AND (g.closes_at IS NULL OR g.closes_at > NOW())
     ORDER BY g.created_at DESC LIMIT $2 OFFSET $3`,
    [district, limit, offset],
  );
  response.json({ items: result.rows.map(inputOrder), pagination: { limit, offset } });
}));

router.get("/mine", requireRole("farmer", "input_seller"), asyncRoute(async (request, response) => {
  const result = await pool.query(
    `SELECT ${orderColumns} FROM input_group_orders g ${orderJoins}
     WHERE g.seller_id = $1
        OR EXISTS (SELECT 1 FROM input_group_order_members m WHERE m.order_id = g.id AND m.farmer_id = $1)
     ORDER BY g.created_at DESC LIMIT 100`,
    [request.authUser.id],
  );
  response.json({ items: result.rows.map(inputOrder) });
}));

router.get("/:orderId", asyncRoute(async (request, response) => {
  const id = requireUuid(request.params.orderId, "orderId");
  const row = await load(pool, id);
  const list = await members(pool, id);
  const user = request.authUser;
  const isSeller = row.seller_id === user.id;
  const mine = list.find((m) => m.farmer_id === user.id);
  if (!isSeller && !mine && user.role !== "admin" && !(row.status === "open" && user.role === "farmer")) {
    throw new HttpError(404, "Input group order not found.");
  }

  const order = inputOrder(row);
  if (isSeller || user.role === "admin") {
    order.members = list.map((m) => ({
      id: m.id, farmerId: m.farmer_id, fullName: m.full_name, quantity: m.quantity, status: m.status,
    }));
  }
  if (mine) {
    order.myMembership = {
      id: mine.id,
      quantity: mine.quantity,
      status: mine.status,
      amountDueRwf: row.unit_price_rwf === null ? null : String(toFrancs(Number(mine.quantity) * Number(row.unit_price_rwf))),
    };
  }
  response.json({ order });
}));

router.post("/", requireRole("farmer"), asyncRoute(async (request, response) => {
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["offerId", "quantity", "closesAt"]);
  const offerId = requireUuid(body.offerId, "offerId");
  const quantity = requireDecimal(body.quantity, "quantity");
  const closesAt = body.closesAt ? requireTimestamp(body.closesAt, "closesAt") : null;
  if (closesAt && closesAt <= new Date()) {
    throw new HttpError(400, "closesAt must be in the future.");
  }
  const district = await resolveDistrict(pool, request.authUser.district);

  const id = await withTransaction(async (client) => {
    const offer = await client.query(
      `SELECT o.* FROM seller_offers o JOIN seller_profiles s ON s.user_id = o.seller_id
       WHERE o.id = $1 AND o.is_active = TRUE AND s.verification_status = 'approved'`,
      [offerId],
    );
    if (offer.rowCount === 0) {
      throw new HttpError(404, "Offer not found.");
    }

    const orderId = randomUUID();
    await client.query(
      `INSERT INTO input_group_orders (id, offer_id, seller_id, product_id, created_by, district, closes_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [orderId, offerId, offer.rows[0].seller_id, offer.rows[0].product_id, request.authUser.id, district, closesAt],
    );
    await client.query(
      "INSERT INTO input_group_order_members (id, order_id, farmer_id, quantity) VALUES ($1, $2, $3, $4)",
      [randomUUID(), orderId, request.authUser.id, quantity],
    );
    return orderId;
  });
  response.status(201).json({ order: inputOrder(await load(pool, id)) });
}));

router.post("/:orderId/join", requireRole("farmer"), asyncRoute(async (request, response) => {
  const id = requireUuid(request.params.orderId, "orderId");
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["quantity"]);
  const quantity = requireDecimal(body.quantity, "quantity");

  await withTransaction(async (client) => {
    const order = await lock(client, id);
    if (order.status !== "open" || (order.closes_at && order.closes_at <= new Date())) {
      throw new HttpError(409, "This group order is no longer accepting members.");
    }
    const existing = await client.query(
      "SELECT 1 FROM input_group_order_members WHERE order_id = $1 AND farmer_id = $2 AND status = 'joined'",
      [id, request.authUser.id],
    );
    if (existing.rowCount > 0) {
      throw new HttpError(409, "You have already joined this group order.");
    }
    await client.query(
      "INSERT INTO input_group_order_members (id, order_id, farmer_id, quantity) VALUES ($1, $2, $3, $4)",
      [randomUUID(), id, request.authUser.id, quantity],
    );
  });
  response.json({ order: inputOrder(await load(pool, id)) });
}));

router.post("/:orderId/leave", requireRole("farmer"), asyncRoute(async (request, response) => {
  const id = requireUuid(request.params.orderId, "orderId");
  await withTransaction(async (client) => {
    const order = await lock(client, id);
    if (order.status !== "open") {
      throw new HttpError(409, "You can only leave before the seller confirms.");
    }
    const result = await client.query(
      "UPDATE input_group_order_members SET status = 'left' WHERE order_id = $1 AND farmer_id = $2 AND status = 'joined'",
      [id, request.authUser.id],
    );
    if (result.rowCount === 0) {
      throw new HttpError(404, "You are not part of this group order.");
    }
    const remaining = await members(client, id);
    if (remaining.length === 0) {
      await client.query(
        `UPDATE input_group_orders SET status = 'cancelled', cancel_reason = 'All members left.', updated_at = NOW()
         WHERE id = $1`,
        [id],
      );
    }
  });
  response.json({ order: inputOrder(await load(pool, id)) });
}));

async function sellerOrder(client, request) {
  const order = await lock(client, requireUuid(request.params.orderId, "orderId"));
  if (order.seller_id !== request.authUser.id) {
    throw new HttpError(404, "Input group order not found.");
  }

  return order;
}

// Seller accepts: the unit price is fixed (bulk price if the pooled total reached it) and stock is reserved.
router.post("/:orderId/confirm", requireRole("input_seller"), asyncRoute(async (request, response) => {
  const id = await withTransaction(async (client) => {
    const order = await sellerOrder(client, request);
    if (order.status !== "open") {
      throw new HttpError(409, "Only open group orders can be confirmed.");
    }

    const list = await members(client, order.id);
    const total = list.reduce((sum, m) => sum + Number(m.quantity), 0);
    const offer = (await client.query("SELECT * FROM seller_offers WHERE id = $1 FOR UPDATE", [order.offer_id])).rows[0];
    if (total > Number(offer.stock_quantity)) {
      throw new HttpError(409, `Only ${offer.stock_quantity} in stock; the group ordered ${total}.`);
    }

    const unitPrice = offer.bulk_min_quantity !== null && total >= Number(offer.bulk_min_quantity)
      ? offer.bulk_price_rwf
      : offer.price_rwf;
    await client.query(
      "UPDATE seller_offers SET stock_quantity = stock_quantity - $2::numeric, updated_at = NOW() WHERE id = $1",
      [offer.id, total],
    );
    await client.query(
      `UPDATE input_group_orders SET status = 'confirmed', unit_price_rwf = $2, confirmed_at = NOW(), updated_at = NOW()
       WHERE id = $1`,
      [order.id, unitPrice],
    );

    const productRow = (await client.query("SELECT name, unit FROM input_products WHERE id = $1", [order.product_id])).rows[0];
    await notify(client, list.map((m) => ({
      userId: m.farmer_id,
      type: "inputs.order_confirmed",
      params: {
        product: productRow.name,
        quantity: m.quantity,
        unit: productRow.unit,
        price: Number(unitPrice),
        total: toFrancs(Number(m.quantity) * Number(unitPrice)),
      },
      data: { inputGroupOrderId: order.id },
      sms: true,
    })));
    return order.id;
  });
  scheduleSmsFlush();
  response.json({ order: inputOrder(await load(pool, id)) });
}));

router.post("/:orderId/ready", requireRole("input_seller"), asyncRoute(async (request, response) => {
  const id = await withTransaction(async (client) => {
    const order = await sellerOrder(client, request);
    if (order.status !== "confirmed") {
      throw new HttpError(409, "Confirm the order before marking it ready.");
    }

    await client.query(
      "UPDATE input_group_orders SET status = 'ready', ready_at = NOW(), updated_at = NOW() WHERE id = $1",
      [order.id],
    );
    const row = await load(client, order.id);
    const list = await members(client, order.id);
    await notify(client, list.map((m) => ({
      userId: m.farmer_id,
      type: "inputs.order_ready",
      params: {
        product: row.product_name,
        seller: row.business_name,
        address: row.seller_address ?? row.seller_district,
        total: toFrancs(Number(m.quantity) * Number(row.unit_price_rwf)),
      },
      data: { inputGroupOrderId: order.id },
      sms: true,
    })));
    return order.id;
  });
  scheduleSmsFlush();
  response.json({ order: inputOrder(await load(pool, id)) });
}));

router.post("/:orderId/members/:memberId/collected", requireRole("input_seller"), asyncRoute(async (request, response) => {
  const memberId = requireUuid(request.params.memberId, "memberId");
  const id = await withTransaction(async (client) => {
    const order = await sellerOrder(client, request);
    if (order.status !== "ready") {
      throw new HttpError(409, "The order must be ready before members collect.");
    }

    const result = await client.query(
      `UPDATE input_group_order_members SET status = 'collected', collected_at = NOW()
       WHERE id = $1 AND order_id = $2 AND status = 'joined'`,
      [memberId, order.id],
    );
    if (result.rowCount === 0) {
      throw new HttpError(404, "Member not found or already collected.");
    }

    const waiting = await client.query(
      "SELECT 1 FROM input_group_order_members WHERE order_id = $1 AND status = 'joined'",
      [order.id],
    );
    if (waiting.rowCount === 0) {
      await client.query(
        "UPDATE input_group_orders SET status = 'fulfilled', fulfilled_at = NOW(), updated_at = NOW() WHERE id = $1",
        [order.id],
      );
    }
    return order.id;
  });
  response.json({ order: inputOrder(await load(pool, id)) });
}));

router.post("/:orderId/cancel", requireRole("input_seller", "farmer"), asyncRoute(async (request, response) => {
  const orderId = requireUuid(request.params.orderId, "orderId");
  const body = requireObject(request.body ?? {});
  rejectUnknownFields(body, ["reason"]);
  const reason = optionalText(body.reason, "reason", { max: 300 }) ?? "";

  await withTransaction(async (client) => {
    const order = await lock(client, orderId);
    const isSeller = order.seller_id === request.authUser.id;
    const isCreator = order.created_by === request.authUser.id;
    if (!isSeller && !isCreator) {
      throw new HttpError(404, "Input group order not found.");
    }
    if (isCreator && !isSeller && order.status !== "open") {
      throw new HttpError(409, "Only the seller can cancel after confirming.");
    }
    if (!["open", "confirmed", "ready"].includes(order.status)) {
      throw new HttpError(409, "This group order can no longer be cancelled.");
    }

    const list = await members(client, order.id);
    if (order.status !== "open") {
      const reserved = list.filter((m) => m.status === "joined").reduce((sum, m) => sum + Number(m.quantity), 0);
      await client.query(
        "UPDATE seller_offers SET stock_quantity = stock_quantity + $2::numeric, updated_at = NOW() WHERE id = $1",
        [order.offer_id, reserved],
      );
    }
    await client.query(
      `UPDATE input_group_orders SET status = 'cancelled', cancel_reason = $2, updated_at = NOW() WHERE id = $1`,
      [order.id, reason || null],
    );
    const productRow = (await client.query("SELECT name FROM input_products WHERE id = $1", [order.product_id])).rows[0];
    await notify(client, list.filter((m) => m.farmer_id !== request.authUser.id).map((m) => ({
      userId: m.farmer_id,
      type: "inputs.order_cancelled",
      params: { product: productRow.name, reason },
      data: { inputGroupOrderId: order.id },
      sms: true,
    })));
  });
  scheduleSmsFlush();
  response.json({ order: inputOrder(await load(pool, orderId)) });
}));

export default router;
