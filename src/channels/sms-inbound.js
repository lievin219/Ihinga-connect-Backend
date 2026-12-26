import { withTransaction } from "../db.js";
import { normalizePhone } from "../auth/validation.js";
import { askQuestion } from "../advice/service.js";
import { resolveDistrict } from "../lib/districts.js";
import { t } from "../lib/i18n.js";
import { sendSms } from "../notifications/sms.js";
import { checkProductCode } from "../verification/service.js";
import "./messages.js";

const COMMANDS = {
  BAZA: "ask",
  ASK: "ask",
  IGICIRO: "price",
  PRICE: "price",
  GENZURA: "check",
  CHECK: "check",
};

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
 *   BAZA|ASK <question>, IGICIRO|PRICE <crop>, GENZURA|CHECK <code>.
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

  if (!user || user.role !== "farmer") {
    await sendSms(phone, t(lang, user ? "ussd.farmers_only" : "sms.unregistered"));
    return { handled: true, command: "rejected" };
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
