import { randomUUID } from "node:crypto";
import { withTransaction } from "../db.js";
import { normalizePhone } from "../auth/validation.js";
import { askQuestion } from "../advice/service.js";
import { resolveDistrict } from "../lib/districts.js";
import { t } from "../lib/i18n.js";
import { QUANTITY_PATTERN } from "../lib/validation.js";
import { confirmGroupOrder, lockOrder } from "../orders/service.js";
import { checkProductCode } from "../verification/service.js";
import "./messages.js";

const con = (text) => `CON ${text}`;
const end = (text) => `END ${text}`;

async function findUser(db, phone) {
  const result = await db.query(
    "SELECT id, full_name, phone, district, role, preferred_language FROM users WHERE phone = $1 AND is_active = TRUE",
    [phone],
  );
  return result.rows[0] ?? null;
}

async function register(db, phone, inputs) {
  const [choice, name, district, consent] = inputs;
  if (inputs.length === 0) {
    return con(t("rw", "ussd.welcome"));
  }
  if (!["1", "2"].includes(choice)) {
    return end(t("rw", "ussd.invalid"));
  }

  const lang = choice === "2" ? "en" : "rw";
  if (inputs.length === 1) {
    return con(t(lang, "ussd.ask_name"));
  }
  if (name.length < 2 || name.length > 120) {
    return end(t(lang, "ussd.bad_name"));
  }
  if (inputs.length === 2) {
    return con(t(lang, "ussd.ask_district"));
  }

  let districtName;
  try {
    districtName = await resolveDistrict(db, district);
  } catch {
    return end(t(lang, "ussd.bad_district"));
  }
  if (inputs.length === 3) {
    return con(t(lang, "ussd.consent"));
  }
  if (consent !== "1") {
    return end(t(lang, "ussd.declined"));
  }

  // USSD farmers have no email or password; they can add them later through the web app.
  await db.query(
    `INSERT INTO users (id, full_name, phone, district, role, preferred_language, privacy_consent_at)
     VALUES ($1, $2, $3, $4, 'farmer', $5, NOW())
     ON CONFLICT (phone) DO NOTHING`,
    [randomUUID(), name, phone, districtName, lang],
  );
  return end(t(lang, "ussd.registered", { name }));
}

function addDays(days) {
  return new Date(Date.now() + days * 86400 * 1000).toISOString().slice(0, 10);
}

async function inputPrices(db, user, lang) {
  const district = await resolveDistrict(db, user.district).catch(() => null);
  const result = await db.query(
    `SELECT DISTINCT ON (p.id) p.name, p.unit, sp.price_rwf
     FROM subsidized_prices sp JOIN input_products p ON p.id = sp.product_id AND p.is_active
     WHERE sp.valid_from <= CURRENT_DATE AND (sp.valid_to IS NULL OR sp.valid_to >= CURRENT_DATE)
       AND (sp.district IS NULL OR sp.district = $1)
     ORDER BY p.id, (sp.district IS NOT NULL) DESC, sp.valid_from DESC
     LIMIT 6`,
    [district],
  );
  if (result.rowCount === 0) {
    return end(t(lang, "ussd.no_prices", { district: user.district }));
  }

  const lines = result.rows.map((row) => `${row.name}: ${Math.round(Number(row.price_rwf))} RWF/${row.unit}`).join("\n");
  return end(t(lang, "ussd.prices", { district: user.district, lines }));
}

