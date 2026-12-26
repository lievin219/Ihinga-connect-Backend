import { randomUUID } from "node:crypto";
import { pool, withTransaction } from "../db.js";
import { HttpError } from "../auth/errors.js";
import { scheduleSmsFlush } from "../notifications/service.js";
import { getProvider, providerName } from "./providers.js";

const MAX_PAYOUT_ATTEMPTS = 5;
const handlers = new Map();

/**
 * Registers what happens when a payment for `purpose` settles.
 * Handlers run inside the transaction that records the new status.
 * @param {string} purpose
 * @param {{ onSucceeded?: Function, onFailed?: Function }} handler
 */
export function registerPaymentHandler(purpose, handler) {
  handlers.set(purpose, handler);
}

export function publicPayment(row) {
  return {
    id: row.id,
    amountRwf: row.amount_rwf,
    phone: row.phone,
    purpose: row.purpose,
    referenceId: row.reference_id,
    provider: row.provider,
    status: row.status,
    failureReason: row.failure_reason,
    createdAt: row.created_at,
    completedAt: row.completed_at,
  };
}

export function publicPayout(row) {
  return {
    id: row.id,
    amountRwf: row.amount_rwf,
    kind: row.kind,
    purpose: row.purpose,
    referenceId: row.reference_id,
    status: row.status,
    failureReason: row.failure_reason,
    createdAt: row.created_at,
    completedAt: row.completed_at,
  };
}

/** Records a pending collection. Call initiateCollection() after the transaction commits. */
export async function createPayment(client, { payerId, amountRwf, phone, purpose, referenceId }) {
  const result = await client.query(
    `INSERT INTO payments (id, payer_id, amount_rwf, phone, purpose, reference_id, provider)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING *`,
    [randomUUID(), payerId, amountRwf, phone, purpose, referenceId, providerName()],
  );
  return result.rows[0];
}

/** Asks the provider to collect a pending payment (an approval prompt on the payer's phone). */
export async function initiateCollection(paymentId) {
  const { rows } = await pool.query("SELECT * FROM payments WHERE id = $1", [paymentId]);
  const payment = rows[0];
  if (!payment || payment.status !== "pending" || payment.provider_reference) {
    return payment;
  }

  try {
    const result = await getProvider(payment.provider).requestCollection(payment);
    await pool.query(
      "UPDATE payments SET provider_reference = $2, updated_at = NOW() WHERE id = $1",
      [payment.id, result.providerReference],
    );
    if (result.status !== "pending") {
      return completePayment(payment.id, result.status);
    }
  } catch (error) {
    console.error("Payment collection request failed:", error.message);
    return completePayment(payment.id, "failed", "The mobile money request could not be started.");
  }

  const updated = await pool.query("SELECT * FROM payments WHERE id = $1", [payment.id]);
  return updated.rows[0];
}

