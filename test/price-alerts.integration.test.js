import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setupTestApp, skipReason } from "./helpers/harness.js";
import { listingPricePerKg } from "../src/market/alerts.js";

let ctx;

before(async () => {
  if (!skipReason) {
    ctx = await setupTestApp();
  }
});

after(async () => {
  await ctx?.close();
});

const today = () => new Date().toISOString().slice(0, 10);

test("price per kg of a listing", () => {
  assert.equal(listingPricePerKg({ unit: "kg", pricePerUnitRwf: "300" }), 300);
  assert.equal(listingPricePerKg({ unit: "sack", pricePerUnitRwf: "25000", unitWeightKg: "50" }), 500);
  assert.equal(listingPricePerKg({ unit: "sack", pricePerUnitRwf: "25000", unitWeightKg: null }), null);
  assert.equal(listingPricePerKg({ unit: "kg", pricePerUnitRwf: null }), null);
});

test("farmers are texted when the market price reaches their target", { skip: skipReason }, async () => {
  const farmer = await ctx.createUser({ role: "farmer" });
  const agent = await ctx.createUser({ role: "government_agent" });

  const bad = await ctx.request("POST", "/api/market/alerts", { token: farmer.token, body: { cropName: "Beans", direction: "up", targetPricePerKgRwf: 800 } });
  assert.equal(bad.status, 400);
  const created = await ctx.request("POST", "/api/market/alerts", {
    token: farmer.token, body: { cropName: "Beans", district: "Musanze", direction: "above", targetPricePerKgRwf: 800 },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));

  const record = (price, district = "Musanze", observedOn = today()) => ctx.request("POST", "/api/market/prices", {
    token: agent.token, body: { cropName: "beans", district, marketName: "Musanze market", pricePerKgRwf: price, observedOn },
  });
  await record(700);
  await record(900, "Huye");
  await record(950, "Musanze", "2026-01-01");
  const quiet = await ctx.pool.query("SELECT COUNT(*)::int AS count FROM notifications WHERE user_id = $1", [farmer.id]);
  assert.equal(quiet.rows[0].count, 0, "below target, other district and old prices do not alert");

  await record(820);
  const sent = await ctx.pool.query("SELECT type, body, sms_status FROM notifications WHERE user_id = $1", [farmer.id]);
  assert.equal(sent.rowCount, 1);
  assert.equal(sent.rows[0].type, "price_alert.market");
  assert.equal(sent.rows[0].sms_status, "queued");
  assert.match(sent.rows[0].body, /820/);

  await record(850);
  const once = await ctx.pool.query("SELECT COUNT(*)::int AS count FROM notifications WHERE user_id = $1", [farmer.id]);
  assert.equal(once.rows[0].count, 1, "at most one text a day per alert");

  const list = await ctx.request("GET", "/api/market/alerts", { token: farmer.token });
  assert.equal(list.body.items[0].lastTriggeredPriceRwf, "820.00");
});

test("buyers are texted when a listing comes in under their target", { skip: skipReason }, async () => {
  const buyer = await ctx.createUser({ role: "customer" });
  const farmer = await ctx.createUser({ role: "farmer", district: "Rubavu" });
  await ctx.request("POST", "/api/market/alerts", {
    token: buyer.token, body: { cropName: "Irish potatoes", direction: "below", targetPricePerKgRwf: 300 },
  });
  const listed = (price, unit = "kg", unitWeightKg) => ctx.request("POST", "/api/crops", {
    token: farmer.token, body: { cropName: "Irish Potatoes", quantityAvailable: 100, unit, pricePerUnitRwf: price, unitWeightKg },
  });
  await listed(350);
  assert.equal((await ctx.pool.query("SELECT 1 FROM notifications WHERE user_id = $1", [buyer.id])).rowCount, 0);
  const cheap = await listed(14000, "sack", 50);
  const sent = await ctx.pool.query("SELECT type, data FROM notifications WHERE user_id = $1", [buyer.id]);
  assert.equal(sent.rows[0].type, "price_alert.listing");
  assert.equal(sent.rows[0].data.listingId, cheap.body.listing.id);
});

test("alerts can be turned off, deleted, and are capped", { skip: skipReason }, async () => {
  const user = await ctx.createUser({ role: "farmer" });
  const ids = [];
  for (let i = 0; i < 20; i += 1) {
    const r = await ctx.request("POST", "/api/market/alerts", { token: user.token, body: { cropName: `Crop ${i}`, direction: "above", targetPricePerKgRwf: 100 } });
    ids.push(r.body.alert.id);
  }
  const over = await ctx.request("POST", "/api/market/alerts", { token: user.token, body: { cropName: "More", direction: "above", targetPricePerKgRwf: 100 } });
  assert.equal(over.status, 409);

  const off = await ctx.request("PATCH", `/api/market/alerts/${ids[0]}`, { token: user.token, body: { isActive: false } });
  assert.equal(off.body.alert.isActive, false);
  assert.equal((await ctx.request("POST", "/api/market/alerts", { token: user.token, body: { cropName: "More", direction: "above", targetPricePerKgRwf: 100 } })).status, 201);
  assert.equal((await ctx.request("PATCH", `/api/market/alerts/${ids[0]}`, { token: user.token, body: { isActive: true } })).status, 409);

  const other = await ctx.createUser({ role: "farmer" });
  assert.equal((await ctx.request("DELETE", `/api/market/alerts/${ids[1]}`, { token: other.token })).status, 404);
  assert.equal((await ctx.request("DELETE", `/api/market/alerts/${ids[1]}`, { token: user.token })).status, 204);
});
