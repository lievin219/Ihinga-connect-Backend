import { withTransaction } from "../db.js";
import { normalizePhone } from "../auth/validation.js";
import { askQuestion } from "../advice/service.js";
import { resolveDistrict } from "../lib/districts.js";
import { t } from "../lib/i18n.js";
import { sendSms } from "../notifications/sms.js";
import { checkProductCode } from "../verification/service.js";
import { createPriceAlert } from "../market/alerts.js";
import { createPestReport } from "../advice/pests.js";
import "./messages.js";

const COMMANDS = {
  BAZA: "ask",
  ASK: "ask",
  IGICIRO: "price",
  PRICE: "price",
  GENZURA: "check",
  CHECK: "check",
  MENYESHA: "alert",
  ALERT: "alert",
  UDUKOKO: "pest",
  PEST: "pest",
};

const STOP_WORDS = new Set(["HAGARIKA", "STOP"]);

/** MENYESHA <crop> <price>: farmers hear when the price rises to it, buyers when it falls to it. */
async function alertReply(db, lang, user, argument) {
  if (STOP_WORDS.has(argument.toUpperCase())) {
    await db.query("UPDATE price_alerts SET is_active = FALSE WHERE user_id = $1 AND is_active", [user.id]);
    return t(lang, "sms.alert_stopped");
  }
  const parsed = /^(.{1,100}?)\s+(\d{1,9})(?:\s*(?:rwf|frw)?)?$/i.exec(argument);
  if (!parsed) {
    return t(lang, "sms.alert_help");
  }
  const district = await resolveDistrict(db, user.district).catch(() => null);
  const direction = user.role === "customer" ? "below" : "above";
  try {
    await createPriceAlert(db, user.id, { cropName: parsed[1], district, direction, target: parsed[2] });
  } catch {
    return t(lang, "sms.alert_full");
  }
  return t(lang, `sms.alert_set_${direction}`, { crop: parsed[1], price: parsed[2], district: district ?? "Rwanda" });
}

async function priceReply(db, lang, crop) {
  const result = await db.query(
    `SELECT ROUND(AVG(price_per_unit_rwf / unit_weight_kg)) AS avg, COUNT(*)::int AS count
     FROM crop_listings
     WHERE is_available AND crop_name ILIKE $1 AND price_per_unit_rwf IS NOT NULL AND unit_weight_kg IS NOT NULL`,
    [crop],
  );
  const official = await db.query(
    `SELECT district, price_per_kg_rwf FROM market_prices
     WHERE crop_name ILIKE $1 AND observed_on >= CURRENT_DATE - 60
     ORDER BY observed_on DESC LIMIT 2`,
    [crop],
  );
  const lines = official.rows.map((row) => `${row.district} ${Math.round(Number(row.price_per_kg_rwf))} RWF/kg`);
  if (result.rows[0].count > 0) {
    lines.push(`Ihinga ~${result.rows[0].avg} RWF/kg (${result.rows[0].count})`);
  }

  return lines.length > 0
    ? t(lang, "ussd.market", { crop, lines: lines.join("; ") })
    : t(lang, "ussd.market_none", { crop });
}

/**
 * Handles an incoming SMS. Supported commands (Kinyarwanda or English keyword, then text):
 *   BAZA|ASK <question>, IGICIRO|PRICE <crop>, GENZURA|CHECK <code>, MENYESHA|ALERT <crop> <price> or STOP,
 *   UDUKOKO|PEST <crop> <what you see> (farmers).
 * Answers to questions arrive later as notifications; other commands reply at once.
 */
export async function handleInboundSms(db, { from, text }) {
  let phone;
  try {
    phone = normalizePhone(from);
  } catch {
    return { handled: false };
  }

  const userResult = await db.query(
    "SELECT id, district, role, preferred_language FROM users WHERE phone = $1 AND is_active = TRUE",
    [phone],
  );
  const user = userResult.rows[0];
  const lang = user?.preferred_language ?? "rw";
  const match = /^\s*(\S+)\s*(.*)$/s.exec(typeof text === "string" ? text : "");
  const command = COMMANDS[match?.[1]?.toUpperCase() ?? ""];
  const argument = (match?.[2] ?? "").trim().slice(0, 2000);

  if (!command || argument.length === 0) {
    await sendSms(phone, t(lang, "sms.help"));
    return { handled: true, command: "help" };
  }
  if (command === "price") {
    await sendSms(phone, await priceReply(db, lang, argument.slice(0, 100)));
    return { handled: true, command };
  }
  if (command === "check") {
    const outcome = await checkProductCode(db, argument, { userId: user?.id ?? null, channel: "sms" });
    await sendSms(phone, t(lang, `ussd.code_${outcome.result}`, {
      product: outcome.product?.name ?? "",
      batch: outcome.batchNumber ?? "",
    }));
    return { handled: true, command };
  }

  if (command === "alert") {
    await sendSms(phone, user ? await alertReply(db, lang, user, argument) : t(lang, "sms.unregistered"));
    return { handled: true, command };
  }

  if (!user || user.role !== "farmer") {
    await sendSms(phone, t(lang, user ? "ussd.farmers_only" : "sms.unregistered"));
    return { handled: true, command: "rejected" };
  }
  if (command === "pest") {
    // UDUKOKO <crop> <what you see>: the first word is the crop.
    const parsed = /^(\S{2,100})\s+(.{5,1000})$/s.exec(argument);
    const district = await resolveDistrict(db, user.district).catch(() => null);
    if (!parsed || !district) {
      await sendSms(phone, t(lang, "sms.pest_help"));
      return { handled: true, command: "help" };
    }
    await withTransaction((client) => createPestReport(client, {
      reporterId: user.id, cropName: parsed[1], kind: "other", description: parsed[2], district, channel: "sms",
    }));
    await sendSms(phone, t(lang, "sms.pest_received", { crop: parsed[1] }));
    return { handled: true, command };
  }
  if (argument.length < 5) {
    await sendSms(phone, t(lang, "sms.help"));
    return { handled: true, command: "help" };
  }

  await withTransaction(async (client) => askQuestion(client, {
    farmerId: user.id,
    body: argument,
    channel: "sms",
    language: lang,
    district: await resolveDistrict(client, user.district).catch(() => null),
  }));
  return { handled: true, command };
}
