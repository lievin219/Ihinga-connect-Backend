// Releases drivers who missed their pickup day and sends the job to backup drivers.
// Run every hour (and early each morning).
import "dotenv/config";
import { pool } from "../db.js";
import { flushSmsQueue } from "../notifications/service.js";
import { reassignOverdueJobs } from "../transport/service.js";

try {
  const reassigned = await reassignOverdueJobs();
  await flushSmsQueue({ batchSize: 200 });
  console.log(`Reassigned ${reassigned} transport job(s).`);
} finally {
  await pool.end();
}
