import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setupTestApp, skipReason } from "./helpers/harness.js";
import { deliveredOrder } from "./helpers/flows.js";

let ctx;

before(async () => {
  if (!skipReason) {
    ctx = await setupTestApp();
  }
});

after(async () => {
  await ctx?.close();
});

test("admins see platform health, escrow and work queues; government sees only aggregates", { skip: skipReason }, async () => {
  const { admin, farmer } = await deliveredOrder(ctx, {});
  const overview = await ctx.request("GET", "/api/admin/overview", { token: admin.token });
  assert.equal(overview.status, 200, JSON.stringify(overview.body));
  assert.equal(overview.body.groupOrdersByStatus.delivered, 1);
  assert.equal(Number(overview.body.last30Days.goodsDeliveredRwf), 100000);
  const { collectedRwf, paidOutRwf, heldRwf } = overview.body.escrow;
  assert.ok(collectedRwf > 0 && paidOutRwf > 0);
  assert.equal(heldRwf, collectedRwf - paidOutRwf);
  assert.ok(overview.body.activeUsersByRole.farmer >= 1);
  assert.equal(typeof overview.body.queues.disputes_open, "number");

  const government = await ctx.createUser({ role: "government" });
  const stats = await ctx.request("GET", "/api/admin/stats", { token: government.token });
  assert.equal(stats.status, 200, JSON.stringify(stats.body));
  assert.ok(stats.body.deliveredLast90DaysByCrop.some((row) => row.crop === "Carrots"));
  assert.ok(stats.body.farmersByDistrict.length > 0);
  assert.equal((await ctx.request("GET", "/api/admin/overview", { token: government.token })).status, 403);
  assert.equal((await ctx.request("GET", "/api/admin/stats", { token: farmer.token })).status, 403);

  const payouts = await ctx.request("GET", "/api/admin/payouts?status=pending", { token: admin.token });
  assert.ok(payouts.body.items.length >= 2);
  assert.equal((await ctx.request("GET", "/api/admin/payments?status=bogus", { token: admin.token })).status, 400);
});

test("admins deactivate accounts (revoking tokens) and hide listings, with an action log", { skip: skipReason }, async () => {
  const admin = await ctx.createUser({ role: "admin" });
  const farmer = await ctx.createUser({ role: "farmer", district: "Musanze", fullName: "Uwase Findme" });

  const found = await ctx.request("GET", "/api/admin/users?search=Findme", { token: admin.token });
  assert.deepEqual(found.body.items.map((u) => u.id), [farmer.id]);

  const listing = await ctx.request("POST", "/api/crops", {
    token: farmer.token,
    body: { cropName: "Maize", quantityAvailable: 100, unit: "kg", pricePerUnitRwf: 400 },
  });
  assert.equal(listing.status, 201, JSON.stringify(listing.body));
  const listingId = listing.body.listing.id;

  const hidden = await ctx.request("PATCH", `/api/admin/listings/${listingId}`, {
    token: admin.token, body: { isAvailable: false, note: "Price looks like a scam." },
  });
  assert.equal(hidden.status, 204);
  const row = (await ctx.pool.query("SELECT is_available, moderation_note FROM crop_listings WHERE id = $1", [listingId])).rows[0];
  assert.deepEqual(row, { is_available: false, moderation_note: "Price looks like a scam." });

  assert.equal((await ctx.request("PATCH", `/api/admin/users/${admin.id}`, {
    token: admin.token, body: { isActive: false },
  })).status, 409);
  const off = await ctx.request("PATCH", `/api/admin/users/${farmer.id}`, {
    token: admin.token, body: { isActive: false, reason: "Fraud reports" },
  });
  assert.equal(off.status, 204);
  assert.equal((await ctx.request("GET", "/api/auth/me", { token: farmer.token })).status, 401);
  assert.equal((await ctx.request("PATCH", `/api/admin/users/${farmer.id}`, {
    token: farmer.token, body: { isActive: true },
  })).status, 401);

  const actions = await ctx.request("GET", "/api/admin/actions", { token: admin.token });
  assert.deepEqual(actions.body.items.slice(0, 2).map((a) => a.action), ["user.deactivated", "listing.hidden"]);
  assert.equal(actions.body.items[0].details.reason, "Fraud reports");
});
