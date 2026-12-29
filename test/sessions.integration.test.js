import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import bcrypt from "bcryptjs";
import { setupTestApp, skipReason } from "./helpers/harness.js";

let ctx;

before(async () => {
  if (!skipReason) {
    ctx = await setupTestApp();
  }
});

after(async () => {
  await ctx?.close();
});

async function signedIn(role = "farmer") {
  const user = await ctx.createUser({ role });
  await ctx.pool.query("UPDATE users SET password_hash = $1 WHERE id = $2", [await bcrypt.hash("Secret-pass-123", 4), user.id]);
  const login = await ctx.request("POST", "/api/auth/login", { body: { phone: user.phone, password: "Secret-pass-123" } });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  return { user, login: login.body };
}

test("login returns a refresh token that rotates on use", { skip: skipReason }, async () => {
  const { login } = await signedIn();
  assert.ok(login.refreshToken);
  assert.equal(login.refreshExpiresIn, 30 * 24 * 60 * 60);

  const refreshed = await ctx.request("POST", "/api/auth/refresh", { body: { refreshToken: login.refreshToken } });
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
  assert.notEqual(refreshed.body.refreshToken, login.refreshToken);
  const me = await ctx.request("GET", "/api/auth/me", { token: refreshed.body.accessToken });
  assert.equal(me.status, 200);

  // A second tab using the same token straight away is told to pick up the newer one.
  const sameMoment = await ctx.request("POST", "/api/auth/refresh", { body: { refreshToken: login.refreshToken } });
  assert.equal(sameMoment.status, 409);

  const again = await ctx.request("POST", "/api/auth/refresh", { body: { refreshToken: refreshed.body.refreshToken } });
  assert.equal(again.status, 200);
});

test("reusing an old refresh token ends the whole session", { skip: skipReason }, async () => {
  const { login } = await signedIn();
  const first = await ctx.request("POST", "/api/auth/refresh", { body: { refreshToken: login.refreshToken } });
  await ctx.pool.query("UPDATE refresh_tokens SET replaced_at = NOW() - INTERVAL '5 minutes' WHERE replaced_at IS NOT NULL");

  const stolen = await ctx.request("POST", "/api/auth/refresh", { body: { refreshToken: login.refreshToken } });
  assert.equal(stolen.status, 401);
  const newest = await ctx.request("POST", "/api/auth/refresh", { body: { refreshToken: first.body.refreshToken } });
  assert.equal(newest.status, 401, "the newest token is revoked too");
});

test("logout, password reset and deactivation end refresh tokens", { skip: skipReason }, async () => {
  const a = await signedIn();
  const logout = await ctx.request("POST", "/api/auth/logout", { body: { refreshToken: a.login.refreshToken } });
  assert.equal(logout.status, 204);
  assert.equal((await ctx.request("POST", "/api/auth/refresh", { body: { refreshToken: a.login.refreshToken } })).status, 401);

  const b = await signedIn();
  await ctx.pool.query("UPDATE users SET auth_version = auth_version + 1 WHERE id = $1", [b.user.id]);
  assert.equal((await ctx.request("POST", "/api/auth/refresh", { body: { refreshToken: b.login.refreshToken } })).status, 401);

  const c = await signedIn();
  const admin = await ctx.createUser({ role: "admin" });
  const off = await ctx.request("PATCH", `/api/admin/users/${c.user.id}`, { token: admin.token, body: { isActive: false, reason: "test" } });
  assert.equal(off.status, 204);
  assert.equal((await ctx.request("POST", "/api/auth/refresh", { body: { refreshToken: c.login.refreshToken } })).status, 401);

  assert.equal((await ctx.request("POST", "/api/auth/refresh", { body: {} })).status, 400);
  assert.equal((await ctx.request("POST", "/api/auth/refresh", { body: { refreshToken: "x".repeat(43) } })).status, 401);
});

test("expired refresh tokens are refused", { skip: skipReason }, async () => {
  const { login } = await signedIn();
  await ctx.pool.query("UPDATE refresh_tokens SET expires_at = NOW() - INTERVAL '1 minute'");
  assert.equal((await ctx.request("POST", "/api/auth/refresh", { body: { refreshToken: login.refreshToken } })).status, 401);
});