async function sellHarvest(db, user, lang, [crop, quantity, price, days, confirm]) {
  if (crop === undefined) {
    return con(t(lang, "ussd.sell_crop"));
  }
  if (crop.length < 1 || crop.length > 100) {
    return end(t(lang, "ussd.invalid"));
  }
  if (quantity === undefined) {
    return con(t(lang, "ussd.sell_quantity"));
  }
  if (!QUANTITY_PATTERN.test(quantity) || Number(quantity) <= 0) {
    return end(t(lang, "ussd.bad_number"));
  }
  if (price === undefined) {
    return con(t(lang, "ussd.sell_price"));
  }
  if (!/^\d{1,9}$/.test(price)) {
    return end(t(lang, "ussd.bad_number"));
  }
  if (days === undefined) {
    return con(t(lang, "ussd.sell_days"));
  }
  if (!/^\d{1,3}$/.test(days) || Number(days) > 365) {
    return end(t(lang, "ussd.bad_number"));
  }

  const date = addDays(Number(days));
  const priceText = Number(price) > 0 ? `${price} RWF/kg` : t(lang, "ussd.no_price");
  if (confirm === undefined) {
    return con(t(lang, "ussd.sell_confirm", { quantity, crop, price: priceText, date }));
  }
  if (confirm !== "1") {
    return end(t(lang, "ussd.cancelled"));
  }

  const district = await resolveDistrict(db, user.district).catch(() => null);
  await db.query(
    `INSERT INTO crop_listings (id, farmer_id, crop_name, quantity_available, unit, unit_weight_kg,
                                price_per_unit_rwf, available_from, district)
     VALUES ($1, $2, $3, $4, 'kg', 1, $5, $6, $7)`,
    [randomUUID(), user.id, crop, quantity, Number(price) > 0 ? price : null, date, district],
  );
  return end(t(lang, "ussd.sell_done"));
}

async function marketPrices(db, lang, crop) {
  if (crop === undefined) {
    return con(t(lang, "ussd.market_crop"));
  }

  const [official, listings] = await Promise.all([
    db.query(
      `SELECT district, price_per_kg_rwf FROM market_prices
       WHERE crop_name ILIKE $1 AND observed_on >= CURRENT_DATE - 60
       ORDER BY observed_on DESC LIMIT 3`,
      [crop],
    ),
    db.query(
      `SELECT ROUND(MIN(price_per_unit_rwf / unit_weight_kg)) AS min, ROUND(MAX(price_per_unit_rwf / unit_weight_kg)) AS max
       FROM crop_listings
       WHERE is_available AND crop_name ILIKE $1 AND price_per_unit_rwf IS NOT NULL AND unit_weight_kg IS NOT NULL`,
      [crop],
    ),
  ]);
  const lines = official.rows.map((row) => `${row.district} ${Math.round(Number(row.price_per_kg_rwf))} RWF/kg`);
  if (listings.rows[0].min !== null) {
    lines.push(`Ihinga ${listings.rows[0].min}-${listings.rows[0].max} RWF/kg`);
  }
  if (lines.length === 0) {
    return end(t(lang, "ussd.market_none", { crop }));
  }

  return end(t(lang, "ussd.market", { crop, lines: lines.join("; ") }));
}

async function activeOrders(db, farmerId) {
  const result = await db.query(
    `SELECT o.id, o.crop_name, o.unit, o.status, o.price_per_unit_rwf, j.pickup_code, j.status AS job_status,
            (SELECT SUM(p.quantity) FROM group_order_participants p
             WHERE p.group_order_id = o.id AND p.status IN ('joined', 'paid')) AS quantity
     FROM group_orders o
     LEFT JOIN transport_jobs j ON j.group_order_id = o.id AND j.status IN ('open', 'assigned')
     WHERE o.farmer_id = $1 AND o.status IN ('open', 'awaiting_payment', 'ready_for_pickup', 'in_transit')
     ORDER BY o.created_at, o.id
     LIMIT 5`,
    [farmerId],
  );
  return result.rows;
}

