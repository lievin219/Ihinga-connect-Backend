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

test("health, districts and CORS", { skip: skipReason }, async () => {
  const health = await ctx.request("GET", "/api/health");
  assert.equal(health.status, 200);

  const districts = await ctx.request("GET", "/api/districts");
  assert.equal(districts.body.items.length, 30);

  const preflight = await ctx.request("OPTIONS", "/api/crops", {
    headers: { origin: "http://localhost:5173" },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "http://localhost:5173");

  const foreign = await ctx.request("GET", "/api/health", { headers: { origin: "https://evil.example" } });
  assert.equal(foreign.headers.get("access-control-allow-origin"), null);
});

test("crop listing lifecycle and role checks", { skip: skipReason }, async () => {
  const farmer = await ctx.createUser({ role: "farmer" });
  const buyer = await ctx.createUser({ role: "customer" });

  const forbidden = await ctx.request("POST", "/api/crops", {
    token: buyer.token,
    body: { cropName: "Beans", quantityAvailable: 10, unit: "kg" },
  });
  assert.equal(forbidden.status, 403);

  const created = await ctx.request("POST", "/api/crops", {
    token: farmer.token,
    body: { cropName: "Beans", quantityAvailable: 10, unit: "kg", pricePerUnitRwf: 800 },
  });
  assert.equal(created.status, 201);
  const id = created.body.listing.id;

  const listed = await ctx.request("GET", "/api/crops?search=bean");
  assert.equal(listed.body.items.length, 1);

  const contact = await ctx.request("GET", `/api/crops/${id}/contact`, { token: buyer.token });
  assert.equal(contact.body.contact.phone, null, "the number is shared only after a paid order");
  assert.equal(contact.body.contact.phoneShared, false);

  const deleted = await ctx.request("DELETE", `/api/crops/${id}`, { token: farmer.token });
  assert.equal(deleted.status, 204);
});
