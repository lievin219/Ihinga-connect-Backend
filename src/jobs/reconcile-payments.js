// Re-checks pending mobile money collections and sends or re-checks pending payouts.
// Run on a schedule (for example every minute with cron).
import "dotenv/config";
import { pool } from "../db.js";
import { processPendingPayouts, refreshPayment } from "../payments/service.js";

try {
  const pending = await pool.query(
    `SELECT id FROM payments
     WHERE status = 'pending' AND provider_reference IS NOT NULL AND created_at < NOW() - INTERVAL '1 minute'
     ORDER BY created_at
     LIMIT 200`,
  );
  let settled = 0;
  for (const { id } of pending.rows) {
    try {
      const payment = await refreshPayment(id);
      if (payment.status !== "pending") {
        settled += 1;
      }
    } catch (error) {
      console.error(`Payment ${id} status check failed:`, error.message);
    }
  }

  const payouts = await processPendingPayouts({ batchSize: 200 });
  console.log(`Payments settled: ${settled}/${pending.rowCount}. Payouts:`, payouts);
} finally {
  await pool.end();
}
