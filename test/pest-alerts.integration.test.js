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

test("a confirmed pest report warns farmers growing the crop in the district", { skip: skipReason }, async () => {
  const reporter = await ctx.createUser({ role: "farmer", district: "Nyagatare" });
  const neighbour = await ctx.createUser({ role: "farmer", district: "Nyagatare" });
  const harvested = await ctx.createUser({ role: "farmer", district: "Nyagatare" });
  const elsewhere = await ctx.createUser({ role: "farmer", district: "Huye" });
  const agronomist = await ctx.createUser({ role: "agronomist", district: "Nyagatare" });
  const buyer = await ctx.createUser({ role: "customer", district: "Nyagatare" });

  const plant = (user, crop = "Maize") => ctx.request("POST", "/api/advice/plantings", {
    token: user.token, body: { cropName: crop, plantedOn: new Date().toISOString().slice(0, 10) },
  });
  await plant(neighbour);
  const done = await plant(harvested);
  await ctx.request("PATCH", `/api/advice/plantings/${done.body.planting.id}`, { token: harvested.token, body: { status: "failed" } });
  await plant(elsewhere);

  assert.equal((await ctx.request("POST", "/api/advice/pests", { token: buyer.token, body: { cropName: "Maize", kind: "pest", description: "worms" } })).status, 403);
  const created = await ctx.request("POST", "/api/advice/pests", {
    token: reporter.token, body: { cropName: "maize", kind: "pest", description: "Holes in leaves and small worms inside" },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.report.district, "Nyagatare");
  const second = await ctx.request("POST", "/api/advice/pests", {
    token: neighbour.token, body: { cropName: "Maize", kind: "pest", description: "Same worms on my farm" },
  });

  const toAdviser = await ctx.pool.query("SELECT title, body FROM notifications WHERE user_id = $1 AND type = 'pest.reported' ORDER BY created_at DESC", [agronomist.id]);
  assert.equal(toAdviser.rowCount, 2);
  assert.match(toAdviser.rows[0].body, /(2 similar reports|Raporo 2 zisa)/);

  const queue = await ctx.request("GET", "/api/advice/pests/queue", { token: agronomist.token });
  assert.equal(queue.body.items.length, 2);
  assert.equal(queue.body.items[0].similarReports, 2);
  assert.equal((await ctx.request("GET", "/api/advice/pests/queue", { token: reporter.token })).status, 403);

  const missingAdvice = await ctx.request("POST", `/api/advice/pests/${created.body.report.id}/review`, { token: agronomist.token, body: { decision: "confirmed" } });
  assert.equal(missingAdvice.status, 400);
  const confirmed = await ctx.request("POST", `/api/advice/pests/${created.body.report.id}/review`, {
    token: agronomist.token, body: { decision: "confirmed", advice: "Fall armyworm. Check plants every morning and ask your agronomist about approved sprays." },
  });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.equal(confirmed.body.confirmedReports, 2, "the neighbour's open report is confirmed with it");
  assert.equal(confirmed.body.alert.farmersAlerted, 2, "the grower and both reporters, counted once");

  const warned = await ctx.pool.query("SELECT user_id, title, sms_status FROM notifications WHERE type = 'pest.alert'");
  assert.deepEqual(new Set(warned.rows.map((r) => r.user_id)), new Set([reporter.id, neighbour.id]));
  assert.equal(warned.rows[0].sms_status, "queued");
  assert.match(warned.rows.find((r) => r.user_id === reporter.id).title, /^Iburira: udukoko kuri maize mu karere ka Nyagatare$/);

  const again = await ctx.request("POST", `/api/advice/pests/${second.body.report.id}/review`, { token: agronomist.token, body: { decision: "dismissed" } });
  assert.equal(again.status, 409);

  const alerts = await ctx.request("GET", "/api/advice/pests/alerts?district=Nyagatare");
  assert.equal(alerts.body.items.length, 1);
  const summary = await ctx.request("GET", "/api/farmers/me/summary", { token: neighbour.token });
  assert.ok(summary.body.alerts.some((a) => a.type === "pest_confirmed" && a.subject.startsWith("maize: Fall armyworm")));
});

test("dismissed reports tell the reporter, and farmers see their reports", { skip: skipReason }, async () => {
  const farmer = await ctx.createUser({ role: "farmer", district: "Rubavu" });
  const agent = await ctx.createUser({ role: "government_agent", district: "Rubavu" });
  const created = await ctx.request("POST", "/api/advice/pests", {
    token: farmer.token, body: { cropName: "Beans", kind: "disease", description: "Yellow leaves after the rain" },
  });
  const dismissed = await ctx.request("POST", `/api/advice/pests/${created.body.report.id}/review`, {
    token: agent.token, body: { decision: "dismissed", note: "This is lack of nitrogen, not a disease. Add compost." },
  });
  assert.equal(dismissed.body.report.status, "dismissed");
  const note = await ctx.pool.query("SELECT body FROM notifications WHERE user_id = $1 AND type = 'pest.dismissed'", [farmer.id]);
  assert.match(note.rows[0].body, /nitrogen/);
  const mine = await ctx.request("GET", "/api/advice/pests/mine", { token: farmer.token });
  assert.equal(mine.body.items[0].reviewNote, "This is lack of nitrogen, not a disease. Add compost.");
});
