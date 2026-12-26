import assert from "node:assert/strict";
import { after, before, test } from "node:test";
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

const registration = {
  fullName: "Jean Driver",
  phone: "+250788000111",
  email: "driver@example.com",
  district: "musanze",
  password: "a-long-enough-password",
  role: "driver",
  acceptPrivacyPolicy: true,
};

test("registration requires privacy consent and a real district", { skip: skipReason }, async () => {
  const noConsent = await ctx.request("POST", "/api/auth/register", {
    body: { ...registration, acceptPrivacyPolicy: undefined },
  });
  assert.equal(noConsent.status, 400);

  const badDistrict = await ctx.request("POST", "/api/auth/register", {
    body: { ...registration, district: "Atlantis" },
  });
  assert.equal(badDistrict.status, 400);

  const staffRole = await ctx.request("POST", "/api/auth/register", {
    body: { ...registration, role: "agronomist" },
  });
  assert.equal(staffRole.status, 400);
});

test("drivers can self-register, sign in and update their profile", { skip: skipReason }, async () => {
  const created = await ctx.request("POST", "/api/auth/register", { body: registration });
  assert.equal(created.status, 201);
  assert.equal(created.body.user.role, "driver");
  assert.equal(created.body.user.district, "Musanze");
  assert.equal(created.body.user.preferredLanguage, "rw");

  const consent = await ctx.pool.query("SELECT privacy_consent_at FROM users WHERE phone = $1", [registration.phone]);
  assert.ok(consent.rows[0].privacy_consent_at);

  const login = await ctx.request("POST", "/api/auth/login", {
    body: { phone: registration.phone, password: registration.password },
  });
  assert.equal(login.status, 200);

  const updated = await ctx.request("PATCH", "/api/auth/me", {
    token: login.body.accessToken,
    body: { sector: "Muhoza", preferredLanguage: "en", district: "Rubavu" },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.user.sector, "Muhoza");
  assert.equal(updated.body.user.preferredLanguage, "en");
  assert.equal(updated.body.user.district, "Rubavu");

  const roleChange = await ctx.request("PATCH", "/api/auth/me", {
    token: login.body.accessToken,
    body: { role: "admin" },
  });
  assert.equal(roleChange.status, 400);
});
