import { randomUUID, timingSafeEqual } from "node:crypto";
import { HttpError } from "../auth/errors.js";
import { applyPercentDeduction, marketplaceCommissionPercent, transportFeePercent } from "../lib/money.js";
import { notify } from "../notifications/service.js";
import { createPayout } from "../payments/service.js";
import { onOrderCancelled, onOrderReady } from "../orders/events.js";
import { activeParticipants, createDeliveryCode, lockOrder, PAYMENT_PURPOSE } from "../orders/service.js";
import "./messages.js";

export const MAX_CODE_ATTEMPTS = 5;

/** Drivers who may take jobs: approved, with licence and insurance still valid. */
export const ELIGIBLE_DRIVER_CONDITION = `
  dp.verification_status = 'approved'
  AND dp.license_expires_on >= CURRENT_DATE
  AND dp.insurance_expires_on >= CURRENT_DATE
`;

export async function eligibleDriverProfile(client, userId) {
  const result = await client.query(
    `SELECT dp.*, u.full_name, u.phone,
            (dp.license_expires_on >= CURRENT_DATE AND dp.insurance_expires_on >= CURRENT_DATE) AS documents_valid
     FROM driver_profiles dp JOIN users u ON u.id = dp.user_id AND u.is_active = TRUE
     WHERE dp.user_id = $1`,
    [userId],
  );
  const profile = result.rows[0];
  if (!profile) {
    throw new HttpError(403, "Create your driver profile before taking jobs.");
  }
  if (profile.verification_status !== "approved") {
    throw new HttpError(403, `Your driver profile is ${profile.verification_status}; it must be approved first.`);
  }

  if (!profile.documents_valid) {
    throw new HttpError(403, "Your driving licence or insurance has expired. Update your driver profile.");
  }

  return profile;
}

async function orderContext(client, orderId) {
  const result = await client.query(
    `SELECT o.*, h.name AS hub_name, h.district AS hub_district,
            COALESCE(c.district, f.district) AS pickup_district, c.sector AS pickup_sector,
            TO_CHAR(GREATEST(c.available_from, CURRENT_DATE), 'YYYY-MM-DD') AS scheduled_date,
            c.is_perishable
     FROM group_orders o
     JOIN delivery_hubs h ON h.id = o.hub_id
     JOIN crop_listings c ON c.id = o.listing_id
     JOIN users f ON f.id = o.farmer_id
     WHERE o.id = $1`,
    [orderId],
  );
  return result.rows[0];
}

async function memberIds(client, order) {
  const participants = await activeParticipants(client, order.id);
  return [order.farmer_id, ...participants.map((p) => p.buyer_id)];
}

