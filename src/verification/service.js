import { randomUUID } from "node:crypto";
import { registerMessages } from "../lib/i18n.js";

registerMessages({
  en: {
    "counterfeit.new.title": "Suspected fake product reported",
    "counterfeit.new.body": "A farmer in {district} reported a suspected fake: {subject}. Review it in the dashboard.",
    "counterfeit.updated.title": "Your fake product report: {status}",
    "counterfeit.updated.body": "Your report about {subject} is now {status}. {note}",
  },
  rw: {
    "counterfeit.new.title": "Hatanzwe raporo y'igicuruzwa gikekwaho kuba impimbano",
    "counterfeit.new.body": "Umuhinzi wo mu karere ka {district} yatanze raporo: {subject}. Yisuzume ku rubuga.",
    "counterfeit.updated.title": "Raporo yawe: {status}",
    "counterfeit.updated.body": "Raporo yawe kuri {subject} ubu ni {status}. {note}",
  },
});

export function normalizeCode(value) {
  if (typeof value !== "string") {
    return null;
  }

  const code = value.trim().toUpperCase().replace(/\s+/g, "");
  return /^[A-Z0-9-]{6,40}$/.test(code) ? code : null;
}

/**
 * Checks an authenticity code and logs the check for aggregate reporting.
 * @returns {{ result: "genuine"|"recalled"|"expired"|"unknown", product?: object, batchNumber?: string, expiresOn?: string }}
 */
export async function checkProductCode(db, rawCode, { userId = null, channel = "web", district = null } = {}) {
  const code = normalizeCode(rawCode);
  let outcome = { result: "unknown" };

  if (code) {
    const found = await db.query(
      `SELECT pc.status, pc.batch_number, TO_CHAR(pc.expires_on, 'YYYY-MM-DD') AS expires_on,
              pc.expires_on < CURRENT_DATE AS expired,
              p.id AS product_id, p.name, p.category, p.manufacturer, p.registration_number
       FROM product_codes pc JOIN input_products p ON p.id = pc.product_id
       WHERE pc.code = $1`,
      [code],
    );
    const row = found.rows[0];
    if (row) {
      let result = "genuine";
      if (row.status === "recalled") {
        result = "recalled";
      } else if (row.expired) {
        result = "expired";
      }
      outcome = {
        result,
        product: {
          id: row.product_id,
          name: row.name,
          category: row.category,
          manufacturer: row.manufacturer,
          registrationNumber: row.registration_number,
        },
        batchNumber: row.batch_number,
        expiresOn: row.expires_on,
      };
    }
  }

  await db.query(
    `INSERT INTO verification_checks (id, code, result, product_id, checked_by, channel, district)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [randomUUID(), (code ?? String(rawCode ?? "")).slice(0, 40), outcome.result, outcome.product?.id ?? null,
      userId, channel, district],
  );

  return { code, ...outcome };
}