/** Settles a pending payment exactly once and runs its purpose handler. */
export async function completePayment(paymentId, status, reason = null) {
  if (!["succeeded", "failed"].includes(status)) {
    throw new Error(`Invalid payment completion status: ${status}`);
  }

  const payment = await withTransaction(async (client) => {
    const locked = await client.query("SELECT * FROM payments WHERE id = $1 FOR UPDATE", [paymentId]);
    const current = locked.rows[0];
    if (!current) {
      throw new HttpError(404, "Payment not found.");
    }
    if (current.status !== "pending") {
      return current;
    }

    const updated = await client.query(
      `UPDATE payments
       SET status = $2, failure_reason = $3, completed_at = NOW(), updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [paymentId, status, status === "failed" ? (reason ?? "Payment failed.") : null],
    );
    const handler = handlers.get(current.purpose);
    const hook = status === "succeeded" ? handler?.onSucceeded : handler?.onFailed;
    if (hook) {
      await hook(client, updated.rows[0]);
    }

    return updated.rows[0];
  });

  scheduleSmsFlush();
  schedulePayoutProcessing();
  return payment;
}

/** Re-checks a pending payment with the provider. Provider callbacks are never trusted on their own. */
export async function refreshPayment(paymentId) {
  const { rows } = await pool.query("SELECT * FROM payments WHERE id = $1", [paymentId]);
  const payment = rows[0];
  if (!payment || payment.status !== "pending" || !payment.provider_reference) {
    return payment;
  }

  const result = await getProvider(payment.provider).getCollectionStatus(payment);
  if (result.status === "pending") {
    return payment;
  }

  return completePayment(payment.id, result.status, result.reason);
}

/** Records a payout from escrow inside the caller's transaction. Sent later by processPendingPayouts(). */
export async function createPayout(client, { payeeId, amountRwf, kind, purpose, referenceId }) {
  if (Number(amountRwf) <= 0) {
    return null;
  }

  const payee = await client.query("SELECT phone FROM users WHERE id = $1", [payeeId]);
  const result = await client.query(
    `INSERT INTO payouts (id, payee_id, amount_rwf, phone, kind, purpose, reference_id, provider)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING *`,
    [randomUUID(), payeeId, amountRwf, payee.rows[0].phone, kind, purpose, referenceId, providerName()],
  );
  return result.rows[0];
}

export async function escrowSummary(db, purpose, referenceId) {
  const result = await db.query(
    `SELECT
       COALESCE((SELECT SUM(amount_rwf) FROM payments
                 WHERE purpose = $1 AND reference_id = $2 AND status = 'succeeded'), 0) AS collected,
       COALESCE((SELECT SUM(amount_rwf) FROM payouts
                 WHERE purpose = $1 AND reference_id = $2 AND status <> 'failed'), 0) AS paid_out`,
    [purpose, referenceId],
  );
  const collected = Number(result.rows[0].collected);
  const paidOut = Number(result.rows[0].paid_out);
  return { collectedRwf: collected, paidOutRwf: paidOut, heldRwf: collected - paidOut };
}

async function sendOrCheckPayout(client, payout) {
  const provider = getProvider(payout.provider);
  try {
    const result = payout.provider_reference
      ? await provider.getPayoutStatus(payout)
      : await provider.sendPayout(payout);
    await client.query(
      `UPDATE payouts
       SET provider_reference = COALESCE($2, provider_reference),
           status = $3,
           attempts = attempts + 1,
           failure_reason = $4,
           completed_at = CASE WHEN $3 = 'succeeded' THEN NOW() ELSE completed_at END
       WHERE id = $1`,
      [payout.id, result.providerReference ?? null, result.status, result.reason ?? null],
    );
    return result.status;
  } catch (error) {
    await client.query(
      `UPDATE payouts
       SET attempts = attempts + 1,
           failure_reason = $2,
           status = CASE WHEN attempts + 1 >= $3 THEN 'failed' ELSE 'pending' END
       WHERE id = $1`,
      [payout.id, String(error.message).slice(0, 500), MAX_PAYOUT_ATTEMPTS],
    );
    return "error";
  }
}

/** Sends new payouts and re-checks in-flight ones. Safe to run concurrently. */
export async function processPendingPayouts({ batchSize = 50 } = {}) {
  const counts = { succeeded: 0, pending: 0, failed: 0, error: 0 };
  await withTransaction(async (client) => {
    const pending = await client.query(
      `SELECT * FROM payouts
       WHERE status = 'pending'
       ORDER BY created_at
       LIMIT $1
       FOR UPDATE SKIP LOCKED`,
      [batchSize],
    );
    for (const payout of pending.rows) {
      counts[await sendOrCheckPayout(client, payout)] += 1;
    }
  });
  return counts;
}

export function schedulePayoutProcessing() {
  if (process.env.BACKGROUND_DISPATCH === "false") {
    return;
  }

  setImmediate(() => {
    processPendingPayouts().catch((error) => {
      console.error("Payout processing failed:", error.message);
    });
  });
}
