// Sends crop-calendar tips that are due. Run once a day (for example at 07:00 Kigali time).
import "dotenv/config";
import { pool, withTransaction } from "../db.js";
import { sendDueTips } from "../advice/service.js";
import { flushSmsQueue } from "../notifications/service.js";

try {
  const sent = await withTransaction((client) => sendDueTips(client));
  await flushSmsQueue({ batchSize: 500 });
  console.log(`Queued ${sent} tip(s).`);
} finally {
  await pool.end();
}
