import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setupTestApp, skipReason } from "./helpers/harness.js";
import { deliveredOrder, paidOrder } from "./helpers/flows.js";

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

test("order members rate each other after delivery and trust records add up", { skip: skipReason }, async () => {
  const { farmer, buyer, driver, orderId } = await deliveredOrder(ctx);
  const outsider = await ctx.createUser({ role: "customer" });

  const byOutsider = await ctx.request("POST", `/api/trust/orders/${orderId}/ratings`, {
    token: outsider.token, body: { rateeId: farmer.id, score: 1 },
  });
  assert.equal(byOutsider.status, 404);

  const self = await ctx.request("POST", `/api/trust/orders/${orderId}/ratings`, {
    token: buyer.token, body: { rateeId: buyer.id, score: 5 },
  });
  assert.equal(self.status, 400);

  const rated = await ctx.request("POST", `/api/trust/orders/${orderId}/ratings`, {
    token: buyer.token, body: { rateeId: farmer.id, score: 5, comment: "Fresh carrots, as described." },
  });
  assert.equal(rated.status, 201);
  assert.equal(rated.body.rating.rateeRole, "farmer");

  const duplicate = await ctx.request("POST", `/api/trust/orders/${orderId}/ratings`, {
    token: buyer.token, body: { rateeId: farmer.id, score: 1 },
  });
  assert.equal(duplicate.status, 409);

  await ctx.request("POST", `/api/trust/orders/${orderId}/ratings`, {
    token: farmer.token, body: { rateeId: driver.id, score: 4 },
  });
  await ctx.request("POST", `/api/trust/orders/${orderId}/ratings`, {
    token: driver.token, body: { rateeId: buyer.id, score: 5 },
  });

  const farmerTrust = await ctx.request("GET", `/api/trust/users/${farmer.id}`, { token: outsider.token });
  assert.equal(farmerTrust.body.ratings.farmer.average, "5.00");
  assert.equal(farmerTrust.body.asFarmer.ordersDelivered, 1);
  assert.equal(farmerTrust.body.recentReviews[0].comment, "Fresh carrots, as described.");

  const driverTrust = await ctx.request("GET", `/api/trust/users/${driver.id}`, { token: outsider.token });
  assert.equal(driverTrust.body.asDriver.deliveries, 1);
  assert.equal(driverTrust.body.asDriver.onTimeDeliveries, 1);
  assert.equal(driverTrust.body.ratings.driver.count, 1);

  const buyerTrust = await ctx.request("GET", `/api/trust/users/${buyer.id}`, { token: outsider.token });
  assert.equal(buyerTrust.body.asBuyer.ordersPaid, 1);
});

test("ratings wait for delivery", { skip: skipReason }, async () => {
  const { farmer, buyer, orderId } = await paidOrder(ctx);
  const early = await ctx.request("POST", `/api/trust/orders/${orderId}/ratings`, {
    token: buyer.token, body: { rateeId: farmer.id, score: 5 },
  });
  assert.equal(early.status, 409);
});

test("admins review disputes and can refund a buyer up to what they paid", { skip: skipReason }, async () => {
  const { admin, farmer, buyer, orderId } = await deliveredOrder(ctx);

  const opened = await ctx.request("POST", `/api/trust/orders/${orderId}/disputes`, {
    token: buyer.token,
    body: { category: "damage", description: "A third of the carrots arrived crushed.", againstUserId: farmer.id },
  });
  assert.equal(opened.status, 201);
  const disputeId = opened.body.dispute.id;

  const adminInbox = await ctx.request("GET", "/api/notifications", { token: admin.token });
  assert.ok(adminInbox.body.items.some((n) => n.type === "dispute.opened"));
  const farmerView = await ctx.request("GET", `/api/trust/disputes/${disputeId}`, { token: farmer.token });
  assert.equal(farmerView.status, 200);

  const queue = await ctx.request("GET", "/api/trust/disputes?status=open", { token: admin.token });
  assert.ok(queue.body.items.some((d) => d.id === disputeId));

  const reviewing = await ctx.request("POST", `/api/trust/disputes/${disputeId}/review`, {
    token: admin.token, body: { status: "under_review", note: "Asked the driver for photos." },
  });
  assert.equal(reviewing.body.dispute.status, "under_review");

  const tooMuch = await ctx.request("POST", `/api/trust/disputes/${disputeId}/review`, {
    token: admin.token, body: { status: "resolved", refund: { userId: buyer.id, amountRwf: 10_000_000 } },
  });
  assert.equal(tooMuch.status, 400);

  const resolved = await ctx.request("POST", `/api/trust/disputes/${disputeId}/review`, {
    token: admin.token,
    body: { status: "resolved", note: "Partial refund for damaged goods.", refund: { userId: buyer.id, amountRwf: 30000 } },
  });
  assert.equal(resolved.body.dispute.status, "resolved");
  assert.equal(resolved.body.dispute.refund.amountRwf, "30000.00");

  await payments.processPendingPayouts();
  const refunds = await ctx.request("GET", "/api/payments/payouts/mine", { token: buyer.token });
  assert.equal(refunds.body.items[0].amountRwf, "30000.00");

  const closed = await ctx.request("POST", `/api/trust/disputes/${disputeId}/review`, {
    token: admin.token, body: { status: "rejected" },
  });
  assert.equal(closed.status, 409);

  const farmerTrust = await ctx.request("GET", `/api/trust/users/${farmer.id}`, { token: buyer.token });
  assert.equal(farmerTrust.body.disputesUpheldAgainst, 1);
});
