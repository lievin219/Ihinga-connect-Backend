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

async function catalogue() {
  const admin = await ctx.createUser({ role: "admin" });
  const officer = await ctx.createUser({ role: "government_agent" });
  const created = await ctx.request("POST", "/api/inputs/products", {
    token: admin.token,
    body: { name: "Hybrid maize seed H628", category: "seed", crop: "Maize", unit: "kg", registrationNumber: "RAB-S-0042" },
  });
  assert.equal(created.status, 201);
  return { admin, officer, productId: created.body.product.id };
}

async function approvedSeller(admin, district) {
  const seller = await ctx.createUser({ role: "input_seller", district });
  const profile = await ctx.request("PUT", "/api/inputs/sellers/me", {
    token: seller.token,
    body: { businessName: `Agro ${district} Ltd`, licenseNumber: `LIC-${seller.id.slice(0, 8)}`, address: "Main road" },
  });
  assert.equal(profile.body.profile.verificationStatus, "pending");
  await ctx.request("POST", `/api/inputs/sellers/${seller.id}/review`, {
    token: admin.token, body: { decision: "approved" },
  });
  return seller;
}

test("subsidized prices prefer the district price over the national price", { skip: skipReason }, async () => {
  const { officer, productId } = await catalogue();
  const today = new Date().toISOString().slice(0, 10);

  await ctx.request("POST", "/api/inputs/prices", {
    token: officer.token,
    body: { productId, season: "2027A", priceRwf: 700, validFrom: today, source: "Ministry circular" },
  });
  await ctx.request("POST", "/api/inputs/prices", {
    token: officer.token,
    body: { productId, district: "Nyagatare", season: "2027A", priceRwf: 650, validFrom: today },
  });

  const national = await ctx.request("GET", `/api/inputs/prices?district=Huye&productId=${productId}`);
  assert.equal(national.body.items[0].priceRwf, "700.00");
  assert.equal(national.body.items[0].scope, "national");

  const local = await ctx.request("GET", `/api/inputs/prices?district=nyagatare&productId=${productId}`);
  assert.equal(local.body.items[0].priceRwf, "650.00");
  assert.equal(local.body.items[0].scope, "district");

  const farmer = await ctx.createUser({ role: "farmer" });
  const denied = await ctx.request("POST", "/api/inputs/prices", {
    token: farmer.token, body: { productId, season: "2027A", priceRwf: 1, validFrom: today },
  });
  assert.equal(denied.status, 403);
});

test("only approved sellers publish offers and the nearest sellers come first", { skip: skipReason }, async () => {
  const { admin, productId } = await catalogue();
  const pending = await ctx.createUser({ role: "input_seller", district: "Musanze" });
  await ctx.request("PUT", "/api/inputs/sellers/me", {
    token: pending.token, body: { businessName: "Not yet approved", licenseNumber: "LIC-PENDING-1" },
  });
  const blocked = await ctx.request("PUT", "/api/inputs/offers", {
    token: pending.token, body: { productId, priceRwf: 800, stockQuantity: 100 },
  });
  assert.equal(blocked.status, 403);

  const far = await approvedSeller(admin, "Rusizi");
  const near = await approvedSeller(admin, "Burera");
  const local = await approvedSeller(admin, "Musanze");
  for (const seller of [far, near, local]) {
    await ctx.request("PUT", "/api/inputs/offers", {
      token: seller.token, body: { productId, priceRwf: 800, stockQuantity: 100 },
    });
  }

  const sellers = await ctx.request("GET", `/api/inputs/sellers?district=Musanze&productId=${productId}`);
  assert.deepEqual(
    sellers.body.items.map((s) => s.proximity),
    ["same_district", "same_province", "elsewhere"],
  );
  assert.equal(sellers.body.items[0].userId, local.id);
  assert.ok(!sellers.body.items.some((s) => s.userId === pending.id));
});

test("neighbours pool an input order and reach the bulk price", { skip: skipReason }, async () => {
  const { admin, productId } = await catalogue();
  const seller = await approvedSeller(admin, "Kayonza");
  const offer = await ctx.request("PUT", "/api/inputs/offers", {
    token: seller.token,
    body: { productId, priceRwf: 800, stockQuantity: 500, bulkMinQuantity: 100, bulkPriceRwf: 650 },
  });
  assert.equal(offer.status, 200);
  const offerId = offer.body.offer.id;

  const [a, b, c] = [
    await ctx.createUser({ role: "farmer", district: "Kayonza" }),
    await ctx.createUser({ role: "farmer", district: "Kayonza" }),
    await ctx.createUser({ role: "farmer", district: "Kayonza" }),
  ];
  const created = await ctx.request("POST", "/api/inputs/group-orders", {
    token: a.token, body: { offerId, quantity: 40 },
  });
  assert.equal(created.status, 201);
  const orderId = created.body.order.id;
  assert.equal(created.body.order.pricing.quantityToBulk, "60.000");

  const nearby = await ctx.request("GET", "/api/inputs/group-orders", { token: b.token });
  assert.equal(nearby.body.items.length, 1);

  await ctx.request("POST", `/api/inputs/group-orders/${orderId}/join`, { token: b.token, body: { quantity: 35 } });
  const joined = await ctx.request("POST", `/api/inputs/group-orders/${orderId}/join`, {
    token: c.token, body: { quantity: 25 },
  });
  assert.equal(joined.body.order.pricing.bulkReached, true);

  const confirmed = await ctx.request("POST", `/api/inputs/group-orders/${orderId}/confirm`, { token: seller.token });
  assert.equal(confirmed.body.order.pricing.unitPriceRwf, "650.00");
  const stock = await ctx.pool.query("SELECT stock_quantity FROM seller_offers WHERE id = $1", [offerId]);
  assert.equal(stock.rows[0].stock_quantity, "400.000");

  const mine = await ctx.request("GET", `/api/inputs/group-orders/${orderId}`, { token: a.token });
  assert.equal(mine.body.order.myMembership.amountDueRwf, "26000");

  await ctx.request("POST", `/api/inputs/group-orders/${orderId}/ready`, { token: seller.token });
  const sellerView = await ctx.request("GET", `/api/inputs/group-orders/${orderId}`, { token: seller.token });
  for (const member of sellerView.body.order.members) {
    await ctx.request("POST", `/api/inputs/group-orders/${orderId}/members/${member.id}/collected`, {
      token: seller.token,
    });
  }
  const done = await ctx.request("GET", `/api/inputs/group-orders/${orderId}`, { token: seller.token });
  assert.equal(done.body.order.status, "fulfilled");

  const inbox = await ctx.request("GET", "/api/notifications", { token: b.token });
  assert.ok(inbox.body.items.some((n) => n.type === "inputs.order_ready"));
});