// Hook: a fully paid order becomes a transport job and nearby drivers are alerted.
async function createJobForOrder(client, order) {
  const context = await orderContext(client, order.id);
  const participants = await activeParticipants(client, order.id);
  const weightKg = participants.reduce(
    (sum, p) => sum + Number(p.quantity) * Number(order.unit_weight_kg),
    0,
  );
  const scheduledDate = context.scheduled_date;

  await client.query(
    `INSERT INTO transport_jobs (
       id, group_order_id, pickup_district, pickup_sector, hub_id, scheduled_date, weight_kg,
       distance_km, fee_rwf, requires_covered, pickup_code
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [randomUUID(), order.id, context.pickup_district, context.pickup_sector, order.hub_id, scheduledDate,
      weightKg.toFixed(3), order.distance_km, order.transport_cost_rwf, context.is_perishable, createDeliveryCode()],
  );

  const drivers = await client.query(
    `SELECT dp.user_id
     FROM driver_profiles dp
     JOIN users u ON u.id = dp.user_id AND u.is_active = TRUE
     JOIN districts home ON home.name = dp.home_district
     JOIN districts pickup ON pickup.name = $1
     WHERE ${ELIGIBLE_DRIVER_CONDITION}
       AND home.province = pickup.province
       AND dp.capacity_kg >= $2
       AND ($3 = FALSE OR dp.is_covered OR dp.is_refrigerated)
     LIMIT 50`,
    [context.pickup_district, weightKg, context.is_perishable],
  );
  const { net } = applyPercentDeduction(order.transport_cost_rwf, transportFeePercent());
  await notify(client, drivers.rows.map((row) => ({
    userId: row.user_id,
    type: "transport.job_available",
    params: {
      weight: Math.round(weightKg),
      crop: order.crop_name,
      from: context.pickup_district,
      to: context.hub_name,
      date: scheduledDate,
      fee: net,
    },
    data: { groupOrderId: order.id },
    sms: true,
  })));
}

// Hook: cancelling an order before pickup cancels its job.
async function cancelJobForOrder(client, order) {
  const result = await client.query(
    `UPDATE transport_jobs SET status = 'cancelled', cancelled_at = NOW(), updated_at = NOW()
     WHERE group_order_id = $1 AND status IN ('open', 'assigned')
     RETURNING driver_id`,
    [order.id],
  );
  const driverId = result.rows[0]?.driver_id;
  if (driverId) {
    await notify(client, {
      userId: driverId,
      type: "transport.cancelled",
      params: { crop: order.crop_name },
      data: { groupOrderId: order.id },
      sms: true,
    });
  }
}

onOrderReady(createJobForOrder);
onOrderCancelled(cancelJobForOrder);

/** Locks the order first, then the job, matching the lock order used by cancellation. */
export async function lockJob(client, jobId) {
  const found = await client.query("SELECT group_order_id FROM transport_jobs WHERE id = $1", [jobId]);
  if (found.rowCount === 0) {
    throw new HttpError(404, "Transport job not found.");
  }

  const order = await lockOrder(client, found.rows[0].group_order_id);
  const job = await client.query("SELECT * FROM transport_jobs WHERE id = $1 FOR UPDATE", [jobId]);
  return { job: job.rows[0], order };
}

/** Weight already committed to the driver's vehicle on the job's date. */
async function committedWeight(client, driverId, scheduledDate) {
  const result = await client.query(
    `SELECT COALESCE(SUM(weight_kg), 0) AS weight
     FROM transport_jobs
     WHERE driver_id = $1
       AND (status = 'picked_up' OR (status = 'assigned' AND scheduled_date = $2))`,
    [driverId, scheduledDate],
  );
  return Number(result.rows[0].weight);
}

export async function remainingCapacity(client, profile, scheduledDate) {
  return Number(profile.capacity_kg) - await committedWeight(client, profile.user_id, scheduledDate);
}

export async function acceptJob(client, jobId, driverId) {
  const profile = await eligibleDriverProfile(client, driverId);
  const { job, order } = await lockJob(client, jobId);
  if (job.status !== "open") {
    throw new HttpError(409, "This job has already been taken or is closed.");
  }
  if (job.requires_covered && !profile.is_covered && !profile.is_refrigerated) {
    throw new HttpError(409, "This load is perishable and needs a covered or refrigerated vehicle.");
  }
  if (Number(job.weight_kg) > await remainingCapacity(client, profile, job.scheduled_date)) {
    throw new HttpError(409, "This load does not fit in your vehicle's remaining capacity for that day.");
  }

  await client.query(
    `UPDATE transport_jobs SET status = 'assigned', driver_id = $2, assigned_at = NOW(), updated_at = NOW()
     WHERE id = $1`,
    [jobId, driverId],
  );
  await notify(client, (await memberIds(client, order)).map((userId) => ({
    userId,
    type: "transport.assigned",
    params: { driver: profile.full_name, plate: profile.vehicle_plate, crop: order.crop_name },
    data: { groupOrderId: order.id, transportJobId: jobId },
    sms: true,
  })));
}

export async function releaseJob(client, jobId, driverId) {
  const { job, order } = await lockJob(client, jobId);
  if (job.driver_id !== driverId || job.status !== "assigned") {
    throw new HttpError(409, "You can only withdraw from a job you hold that has not been picked up.");
  }

  await client.query(
    `UPDATE transport_jobs SET status = 'open', driver_id = NULL, assigned_at = NULL, updated_at = NOW()
     WHERE id = $1`,
    [jobId],
  );
  await notify(client, (await memberIds(client, order)).map((userId) => ({
    userId,
    type: "transport.unassigned",
    params: { crop: order.crop_name },
    data: { groupOrderId: order.id, transportJobId: jobId },
  })));
}

function codesMatch(expected, given) {
  if (typeof given !== "string" || !/^\d{6}$/.test(given)) {
    return false;
  }

  return timingSafeEqual(Buffer.from(expected), Buffer.from(given));
}

async function checkCode(client, job, { column, expected, given }) {
  if (job[column] >= MAX_CODE_ATTEMPTS) {
    throw new HttpError(423, "Too many wrong codes. Contact Ihinga support to continue.");
  }
  if (!codesMatch(expected, given)) {
    // The caller commits before reporting the wrong code, so the attempt is kept.
    await client.query(`UPDATE transport_jobs SET ${column} = ${column} + 1 WHERE id = $1`, [job.id]);
    return false;
  }

  return true;
}

/** Driver enters the farmer's pickup code: the goods are on the way. */
export async function confirmPickup(client, jobId, driverId, { code, photoUrl }) {
  const { job, order } = await lockJob(client, jobId);
  if (job.driver_id !== driverId || job.status !== "assigned") {
    throw new HttpError(409, "This job is not waiting for your pickup.");
  }
  if (!await checkCode(client, job, { column: "pickup_code_attempts", expected: job.pickup_code, given: code })) {
    return { ok: false };
  }

  await client.query(
    `UPDATE transport_jobs
     SET status = 'picked_up', picked_up_at = NOW(), pickup_photo_url = $2, updated_at = NOW()
     WHERE id = $1`,
    [jobId, photoUrl],
  );
  await client.query("UPDATE group_orders SET status = 'in_transit', updated_at = NOW() WHERE id = $1", [order.id]);

  const context = await orderContext(client, order.id);
  const participants = await activeParticipants(client, order.id);
  await notify(client, participants.map((p) => ({
    userId: p.buyer_id,
    type: "transport.picked_up",
    params: { crop: order.crop_name, hub: context.hub_name },
    data: { groupOrderId: order.id, transportJobId: jobId },
    sms: true,
  })));
  return { ok: true };
}

let saleProceedsSplitter = async (client, order, netProceeds) => [{ payeeId: order.farmer_id, amountRwf: netProceeds }];

/**
 * Lets another module decide who receives a sale's proceeds (for example the members of a
 * cooperative that pooled a harvest). The splitter returns [{ payeeId, amountRwf }].
 */
export function setSaleProceedsSplitter(splitter) {
  saleProceedsSplitter = splitter;
}

/** Pays the farmer(s) and the driver out of escrow. Platform fees stay in escrow as revenue. */
async function releaseEscrow(client, order, driverId) {
  const participants = await activeParticipants(client, order.id);
  const goods = participants
    .filter((p) => p.status === "paid")
    .reduce((sum, p) => sum + Number(p.goods_amount_rwf), 0);
  const proceeds = applyPercentDeduction(goods, marketplaceCommissionPercent());
  const transport = applyPercentDeduction(order.transport_cost_rwf, transportFeePercent());

  for (const share of await saleProceedsSplitter(client, order, proceeds.net)) {
    await createPayout(client, {
      payeeId: share.payeeId,
      amountRwf: share.amountRwf,
      kind: "sale_proceeds",
      purpose: PAYMENT_PURPOSE,
      referenceId: order.id,
    });
  }
  await createPayout(client, {
    payeeId: driverId,
    amountRwf: transport.net,
    kind: "transport_fee",
    purpose: PAYMENT_PURPOSE,
    referenceId: order.id,
  });
}

/** Driver enters a buyer's delivery code at the hub: delivery is confirmed and escrow is released. */
export async function confirmDelivery(client, jobId, driverId, { code, photoUrl }) {
  const { job, order } = await lockJob(client, jobId);
  if (job.driver_id !== driverId || job.status !== "picked_up") {
    throw new HttpError(409, "This job is not waiting for your delivery.");
  }
  if (!await checkCode(client, job, {
    column: "delivery_code_attempts",
    expected: order.delivery_code,
    given: code,
  })) {
    return { ok: false };
  }

  await client.query(
    `UPDATE transport_jobs
     SET status = 'delivered', delivered_at = NOW(), delivery_photo_url = $2, updated_at = NOW()
     WHERE id = $1`,
    [jobId, photoUrl],
  );
  await client.query(
    "UPDATE group_orders SET status = 'delivered', delivered_at = NOW(), updated_at = NOW() WHERE id = $1",
    [order.id],
  );
  await releaseEscrow(client, order, driverId);

  const context = await orderContext(client, order.id);
  await notify(client, [...await memberIds(client, order), driverId].map((userId) => ({
    userId,
    type: "transport.delivered",
    params: { crop: order.crop_name, hub: context.hub_name },
    data: { groupOrderId: order.id, transportJobId: jobId },
    sms: true,
  })));
  return { ok: true };
}
