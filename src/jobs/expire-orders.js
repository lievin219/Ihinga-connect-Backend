// Cancels group orders whose payment deadline passed before every buyer paid.
// Paid buyers are refunded and reserved stock returns to the listing. Run every few minutes.
import "dotenv/config";
import { pool, withTransaction } from "../db.js";
import { flushSmsQueue } from "../notifications/service.js";
import { processPendingPayouts } from "../payments/service.js";
import { cancelGroupOrder, lockOrder } from "../orders/service.js";
// Registers the hook that cancels the transport job of an expired order.
import "../transport/service.js";

try {
  const overdue = await pool.query(
    `SELECT id FROM group_orders
     WHERE status = 'awaiting_payment' AND payment_due_at < NOW()
     ORDER BY payment_due_at
     LIMIT 200`,
  );

  let cancelled = 0;
  for (const { id } of overdue.rows) {
    try {
      await withTransaction(async (client) => {
        const order = await lockOrder(client, id);
        if (order.status === "awaiting_payment" && order.payment_due_at < new Date()) {
          await cancelGroupOrder(client, order, "Not every buyer paid before the deadline.");
          cancelled += 1;
        }
      });
    } catch (error) {
      console.error(`Could not expire group order ${id}:`, error.message);
    }
  }

  await processPendingPayouts({ batchSize: 200 });
  await flushSmsQueue({ batchSize: 200 });
  console.log(`Expired ${cancelled} group order(s).`);
} finally {
  await pool.end();
}
