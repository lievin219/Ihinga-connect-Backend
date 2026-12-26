import { timingSafeEqual } from "node:crypto";
import express, { Router } from "express";
import { pool } from "../db.js";
import { asyncRoute } from "../http.js";
import { HttpError } from "../auth/errors.js";
import { t } from "../lib/i18n.js";
import { scheduleSmsFlush } from "../notifications/service.js";
import { handleInboundSms } from "./sms-inbound.js";
import { handleUssd } from "./ussd.js";

const router = Router();

// Telecom callbacks are form-encoded and unsigned, so they carry a shared secret: configure the
// callback URL as .../api/channels/ussd?key=<CHANNEL_CALLBACK_SECRET>. Required in production.
function requireCallbackSecret(request, response, next) {
  const secret = process.env.CHANNEL_CALLBACK_SECRET;
  if (!secret) {
    if (process.env.NODE_ENV === "production") {
      return next(new HttpError(503, "CHANNEL_CALLBACK_SECRET is not configured."));
    }
    return next();
  }

  const given = Buffer.from(String(request.query.key ?? ""));
  const expected = Buffer.from(secret);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return next(new HttpError(403, "Forbidden"));
  }

  return next();
}

router.use(express.urlencoded({ extended: false, limit: "10kb" }));
router.use(requireCallbackSecret);

router.post("/ussd", asyncRoute(async (request, response) => {
  let reply;
  try {
    reply = await handleUssd(pool, {
      phoneNumber: request.body?.phoneNumber,
      text: request.body?.text ?? "",
    });
  } catch (error) {
    console.error("USSD request failed:", error);
    reply = `END ${t("rw", "ussd.error")}`;
  }

  scheduleSmsFlush();
  response.type("text/plain").send(reply);
}));

router.post("/sms", asyncRoute(async (request, response) => {
  try {
    await handleInboundSms(pool, { from: request.body?.from, text: request.body?.text });
  } catch (error) {
    console.error("Inbound SMS failed:", error);
  }

  scheduleSmsFlush();
  response.status(200).json({ received: true });
}));

export default router;
