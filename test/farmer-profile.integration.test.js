import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setupTestApp, skipReason } from "./helpers/harness.js";
import { deliveredOrder } from "./helpers/flows.js";

let ctx;
let payments;

before(async () => {
  if (!skipReason) {
    ctx = await setupTestApp();
    payments = await import("../src/payments/service.js");
  }
});

after(async () => {
  await ctx?.close();
});

test("the farmer profile follows the season: planting, questions, sales, earnings and alerts", { skip: skipReason }, async () => {
  const farmer = await ctx.createUser({ role: "farmer", district: "Musanze" });
  const today = new Date().toISOString().slice(0, 10);

  // A harvest from an earlier season, recorded directly so the dates are in the past.
  await ctx.pool.query(
    `INSERT INTO plantings (id, farmer_id, crop_name, planted_on, area_hectares, status, harvested_on, harvest_quantity_kg)
     VALUES (gen_random_uuid(), $1, 'Beans', '2025-03-10', 0.5, 'harvested', '2025-06-20', 600),
            (gen_random_uuid(), $1, 'Beans', '2025-09-15', 0.5, 'harvested', '2026-01-10', 800)`,
    [farmer.id],
  );
  await ctx.request("POST", "/api/advice/plantings", {
    token: farmer.token, body: { cropName: "Carrots", plantedOn: today, areaHectares: 0.25 },
  });
  await ctx.request("POST", "/api/advice/questions", {
    token: farmer.token, body: { body: "When should I weed my carrots?", cropName: "Carrots" },
  });

  await deliveredOrder(ctx, { farmer });
  await payments.processPendingPayouts();

  const officer = await ctx.createUser({ role: "government_agent", district: "Musanze" });
  const report = await ctx.request("POST", "/api/verify/reports", {
    token: farmer.token, body: { productName: "Fake DAP", description: "Fertilizer bags were half sand." },
  });
  await ctx.request("PATCH", `/api/verify/reports/${report.body.report.id}`, {
    token: officer.token, body: { status: "confirmed" },
  });

  const timeline = await ctx.request("GET", "/api/farmers/me/timeline", { token: farmer.token });
  assert.equal(timeline.status, 200);
  const types = timeline.body.events.map((e) => e.type);
  for (const type of ["planted", "harvested", "asked_question", "listed_harvest", "delivered_sale", "got_paid"]) {
    assert.ok(types.includes(type), `timeline should include ${type}`);
  }
  assert.equal(timeline.body.events[0].date, "2025-03-10", "events are oldest first");

  const oneSeason = await ctx.request("GET", "/api/farmers/me/timeline?season=2025B", { token: farmer.token });
  assert.ok(oneSeason.body.events.every((e) => e.date >= "2025-03-01" && e.date <= "2025-06-30"));
  assert.equal((await ctx.request("GET", "/api/farmers/me/timeline?season=2025X", { token: farmer.token })).status, 400);

  const summary = await ctx.request("GET", "/api/farmers/me/summary", { token: farmer.token });
  const current = summary.body.seasons.find((s) => s.season === summary.body.currentSeason);
  assert.equal(current.salesRwf, 100000);
  assert.equal(current.questions, 1);
  assert.equal(summary.body.whatWorked[0].cropName, "Beans");
  assert.equal(summary.body.whatWorked[0].bestYieldKgPerHectare, 1600);
  assert.equal(summary.body.whatWorked[0].season, "2025A");
  assert.ok(summary.body.alerts.some((a) => a.type === "counterfeit_confirmed" && a.subject === "Fake DAP"));

  const buyer = await ctx.createUser({ role: "customer" });
  assert.equal((await ctx.request("GET", "/api/farmers/me/summary", { token: buyer.token })).status, 403);
});
