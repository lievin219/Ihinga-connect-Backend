import { randomUUID } from "node:crypto";
import { pool } from "../db.js";
import { t } from "../lib/i18n.js";
import { sendSms } from "./sms.js";

const MAX_SMS_ATTEMPTS = 3;

/**
 * Records notifications for one or more users, rendered in each user's language.
 * Run inside the caller's transaction; call scheduleSmsFlush() after it commits
 * so SMS are only sent for changes that were actually saved.
 *
 * @param db a pg client or pool
 * @param {Array<{userId: string, type: string, params?: object, data?: object, sms?: boolean}>} items
 *   `type` is a message key prefix: `${type}.title` and `${type}.body` must exist in the catalogue,
 *   unless `localized` gives ready-made text per language: { rw: { title, body }, en: { title, body } }.
 *   `localizedParams` ({ name: messageKey }) fills a parameter with a word in the user's language.
 */
export async function notify(db, items) {
  const list = Array.isArray(items) ? items : [items];
  if (list.length === 0) {
    return;
  }

  const users = await db.query(
    "SELECT id, preferred_language FROM users WHERE id = ANY($1::uuid[])",
    [[...new Set(list.map((item) => item.userId))]],
  );
  const languages = new Map(users.rows.map((row) => [row.id, row.preferred_language]));

  for (const item of list) {
    if (!languages.has(item.userId)) {
      continue;
    }

    const language = languages.get(item.userId);
    const localized = item.localized?.[language] ?? item.localized?.en;
    // localizedParams: { name: messageKey } puts a translated word into the text, e.g. "pest" / "udukoko".
    const params = { ...item.params };
    for (const [name, key] of Object.entries(item.localizedParams ?? {})) {
      params[name] = t(language, key);
    }
    await db.query(
      `INSERT INTO notifications (id, user_id, type, title, body, data, sms_status)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        randomUUID(),
        item.userId,
        item.type,
        localized ? localized.title : t(language, `${item.type}.title`, params),
        localized ? localized.body : t(language, `${item.type}.body`, params),
        JSON.stringify(item.data ?? {}),
        item.sms ? "queued" : "not_requested",
      ],
    );
  }
}

/** Sends queued SMS. Safe to run concurrently: rows are claimed with SKIP LOCKED. */
export async function flushSmsQueue({ batchSize = 50 } = {}) {
  const client = await pool.connect();
  let sent = 0;
  let failed = 0;

  try {
    await client.query("BEGIN");
    const queued = await client.query(
      `SELECT n.id, n.body, u.phone
       FROM notifications n
       JOIN users u ON u.id = n.user_id
       WHERE n.sms_status = 'queued'
       ORDER BY n.created_at
       LIMIT $1
       FOR UPDATE OF n SKIP LOCKED`,
      [batchSize],
    );

    for (const row of queued.rows) {
      try {
        await sendSms(row.phone, row.body);
        await client.query(
          "UPDATE notifications SET sms_status = 'sent', sms_attempts = sms_attempts + 1, sms_error = NULL WHERE id = $1",
          [row.id],
        );
        sent += 1;
      } catch (error) {
        await client.query(
          `UPDATE notifications
           SET sms_attempts = sms_attempts + 1,
               sms_error = $2,
               sms_status = CASE WHEN sms_attempts + 1 >= $3 THEN 'failed' ELSE 'queued' END
           WHERE id = $1`,
          [row.id, String(error.message).slice(0, 500), MAX_SMS_ATTEMPTS],
        );
        failed += 1;
      }
    }

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }

  return { sent, failed };
}

/** Fire-and-forget flush after a request commits. Failures stay queued for the job runner. */
export function scheduleSmsFlush() {
  if (process.env.BACKGROUND_DISPATCH === "false") {
    return;
  }

  setImmediate(() => {
    flushSmsQueue().catch((error) => {
      console.error("SMS queue flush failed:", error.message);
    });
  });
}
