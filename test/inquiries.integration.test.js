import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setupTestApp, skipReason } from "./helpers/harness.js";
import { paidOrder } from "./helpers/flows.js";
import { hideContactDetails } from "../src/inquiries/routes.js";

let ctx;

before(async () => {
  if (!skipReason) {
    ctx = await setupTestApp();
  }
});

after(async () => {
  await ctx?.close();
});

test("phone numbers and account numbers are hidden in messages", () => {
  assert.equal(hideContactDetails("call me 0788 123 456").text, "call me […]");
  assert.equal(hideContactDetails("+250788123456 or 078-812-3456").text, "[…] or […]");
  assert.equal(hideContactDetails("I need 500 kg by 15 November").changed, false);
});

test("buyer and farmer talk about a listing; unread counts follow", { skip: skipReason }, async () => {
  const farmer = await ctx.createUser({ role: "farmer" });
  const buyer = await ctx.createUser({ role: "customer" });
  const listing = await ctx.request("POST", "/api/crops", {
    token: farmer.token, body: { cropName: "Tomatoes", quantityAvailable: 500, unit: "kg", pricePerUnitRwf: 400 },
  });
  const listingId = listing.body.listing.id;

  const farmerTries = await ctx.request("POST", "/api/inquiries", { token: farmer.token, body: { listingId, body: "hi" } });
  assert.equal(farmerTries.status, 403);

  const first = await ctx.request("POST", "/api/inquiries", {
    token: buyer.token, body: { listingId, body: "Are they ripe? Call 0788123456" },
  });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(first.body.message.body, "Are they ripe? Call […]");
  assert.equal(first.body.message.contactHidden, true);
  const { inquiryId } = first.body;

  const sms = await ctx.pool.query(
    "SELECT type, sms_status FROM notifications WHERE user_id = $1 AND type = 'inquiry.new'", [farmer.id],
  );
  assert.equal(sms.rows[0].sms_status, "queued");

  const again = await ctx.request("POST", "/api/inquiries", { token: buyer.token, body: { listingId, body: "Hello?" } });
  assert.equal(again.status, 200);
  assert.equal(again.body.inquiryId, inquiryId, "the same conversation is reused");

  assert.equal((await ctx.request("GET", "/api/inquiries/unread-count", { token: farmer.token })).body.count, 1);
  const farmerList = await ctx.request("GET", "/api/inquiries", { token: farmer.token });
  assert.equal(farmerList.body.items[0].unread, true);
  assert.equal(farmerList.body.items[0].lastMessage, "Hello?");
  assert.equal(farmerList.body.items[0].listing.cropName, "Tomatoes");

  const thread = await ctx.request("GET", `/api/inquiries/${inquiryId}`, { token: farmer.token });
  assert.equal(thread.body.messages.length, 2);
  assert.equal((await ctx.request("GET", "/api/inquiries/unread-count", { token: farmer.token })).body.count, 0);

  const reply = await ctx.request("POST", `/api/inquiries/${inquiryId}/messages`, { token: farmer.token, body: { body: "Yes, ripe." } });
  assert.equal(reply.status, 201);
  assert.equal((await ctx.request("GET", "/api/inquiries/unread-count", { token: buyer.token })).body.count, 1);

  const stranger = await ctx.createUser({ role: "customer" });
  assert.equal((await ctx.request("GET", `/api/inquiries/${inquiryId}`, { token: stranger.token })).status, 404);
  assert.equal((await ctx.request("POST", `/api/inquiries/${inquiryId}/messages`, { token: stranger.token, body: { body: "x" } })).status, 404);
});

test("the farmer's number is shared after the buyer pays for an order", { skip: skipReason }, async () => {
  const setup = await paidOrder(ctx);
  const contact = await ctx.request("GET", `/api/crops/${setup.listingId}/contact`, { token: setup.buyer.token });
  assert.equal(contact.body.contact.phoneShared, true);
  assert.equal(contact.body.contact.phone, setup.farmer.phone);
});
