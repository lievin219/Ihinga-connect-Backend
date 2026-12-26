import "dotenv/config";
import { pool } from "./db.js";
import { runMigrations } from "./migrator.js";

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is required. Configure it in .env before running migrations.");
}

try {
  await runMigrations(pool);
} finally {
  await pool.end();
}
