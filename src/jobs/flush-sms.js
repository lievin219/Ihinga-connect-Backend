// Retries queued SMS. Run on a schedule (for example every minute with cron).
import "dotenv/config";
import { pool } from "../db.js";
import { flushSmsQueue } from "../notifications/service.js";

try {
  let total = { sent: 0, failed: 0 };
  for (;;) {
    const result = await flushSmsQueue();
    total = { sent: total.sent + result.sent, failed: total.failed + result.failed };
    if (result.sent + result.failed === 0) {
      break;
    }
  }
  console.log(`SMS queue flushed: ${total.sent} sent, ${total.failed} failed attempts.`);
} finally {
  await pool.end();
}
