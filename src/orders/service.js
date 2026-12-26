import { randomInt, randomUUID } from "node:crypto";
import { HttpError } from "../auth/errors.js";
import { estimateRoadDistanceKm } from "../lib/districts.js";
import { notify } from "../notifications/service.js";
import { createPayment, createPayout, registerPaymentHandler } from "../payments/service.js";
import { emitOrderEvent } from "./events.js";
import { goodsAmount, quoteTransport, shareTransport } from "./pricing.js";
import "./messages.js";

export const PAYMENT_PURPOSE = "group_order";
const ACTIVE_PARTICIPANT = ["joined", "paid"];

function paymentWindowHours() {
  const value = Number(process.env.ORDER_PAYMENT_WINDOW_HOURS ?? 24);
  return Number.isFinite(value) && value > 0 ? value : 24;
}

export function createDeliveryCode() {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

export async function lockOrder(client, orderId) {
  const result = await client.query("SELECT * FROM group_orders WHERE id = $1 FOR UPDATE", [orderId]);
  if (result.rowCount === 0) {
    throw new HttpError(404, "Group order not found.");
  }

  return result.rows[0];
}

export async function activeParticipants(client, orderId) {
  const result = await client.query(
    `SELECT * FROM group_order_participants
     WHERE group_order_id = $1 AND status = ANY($2)
     ORDER BY joined_at, id`,
    [orderId, ACTIVE_PARTICIPANT],
  );
  return result.rows;
}

async function reserveStock(client, listingId, quantity) {
  const result = await client.query(
    `SELECT c.*, u.is_active AS farmer_active
     FROM crop_listings c JOIN users u ON u.id = c.farmer_id
     WHERE c.id = $1
     FOR UPDATE OF c`,
    [listingId],
  );
  const listing = result.rows[0];
  if (!listing || !listing.is_available || !listing.farmer_active) {
    throw new HttpError(404, "Available crop listing not found.");
  }
  if (listing.price_per_unit_rwf === null) {
    throw new HttpError(409, "This listing has no asking price yet, so it cannot be ordered.");
  }
  if (listing.unit_weight_kg === null) {
    throw new HttpError(409, "This listing has no weight per unit yet, so transport cannot be priced.");
  }
  if (Number(quantity) > Number(listing.quantity_available)) {
    throw new HttpError(409, `Only ${listing.quantity_available} ${listing.unit} are available.`);
  }

  await client.query(
    `UPDATE crop_listings
     SET quantity_available = quantity_available - $2::numeric,
         is_available = (quantity_available - $2::numeric) > 0,
         updated_at = NOW()
     WHERE id = $1`,
    [listingId, quantity],
  );
  return listing;
}

async function releaseStock(client, listingId, quantity) {
  await client.query(
    `UPDATE crop_listings
     SET is_available = CASE WHEN quantity_available = 0 THEN TRUE ELSE is_available END,
         quantity_available = quantity_available + $2::numeric,
         updated_at = NOW()
     WHERE id = $1`,
    [listingId, quantity],
  );
}

async function hubName(client, hubId) {
  const result = await client.query("SELECT name FROM delivery_hubs WHERE id = $1", [hubId]);
  return result.rows[0]?.name ?? "";
}

async function notifyFarmerOfParticipant(client, order, buyer, quantity) {
  await notify(client, {
    userId: order.farmer_id,
    type: "order.new_participant",
    params: {
      crop: order.crop_name,
      buyer: buyer.full_name,
      quantity,
      unit: order.unit,
      hub: await hubName(client, order.hub_id),
    },
    data: { groupOrderId: order.id },
    sms: true,
  });
}

export async function createGroupOrder(client, { buyer, listingId, quantity, hubId, closesAt }) {
  const hub = await client.query("SELECT id FROM delivery_hubs WHERE id = $1 AND is_active = TRUE", [hubId]);
  if (hub.rowCount === 0) {
    throw new HttpError(404, "Delivery hub not found.");
  }

  const listing = await reserveStock(client, listingId, quantity);
  if (listing.farmer_id === buyer.id) {
    throw new HttpError(409, "You cannot order your own listing.");
  }

  const order = await client.query(
    `INSERT INTO group_orders (
       id, listing_id, farmer_id, created_by, hub_id, crop_name, unit, unit_weight_kg, price_per_unit_rwf, closes_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING *`,
    [randomUUID(), listingId, listing.farmer_id, buyer.id, hubId, listing.crop_name, listing.unit,
      listing.unit_weight_kg, listing.price_per_unit_rwf, closesAt],
  );
  await client.query(
    `INSERT INTO group_order_participants (id, group_order_id, buyer_id, quantity, goods_amount_rwf)
     VALUES ($1, $2, $3, $4, $5)`,
    [randomUUID(), order.rows[0].id, buyer.id, quantity, goodsAmount(quantity, listing.price_per_unit_rwf)],
  );
  await notifyFarmerOfParticipant(client, order.rows[0], buyer, quantity);
  return order.rows[0];
}

export async function joinGroupOrder(client, order, buyer, quantity) {
  if (order.status !== "open" || (order.closes_at && order.closes_at <= new Date())) {
    throw new HttpError(409, "This group order is no longer accepting buyers.");
  }
  if (order.farmer_id === buyer.id) {
    throw new HttpError(409, "You cannot order your own listing.");
  }

  const existing = await client.query(
    "SELECT 1 FROM group_order_participants WHERE group_order_id = $1 AND buyer_id = $2 AND status = ANY($3)",
    [order.id, buyer.id, ACTIVE_PARTICIPANT],
  );
  if (existing.rowCount > 0) {
    throw new HttpError(409, "You have already joined this group order.");
  }

  await reserveStock(client, order.listing_id, quantity);
  await client.query(
    `INSERT INTO group_order_participants (id, group_order_id, buyer_id, quantity, goods_amount_rwf)
     VALUES ($1, $2, $3, $4, $5)`,
    [randomUUID(), order.id, buyer.id, quantity, goodsAmount(quantity, order.price_per_unit_rwf)],
  );
  await notifyFarmerOfParticipant(client, order, buyer, quantity);
}

export async function leaveGroupOrder(client, order, buyerId) {
  if (order.status !== "open") {
    throw new HttpError(409, "You can only leave a group order before the farmer confirms it.");
  }

  const result = await client.query(
    `UPDATE group_order_participants SET status = 'left'
     WHERE group_order_id = $1 AND buyer_id = $2 AND status = 'joined'
     RETURNING quantity`,
    [order.id, buyerId],
  );
  if (result.rowCount === 0) {
    throw new HttpError(404, "You are not part of this group order.");
  }

  await releaseStock(client, order.listing_id, result.rows[0].quantity);
  const remaining = await activeParticipants(client, order.id);
  if (remaining.length === 0) {
    await client.query(
      `UPDATE group_orders
       SET status = 'cancelled', cancel_reason = 'All buyers left.', cancelled_at = NOW(), updated_at = NOW()
       WHERE id = $1`,
      [order.id],
    );
  }
}

async function routeEndpoints(client, order) {
  const result = await client.query(
    `SELECT ld.latitude AS from_lat, ld.longitude AS from_lng,
            COALESCE(h.latitude, hd.latitude) AS to_lat,
            COALESCE(h.longitude, hd.longitude) AS to_lng
     FROM group_orders o
     JOIN crop_listings c ON c.id = o.listing_id
     JOIN users u ON u.id = c.farmer_id
     JOIN delivery_hubs h ON h.id = o.hub_id
     JOIN districts hd ON hd.name = h.district
     LEFT JOIN districts ld ON ld.name = COALESCE(c.district, u.district)
     WHERE o.id = $1`,
    [order.id],
  );
  const row = result.rows[0];
  if (!row || row.from_lat === null) {
    throw new HttpError(409, "The listing has no known district, so the transport distance cannot be estimated.");
  }

  return {
    from: { latitude: Number(row.from_lat), longitude: Number(row.from_lng) },
    to: { latitude: Number(row.to_lat), longitude: Number(row.to_lng) },
  };
}

/** Farmer accepts the order: transport is priced and each buyer is asked to pay their share. */
export async function confirmGroupOrder(client, order) {
  if (order.status !== "open") {
    throw new HttpError(409, "Only open group orders can be confirmed.");
  }

  const participants = await activeParticipants(client, order.id);
  if (participants.length === 0) {
    throw new HttpError(409, "This group order has no buyers.");
  }

  const { from, to } = await routeEndpoints(client, order);
  const distanceKm = Math.max(estimateRoadDistanceKm(from, to), 1);
  const weights = participants.map((p) => Number(p.quantity) * Number(order.unit_weight_kg));
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
  const transportCost = quoteTransport({ distanceKm, weightKg: totalWeight });
  const shares = shareTransport(transportCost, weights);
  const dueAt = new Date(Date.now() + paymentWindowHours() * 3600 * 1000);

  for (const [index, participant] of participants.entries()) {
    await client.query(
      "UPDATE group_order_participants SET transport_share_rwf = $2 WHERE id = $1",
      [participant.id, shares[index]],
    );
  }

  const updated = await client.query(
    `UPDATE group_orders
     SET status = 'awaiting_payment', distance_km = $2, transport_cost_rwf = $3, payment_due_at = $4,
         delivery_code = $5, confirmed_at = NOW(), updated_at = NOW()
     WHERE id = $1
     RETURNING *`,
    [order.id, distanceKm, transportCost, dueAt, createDeliveryCode()],
  );

  await notify(client, participants.map((participant, index) => ({
    userId: participant.buyer_id,
    type: "order.confirmed",
    params: {
      crop: order.crop_name,
      amount: Number(participant.goods_amount_rwf) + shares[index],
      goods: Number(participant.goods_amount_rwf),
      transport: shares[index],
      due: dueAt.toISOString().slice(0, 16).replace("T", " "),
    },
    data: { groupOrderId: order.id },
    sms: true,
  })));

  return updated.rows[0];
}

/** Starts (or returns the in-flight) mobile money payment for a buyer's share. */
export async function startParticipantPayment(client, order, buyer, phone) {
  if (order.status !== "awaiting_payment") {
    throw new HttpError(409, "This group order is not waiting for payment.");
  }

  const result = await client.query(
    `SELECT p.*, pay.status AS payment_status
     FROM group_order_participants p
     LEFT JOIN payments pay ON pay.id = p.payment_id
     WHERE p.group_order_id = $1 AND p.buyer_id = $2 AND p.status = ANY($3)
     FOR UPDATE OF p`,
    [order.id, buyer.id, ACTIVE_PARTICIPANT],
  );
  const participant = result.rows[0];
  if (!participant) {
    throw new HttpError(404, "You are not part of this group order.");
  }
  if (participant.status === "paid") {
    throw new HttpError(409, "You have already paid for this group order.");
  }
  if (participant.payment_status === "pending") {
    const existing = await client.query("SELECT * FROM payments WHERE id = $1", [participant.payment_id]);
    return existing.rows[0];
  }

  const payment = await createPayment(client, {
    payerId: buyer.id,
    amountRwf: Number(participant.goods_amount_rwf) + Number(participant.transport_share_rwf),
    phone,
    purpose: PAYMENT_PURPOSE,
    referenceId: order.id,
  });
  await client.query("UPDATE group_order_participants SET payment_id = $2 WHERE id = $1", [participant.id, payment.id]);
  return payment;
}

async function refundParticipant(client, order, participant, amountRwf) {
  await createPayout(client, {
    payeeId: participant.buyer_id,
    amountRwf,
    kind: "refund",
    purpose: PAYMENT_PURPOSE,
    referenceId: order.id,
  });
  await client.query("UPDATE group_order_participants SET status = 'refunded' WHERE id = $1", [participant.id]);
}

async function onPaymentSucceeded(client, payment) {
  const order = await lockOrder(client, payment.reference_id);
  const result = await client.query(
    "SELECT * FROM group_order_participants WHERE payment_id = $1 FOR UPDATE",
    [payment.id],
  );
  const participant = result.rows[0];
  if (!participant) {
    return;
  }

  // The order was cancelled (or the buyer removed) while the payment was in flight: refund it.
  if (order.status !== "awaiting_payment" || participant.status !== "joined") {
    await createPayout(client, {
      payeeId: payment.payer_id,
      amountRwf: payment.amount_rwf,
      kind: "refund",
      purpose: PAYMENT_PURPOSE,
      referenceId: order.id,
    });
    return;
  }

  await client.query(
    "UPDATE group_order_participants SET status = 'paid', paid_at = NOW() WHERE id = $1",
    [participant.id],
  );

  const participants = await activeParticipants(client, order.id);
  if (participants.every((p) => p.status === "paid")) {
    const ready = await client.query(
      `UPDATE group_orders SET status = 'ready_for_pickup', ready_at = NOW(), updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [order.id],
    );
    await notify(client, [order.farmer_id, ...participants.map((p) => p.buyer_id)].map((userId) => ({
      userId,
      type: "order.paid_all",
      params: { crop: order.crop_name },
      data: { groupOrderId: order.id },
      sms: true,
    })));
    await emitOrderEvent("ready", client, ready.rows[0]);
  }
}

async function onPaymentFailed(client, payment) {
  const order = await client.query("SELECT crop_name FROM group_orders WHERE id = $1", [payment.reference_id]);
  await notify(client, {
    userId: payment.payer_id,
    type: "order.payment_failed",
    params: { crop: order.rows[0]?.crop_name ?? "", amount: Number(payment.amount_rwf) },
    data: { groupOrderId: payment.reference_id, paymentId: payment.id },
    sms: true,
  });
}

registerPaymentHandler(PAYMENT_PURPOSE, {
  onSucceeded: onPaymentSucceeded,
  onFailed: onPaymentFailed,
});

/** Cancels an order before pickup: stock goes back to the listing and paid buyers are refunded. */
export async function cancelGroupOrder(client, order, reason) {
  if (!["open", "awaiting_payment", "ready_for_pickup"].includes(order.status)) {
    throw new HttpError(409, "This group order can no longer be cancelled.");
  }

  const participants = await activeParticipants(client, order.id);
  for (const participant of participants) {
    await releaseStock(client, order.listing_id, participant.quantity);
    if (participant.status === "paid") {
      await refundParticipant(
        client,
        order,
        participant,
        Number(participant.goods_amount_rwf) + Number(participant.transport_share_rwf ?? 0),
      );
    } else {
      await client.query("UPDATE group_order_participants SET status = 'left' WHERE id = $1", [participant.id]);
    }
  }

  const cancelled = await client.query(
    `UPDATE group_orders
     SET status = 'cancelled', cancel_reason = $2, cancelled_at = NOW(), updated_at = NOW()
     WHERE id = $1 RETURNING *`,
    [order.id, reason],
  );
  await notify(client, [order.farmer_id, ...participants.map((p) => p.buyer_id)].map((userId) => ({
    userId,
    type: "order.cancelled",
    params: { crop: order.crop_name },
    data: { groupOrderId: order.id },
    sms: true,
  })));
  await emitOrderEvent("cancelled", client, cancelled.rows[0]);
  return cancelled.rows[0];
}
