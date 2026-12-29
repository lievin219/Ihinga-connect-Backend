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

test("admins see closed hubs and can reopen them; others only see open ones", { skip: skipReason }, async () => {
  const admin = await ctx.createUser({ role: "admin" });
  const buyer = await ctx.createUser({ role: "customer" });
  const hub = (await ctx.request("POST", "/api/hubs", { token: admin.token, body: { name: "Huye market", district: "Huye" } })).body.hub;
  await ctx.request("PATCH", `/api/hubs/${hub.id}`, { token: admin.token, body: { isActive: false } });

  const names = (response) => response.body.items.map((h) => h.name);
  assert.ok(!names(await ctx.request("GET", "/api/hubs")).includes("Huye market"));
  assert.ok(!names(await ctx.request("GET", "/api/hubs?includeClosed=true", { token: buyer.token })).includes("Huye market"));
  const all = await ctx.request("GET", "/api/hubs?includeClosed=true", { token: admin.token });
  assert.equal(all.body.items.find((h) => h.id === hub.id).isActive, false);

  const reopened = await ctx.request("PATCH", `/api/hubs/${hub.id}`, { token: admin.token, body: { isActive: true } });
  assert.equal(reopened.body.hub.isActive, true);
  assert.ok(names(await ctx.request("GET", "/api/hubs")).includes("Huye market"));
});