async function myOrders(db, user, lang, [selection, decision]) {
  const orders = await activeOrders(db, user.id);
  if (orders.length === 0) {
    return end(t(lang, "ussd.no_orders"));
  }

  const describe = (order) => t(lang, "ussd.order_status", {
    crop: order.crop_name,
    status: t(lang, `ussd.status.${order.status}`),
    code: order.pickup_code ? t(lang, "ussd.pickup_code", { code: order.pickup_code }) : "",
  });
  if (selection === undefined) {
    const lines = orders.map((order, index) => `${index + 1}. ${order.crop_name} ${Number(order.quantity)} ${order.unit}`);
    return con(t(lang, "ussd.orders", { lines: lines.join("\n") }));
  }

  const order = orders[Number(selection) - 1];
  if (!order) {
    return end(t(lang, "ussd.invalid"));
  }
  if (order.status !== "open") {
    return end(describe(order));
  }
  if (decision === undefined) {
    return con(t(lang, "ussd.order_confirm", {
      crop: order.crop_name,
      quantity: Number(order.quantity),
      unit: order.unit,
      amount: Math.round(Number(order.quantity) * Number(order.price_per_unit_rwf)),
    }));
  }
  if (decision !== "1") {
    return end(t(lang, "ussd.cancelled"));
  }

  await withTransaction(async (client) => {
    const locked = await lockOrder(client, order.id);
    if (locked.farmer_id === user.id) {
      await confirmGroupOrder(client, locked);
    }
  });
  return end(t(lang, "ussd.order_confirmed"));
}

async function checkCode(db, user, lang, code) {
  if (code === undefined) {
    return con(t(lang, "ussd.check_code"));
  }

  const outcome = await checkProductCode(db, code, {
    userId: user.id,
    channel: "ussd",
    district: await resolveDistrict(db, user.district).catch(() => null),
  });
  return end(t(lang, `ussd.code_${outcome.result}`, {
    product: outcome.product?.name ?? "",
    batch: outcome.batchNumber ?? "",
  }));
}

async function farmerMenu(db, user, inputs) {
  const lang = user.preferred_language;
  const [choice, ...rest] = inputs;
  switch (choice) {
    case undefined:
      return con(t(lang, "ussd.menu"));
    case "1":
      return inputPrices(db, user, lang);
    case "2":
      return sellHarvest(db, user, lang, rest);
    case "3":
      return marketPrices(db, lang, rest[0]);
    case "4": {
      if (rest[0] === undefined) {
        return con(t(lang, "ussd.ask_question"));
      }
      if (rest[0].length < 5) {
        return end(t(lang, "ussd.invalid"));
      }
      await withTransaction(async (client) => askQuestion(client, {
        farmerId: user.id,
        body: rest[0].slice(0, 2000),
        channel: "ussd",
        language: lang,
        district: await resolveDistrict(client, user.district).catch(() => null),
      }));
      return end(t(lang, "ussd.question_received"));
    }
    case "5":
      return checkCode(db, user, lang, rest[0]);
    case "6":
      return myOrders(db, user, lang, rest);
    case "7": {
      const next = lang === "rw" ? "en" : "rw";
      await db.query("UPDATE users SET preferred_language = $2, updated_at = NOW() WHERE id = $1", [user.id, next]);
      return end(t(next, "ussd.language_changed"));
    }
    default:
      return end(t(lang, "ussd.invalid"));
  }
}

/**
 * Handles one USSD request. `text` is everything the user typed this session, joined by "*"
 * (the Africa's Talking convention), so each request replays the path from the main menu.
 * Returns a "CON ..." (continue) or "END ..." (finish) response.
 */
export async function handleUssd(db, { phoneNumber, text }) {
  let phone;
  try {
    phone = normalizePhone(phoneNumber);
  } catch {
    return end(t("rw", "ussd.error"));
  }

  const inputs = typeof text === "string" && text.length > 0 ? text.split("*").map((part) => part.trim()) : [];
  const user = await findUser(db, phone);
  if (!user) {
    return register(db, phone, inputs);
  }
  if (user.role !== "farmer") {
    return end(t(user.preferred_language, "ussd.farmers_only"));
  }

  return farmerMenu(db, user, inputs);
}
