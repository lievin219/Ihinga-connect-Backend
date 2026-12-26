import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setupTestApp, skipReason } from "./helpers/harness.js";

let ctx;
let service;

before(async () => {
  if (!skipReason) {
    ctx = await setupTestApp();
    service = await import("../src/notifications/service.js");
  }
});

after(async () => {
  await ctx?.close();
});

test("notifications render in the user's language and queued SMS are sent", { skip: skipReason }, async () => {
  const farmer = await ctx.createUser({ role: "farmer", fullName: "Uwase" });
  const buyer = await ctx.createUser({ role: "customer", fullName: "Mugisha" });
  await ctx.pool.query("UPDATE users SET preferred_language = 'en' WHERE id = $1", [buyer.id]);

  await service.notify(ctx.pool, [
    { userId: farmer.id, type: "test", params: { name: "Uwase" }, sms: true },
    { userId: buyer.id, type: "test", params: { name: "Mugisha" } },
  ]);

  const flushed = await service.flushSmsQueue();
  assert.deepEqual(flushed, { sent: 1, failed: 0 });

  const farmerList = await ctx.request("GET", "/api/notifications", { token: farmer.token });
  assert.equal(farmerList.status, 200);
  assert.equal(farmerList.body.unreadCount, 1);
  assert.match(farmerList.body.items[0].body, /^Muraho Uwase/);
  assert.equal(farmerList.body.items[0].smsStatus, "sent");

  const buyerList = await ctx.request("GET", "/api/notifications", { token: buyer.token });
  assert.match(buyerList.body.items[0].body, /^Hello Mugisha/);

  const notOwned = await ctx.request("POST", `/api/notifications/${farmerList.body.items[0].id}/read`, {
    token: buyer.token,
  });
  assert.equal(notOwned.status, 404);

  const read = await ctx.request("POST", `/api/notifications/${farmerList.body.items[0].id}/read`, {
    token: farmer.token,
  });
  assert.equal(read.status, 204);

  const unread = await ctx.request("GET", "/api/notifications?unread=true", { token: farmer.token });
  assert.equal(unread.body.items.length, 0);
});
