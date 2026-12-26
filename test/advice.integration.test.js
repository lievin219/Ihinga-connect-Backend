import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setupTestApp, skipReason } from "./helpers/harness.js";

let ctx;
let advice;

before(async () => {
  if (!skipReason) {
    ctx = await setupTestApp();
    advice = await import("../src/advice/service.js");
  }
});

after(async () => {
  await ctx?.close();
});

async function publishedArticle(author, reviewer, body) {
  const draft = await ctx.request("POST", "/api/advice/articles", { token: author.token, body });
  assert.equal(draft.status, 201);
  const selfPublish = await ctx.request("POST", `/api/advice/articles/${draft.body.article.id}/publish`, { token: author.token });
  assert.equal(selfPublish.status, 403, "authors cannot approve their own advice");
  const published = await ctx.request("POST", `/api/advice/articles/${draft.body.article.id}/publish`, { token: reviewer.token });
  assert.equal(published.body.article.status, "published");
  return published.body.article;
}

test("reviewed articles answer matching questions; others go to an agronomist and come back by SMS", { skip: skipReason }, async () => {
  const author = await ctx.createUser({ role: "agronomist" });
  const reviewer = await ctx.createUser({ role: "agronomist" });
  const farmer = await ctx.createUser({ role: "farmer", district: "Nyagatare" });
  await ctx.pool.query("UPDATE users SET preferred_language = 'en' WHERE id = $1", [farmer.id]);

  await publishedArticle(author, reviewer, {
    title: "Yellow maize leaves: nitrogen deficiency",
    body: "When maize leaves turn yellow from the tip along the midrib, the plant usually lacks nitrogen. Top-dress with urea.",
    crop: "Maize",
    topic: "fertilizer",
    language: "en",
    keywords: ["yellow", "leaves", "nitrogen", "urea"],
  });

  const suggested = await ctx.request("POST", "/api/advice/questions", {
    token: farmer.token,
    body: { body: "My maize leaves are turning yellow, what do I do?", cropName: "Maize" },
  });
  assert.equal(suggested.status, 201);
  assert.equal(suggested.body.question.status, "suggested");
  assert.equal(suggested.body.suggestedArticles.length, 1);

  const stillStuck = await ctx.request("POST", `/api/advice/questions/${suggested.body.question.id}/feedback`, {
    token: farmer.token, body: { resolved: false },
  });
  assert.equal(stillStuck.body.question.status, "escalated");

  const unrelated = await ctx.request("POST", "/api/advice/questions", {
    token: farmer.token,
    body: { body: "Goats keep escaping the enclosure at night", cropName: null },
  });
  assert.equal(unrelated.body.question.status, "escalated");

  const queue = await ctx.request("GET", "/api/advice/questions/queue", { token: reviewer.token });
  assert.equal(queue.body.items.length, 2);
  const agronomistInbox = await ctx.request("GET", "/api/notifications", { token: reviewer.token });
  assert.ok(agronomistInbox.body.items.some((n) => n.type === "advice.queue"));

  const answered = await ctx.request("POST", `/api/advice/questions/${unrelated.body.question.id}/answers`, {
    token: reviewer.token, body: { body: "Raise the fence to 1.5 m and close the gate with a latch." },
  });
  assert.equal(answered.body.question.status, "answered");

  const detail = await ctx.request("GET", `/api/advice/questions/${unrelated.body.question.id}`, { token: farmer.token });
  assert.equal(detail.body.answers[0].author.role, "agronomist");

  const sms = await ctx.pool.query(
    "SELECT body, sms_status FROM notifications WHERE user_id = $1 AND type = 'advice.answered'",
    [farmer.id],
  );
  assert.equal(sms.rows[0].sms_status, "queued");
  assert.match(sms.rows[0].body, /^Agronomist: Raise the fence/);

  const otherFarmer = await ctx.createUser({ role: "farmer" });
  const hidden = await ctx.request("GET", `/api/advice/questions/${unrelated.body.question.id}`, { token: otherFarmer.token });
  assert.equal(hidden.status, 404);
});

test("editing a published article sends it back for review", { skip: skipReason }, async () => {
  const author = await ctx.createUser({ role: "agronomist" });
  const reviewer = await ctx.createUser({ role: "agronomist" });
  const published = await publishedArticle(author, reviewer, {
    title: "Storing beans after harvest",
    body: "Dry beans to 13 percent moisture and store them in hermetic bags off the floor.",
    crop: "Beans",
    topic: "storage",
  });

  const listed = await ctx.request("GET", "/api/advice/articles?topic=storage");
  assert.ok(listed.body.items.some((a) => a.id === published.id));

  const edited = await ctx.request("PATCH", `/api/advice/articles/${published.id}`, {
    token: author.token, body: { body: "Dry beans well, then store them in hermetic bags raised off the floor." },
  });
  assert.equal(edited.body.article.status, "draft");
  assert.equal(edited.body.article.reviewed, false);

  const hidden = await ctx.request("GET", `/api/advice/articles/${published.id}`);
  assert.equal(hidden.status, 404);
});

test("plantings schedule crop-calendar tips, each sent once in the farmer's language", { skip: skipReason }, async () => {
  const agronomist = await ctx.createUser({ role: "agronomist" });
  const farmer = await ctx.createUser({ role: "farmer", district: "Huye" });

  for (const [days, en] of [[0, "Plant at 75 cm by 25 cm spacing."], [10, "Weed now and apply the first fertilizer."], [60, "Watch for fall armyworm."]]) {
    await ctx.request("POST", "/api/advice/tips", {
      token: agronomist.token,
      body: { cropName: "Maize", daysAfterPlanting: days, messageEn: en, messageRw: `Inama ya ${days}: ${en}` },
    });
  }

  const plantedOn = new Date(Date.now() - 11 * 86400 * 1000).toISOString().slice(0, 10);
  const planting = await ctx.request("POST", "/api/advice/plantings", {
    token: farmer.token, body: { cropName: "maize", plantedOn, areaHectares: 0.5 },
  });
  assert.equal(planting.status, 201);
  assert.equal(planting.body.upcomingTips.length, 1, "only the 60-day tip is still ahead");

  assert.equal(await advice.sendDueTips(ctx.pool), 1, "the day-0 tip is too old; the day-10 tip is due");
  assert.equal(await advice.sendDueTips(ctx.pool), 0, "tips are not repeated");

  const tip = await ctx.pool.query("SELECT body, sms_status FROM notifications WHERE user_id = $1 AND type = 'advice.tip'", [farmer.id]);
  assert.match(tip.rows[0].body, /^Inama ya 10/);
  assert.equal(tip.rows[0].sms_status, "queued");

  const harvested = await ctx.request("PATCH", `/api/advice/plantings/${planting.body.planting.id}`, {
    token: farmer.token, body: { status: "harvested", harvestQuantityKg: 1800 },
  });
  assert.equal(harvested.body.planting.status, "harvested");
  assert.ok(harvested.body.planting.harvestedOn);
});

test("the question matcher builds safe OR queries", { skip: skipReason }, () => {
  assert.equal(advice.toOrQuery("My maize leaves are yellow!"), "maize | leaves | yellow");
  assert.equal(advice.toOrQuery("what are the"), null);
  assert.equal(advice.toOrQuery("a b"), null);
  assert.equal(advice.toOrQuery("ibigori' & | ! (amababi)"), "ibigori | amababi");
});
