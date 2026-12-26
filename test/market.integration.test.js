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

test("harvest listings carry location, grade, weight and availability date", { skip: skipReason }, async () => {
  const farmer = await ctx.createUser({ role: "farmer", district: "Musanze" });

  const created = await ctx.request("POST", "/api/crops", {
    token: farmer.token,
    body: {
      cropName: "Tomatoes",
      quantityAvailable: 20,
      unit: "crate",
      unitWeightKg: 25,
      pricePerUnitRwf: 12500,
      qualityGrade: "A",
      availableFrom: "2030-11-15",
      isPerishable: true,
    },
  });
  assert.equal(created.status, 201);
  const listing = created.body.listing;
  assert.equal(listing.location.district, "Musanze");
  assert.equal(listing.location.province, "Northern");
  assert.equal(listing.availableFrom, "2030-11-15");
  assert.equal(listing.unitWeightKg, "25.000");

  const notYet = await ctx.request("GET", "/api/crops?availableBy=2030-11-01");
  assert.equal(notYet.body.items.length, 0);
  const ready = await ctx.request("GET", "/api/crops?availableBy=2030-11-20&province=Northern&qualityGrade=A");
  assert.equal(ready.body.items.length, 1);

  const elsewhere = await ctx.request("POST", "/api/crops", {
    token: farmer.token,
    body: { cropName: "Beans", quantityAvailable: 100, unit: "kg", pricePerUnitRwf: 900, district: "huye" },
  });
  assert.equal(elsewhere.body.listing.location.district, "Huye");
  assert.equal(elsewhere.body.listing.unitWeightKg, "1.000");
});

test("market prices combine official records and listing statistics", { skip: skipReason }, async () => {
  const officer = await ctx.createUser({ role: "government_agent" });
  const farmer = await ctx.createUser({ role: "farmer", district: "Rubavu" });
  const today = new Date().toISOString().slice(0, 10);

  const denied = await ctx.request("POST", "/api/market/prices", {
    token: farmer.token,
    body: { cropName: "Potatoes", district: "Rubavu", pricePerKgRwf: 400, observedOn: today },
  });
  assert.equal(denied.status, 403);

  const recorded = await ctx.request("POST", "/api/market/prices", {
    token: officer.token,
    body: { cropName: "Potatoes", district: "Rubavu", marketName: "Gisenyi", pricePerKgRwf: 400, observedOn: today },
  });
  assert.equal(recorded.status, 201);

  await ctx.request("POST", "/api/crops", {
    token: farmer.token,
    body: { cropName: "potatoes", quantityAvailable: 10, unit: "bag", unitWeightKg: 50, pricePerUnitRwf: 25000 },
  });

  const prices = await ctx.request("GET", "/api/market/prices?crop=potatoes&district=Rubavu");
  assert.equal(prices.status, 200);
  assert.equal(prices.body.official.length, 1);
  assert.equal(prices.body.official[0].pricePerKgRwf, "400.00");
  assert.equal(prices.body.listings[0].avgPricePerKgRwf, "500.00");
  assert.equal(prices.body.listings[0].totalKg, "500.000");
});

test("buyer requests are visible to farmers and matched to new listings", { skip: skipReason }, async () => {
  const buyer = await ctx.createUser({ role: "customer", district: "Gasabo" });
  const farmer = await ctx.createUser({ role: "farmer", district: "Kicukiro" });

  const created = await ctx.request("POST", "/api/market/requests", {
    token: buyer.token,
    body: { cropName: "Avocado", quantityKg: 300, maxPricePerKgRwf: 700, district: "Gasabo" },
  });
  assert.equal(created.status, 201);

  const visible = await ctx.request("GET", "/api/market/requests?crop=avocado", { token: farmer.token });
  assert.equal(visible.body.items.length, 1);
  assert.equal(visible.body.items[0].buyer.phone, undefined);

  await ctx.request("POST", "/api/crops", {
    token: farmer.token,
    body: { cropName: "avocado", quantityAvailable: 200, unit: "kg", pricePerUnitRwf: 650 },
  });

  const inbox = await ctx.request("GET", "/api/notifications", { token: buyer.token });
  assert.equal(inbox.body.items.length, 1);
  assert.equal(inbox.body.items[0].type, "market.match");

  const closed = await ctx.request("DELETE", `/api/market/requests/${created.body.request.id}`, { token: buyer.token });
  assert.equal(closed.status, 204);
  const afterClose = await ctx.request("GET", "/api/market/requests?crop=avocado", { token: farmer.token });
  assert.equal(afterClose.body.items.length, 0);
});
