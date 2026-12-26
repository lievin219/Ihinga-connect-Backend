import { once } from "node:events";
import { randomUUID } from "node:crypto";

export const testDatabaseUrl = process.env.TEST_DATABASE_URL;
export const skipReason = testDatabaseUrl
  ? false
  : "set TEST_DATABASE_URL to a disposable PostgreSQL database to run integration tests";

let phoneCounter = 0;

function databaseName(url) {
  return url.match(/\/([^/?]+)(?:\?.*)?$/)?.[1] ?? "";
}

export async function setupTestApp() {
  if (!databaseName(testDatabaseUrl).includes("test")) {
    throw new Error("Refusing to reset a database whose name does not contain 'test'.");
  }

  process.env.DATABASE_URL = testDatabaseUrl;
  process.env.NODE_ENV = "test";
  process.env.JWT_SECRET = "integration-test-secret-that-is-long-enough-123456";
  process.env.EMAIL_TRANSPORT = "log";
  process.env.SMS_PROVIDER = "log";
  process.env.PAYMENT_PROVIDER = "mock";
  process.env.APP_BASE_URL = "http://localhost:5173";
  process.env.LOG_OUTBOUND = "false";
  process.env.BACKGROUND_DISPATCH = "false";
  process.env.CHANNEL_CALLBACK_SECRET = "test-channel-secret";

  const { pool } = await import("../../src/db.js");
  try {
    await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    const { runMigrations } = await import("../../src/migrator.js");
    await runMigrations(pool, { log: () => {} });
  } catch (error) {
    await pool.end();
    throw error;
  }

  const { default: app } = await import("../../src/app.js");
  const { signAccessToken } = await import("../../src/auth/tokens.js");
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  async function request(method, path, { token, body, form, headers = {} } = {}) {
    let payload;
    const contentType = {};
    if (form !== undefined) {
      payload = new URLSearchParams(form);
      contentType["content-type"] = "application/x-www-form-urlencoded";
    } else if (body !== undefined) {
      payload = JSON.stringify(body);
      contentType["content-type"] = "application/json";
    }
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...contentType,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: payload,
    });
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }

    return { status: response.status, body: json, headers: response.headers };
  }

  async function createUser({ role = "farmer", district = "Musanze", fullName } = {}) {
    phoneCounter += 1;
    const id = randomUUID();
    const phone = `+25078${String(Date.now() % 10000).padStart(4, "0")}${String(phoneCounter).padStart(3, "0")}`;
    const result = await pool.query(
      `INSERT INTO users (id, full_name, phone, email, district, role, password_hash, email_verified_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'test-hash', NOW())
       RETURNING *`,
      [id, fullName ?? `Test ${role} ${phoneCounter}`, phone, `${id}@example.com`, district, role],
    );

    return { ...result.rows[0], token: signAccessToken(id, 0) };
  }

  async function close() {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await pool.end();
  }

  return { pool, baseUrl, request, createUser, close };
}
