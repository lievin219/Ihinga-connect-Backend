import { Router } from "express";
import { pool } from "../db.js";
import { asyncRoute } from "../http.js";
import { authenticate, requireRole } from "../auth/middleware.js";
import { HttpError } from "../auth/errors.js";
import {
  parsePagination,
  requireEnum,
  requireObject,
  requireUuid,
} from "../lib/validation.js";
import {
  completePayment,
  publicPayment,
  publicPayout,
  refreshPayment,
  schedulePayoutProcessing,
} from "./service.js";
import { providerName } from "./providers.js";

const router = Router();

// MTN MoMo calls this when a collection settles. The body is not trusted: the status is
// re-read from MTN using the reference, so a forged callback cannot mark a payment paid.
async function mtnCallback(request, response) {
  const reference = request.body?.externalId ?? request.body?.referenceId;
  if (typeof reference === "string" && /^[0-9a-f-]{36}$/i.test(reference)) {
    try {
      await refreshPayment(reference.toLowerCase());
    } catch (error) {
      console.error("MTN callback refresh failed:", error.message);
    }
  }

  response.status(200).json({ received: true });
}

router.post("/callbacks/mtn", asyncRoute(mtnCallback));
router.put("/callbacks/mtn", asyncRoute(mtnCallback));

router.use(authenticate);

router.get("/mine", asyncRoute(async (request, response) => {
  const { limit, offset } = parsePagination(request.query);
  const result = await pool.query(
    `SELECT * FROM payments WHERE payer_id = $1
     ORDER BY created_at DESC, id LIMIT $2 OFFSET $3`,
    [request.authUser.id, limit, offset],
  );
  response.json({ items: result.rows.map(publicPayment), pagination: { limit, offset } });
}));

router.get("/payouts/mine", asyncRoute(async (request, response) => {
  const { limit, offset } = parsePagination(request.query);
  const result = await pool.query(
    `SELECT * FROM payouts WHERE payee_id = $1
     ORDER BY created_at DESC, id LIMIT $2 OFFSET $3`,
    [request.authUser.id, limit, offset],
  );
  response.json({ items: result.rows.map(publicPayout), pagination: { limit, offset } });
}));

router.post("/payouts/:payoutId/retry", requireRole("admin"), asyncRoute(async (request, response) => {
  const id = requireUuid(request.params.payoutId, "payoutId");
  const result = await pool.query(
    `UPDATE payouts SET status = 'pending', attempts = 0, failure_reason = NULL
     WHERE id = $1 AND status = 'failed'
     RETURNING *`,
    [id],
  );
  if (result.rowCount === 0) {
    throw new HttpError(404, "Failed payout not found.");
  }

  schedulePayoutProcessing();
  response.json({ payout: publicPayout(result.rows[0]) });
}));

async function ownPayment(request) {
  const id = requireUuid(request.params.paymentId, "paymentId");
  const result = await pool.query("SELECT * FROM payments WHERE id = $1", [id]);
  const payment = result.rows[0];
  if (!payment || (payment.payer_id !== request.authUser.id && request.authUser.role !== "admin")) {
    throw new HttpError(404, "Payment not found.");
  }

  return payment;
}

router.get("/:paymentId", asyncRoute(async (request, response) => {
  let payment = await ownPayment(request);
  if (payment.status === "pending" && payment.provider !== "mock") {
    payment = await refreshPayment(payment.id).catch(() => payment);
  }

  response.json({ payment: publicPayment(payment) });
}));

// Development aid: confirm or fail a mock payment as if the payer answered the phone prompt.
router.post("/:paymentId/simulate", asyncRoute(async (request, response) => {
  if (providerName() !== "mock" || process.env.NODE_ENV === "production") {
    throw new HttpError(404, "Not found");
  }

  const payment = await ownPayment(request);
  const outcome = requireEnum(requireObject(request.body).outcome, "outcome", ["succeeded", "failed"]);
  const updated = await completePayment(payment.id, outcome, outcome === "failed" ? "Declined by payer." : null);
  response.json({ payment: publicPayment(updated) });
}));

export default router;
