import "dotenv/config";
import pg from "pg";

const { Pool, types } = pg;

// Return DATE columns as "YYYY-MM-DD" strings instead of local-midnight Date objects,
// which shift to the previous day when serialized from a timezone east of UTC (like Kigali).
types.setTypeParser(1082, (value) => value);

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

export async function withTransaction(callback) {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    const result = await callback(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      console.error("Database transaction rollback failed:", rollbackError);
    }

    throw error;
  } finally {
    client.release();
  }
}
