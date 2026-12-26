import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setupTestApp, skipReason } from "./helpers/harness.js";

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

async function setupMarket() {
  const admin = await ctx.createUser({ role: "admin", district: "Gasabo" });
  const farmer = await ctx.createUser({ role: "farmer", district: "Musanze" });
  const buyers = [
    await ctx.createUser({ role: "customer", district: "Gasabo" }),
    await ctx.createUser({ role: "customer", district: "Gasabo" }),
    await ctx.createUser({ role: "customer", district: "Kicukiro" }),
  ];

  const hub = await ctx.request("POST", "/api/hubs", {
    token: admin.token,
    body: { name: "Kimironko Market", district: "Gasabo", sector: "Kimironko" },
  });
  assert.equal(hub.status, 201);

  const listing = await ctx.request("POST", "/api/crops", {
    token: farmer.token,
    body: { cropName: "Irish potatoes", quantityAvailable: 1000, unit: "kg", pricePerUnitRwf: 300 },
  });
  assert.equal(listing.status, 201);

  return { admin, farmer, buyers, hubId: hub.body.hub.id, listingId: listing.body.listing.id };
}

async function listingQuantity(listingId) {
  const result = await ctx.pool.query("SELECT quantity_available FROM crop_listings WHERE id = $1", [listingId]);
  return result.rows[0].quantity_available;
}

async function pay(orderId, buyer, outcome = "succeeded") {
  const started = await ctx.request("POST", `/api/group-orders/${orderId}/pay`, { token: buyer.token });
  assert.equal(started.status, 202);
  const settled = await ctx.request("POST", `/api/payments/${started.body.payment.id}/simulate`, {
    token: buyer.token,
    body: { outcome },
  });
  assert.equal(settled.body.payment.status, outcome);
  return started.body.payment;
}

test("buyers pool an order, share transport, pay into escrow and get refunds on cancel", { skip: skipReason }, async () => {
  const { farmer, buyers, hubId, listingId } = await setupMarket();
  const [first, second, third] = buyers;

  const ownOrder = await ctx.request("POST", "/api/group-orders", {
    token: farmer.token,
    body: { listingId, quantity: 10, hubId },
  });
  assert.equal(ownOrder.status, 403);

  const created = await ctx.request("POST", "/api/group-orders", {
    token: first.token,
    body: { listingId, quantity: 300, hubId },
  });
  assert.equal(created.status, 201);
  const orderId = created.body.order.id;
  assert.equal(await listingQuantity(listingId), "700.000");

  const open = await ctx.request("GET", "/api/group-orders?district=Gasabo", { token: third.token });
  assert.equal(open.body.items.length, 1);

  assert.equal((await ctx.request("POST", `/api/group-orders/${orderId}/join`, {
    token: second.token, body: { quantity: 200 },
  })).status, 200);
  assert.equal((await ctx.request("POST", `/api/group-orders/${orderId}/join`, {
    token: second.token, body: { quantity: 1 },
  })).status, 409);
  assert.equal((await ctx.request("POST", `/api/group-orders/${orderId}/join`, {
    token: third.token, body: { quantity: 600 },
  })).status, 409);

  assert.equal((await ctx.request("POST", `/api/group-orders/${orderId}/leave`, { token: second.token })).status, 200);
  assert.equal(await listingQuantity(listingId), "700.000");
  await ctx.request("POST", `/api/group-orders/${orderId}/join`, { token: second.token, body: { quantity: 200 } });

  const farmerInbox = await ctx.request("GET", "/api/notifications", { token: farmer.token });
  assert.ok(farmerInbox.body.items.some((n) => n.type === "order.new_participant"));

  const confirmed = await ctx.request("POST", `/api/group-orders/${orderId}/confirm`, { token: farmer.token });
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.body.order.status, "awaiting_payment");
  const transportCost = Number(confirmed.body.order.transportCostRwf);
  assert.ok(transportCost > 5000);

  const firstView = await ctx.request("GET", `/api/group-orders/${orderId}`, { token: first.token });
  const secondView = await ctx.request("GET", `/api/group-orders/${orderId}`, { token: second.token });
  const firstShare = Number(firstView.body.order.myParticipation.transportShareRwf);
  const secondShare = Number(secondView.body.order.myParticipation.transportShareRwf);
  assert.equal(firstShare + secondShare, transportCost);
  assert.ok(firstShare > secondShare, "the larger order pays the larger transport share");
  assert.equal(firstView.body.order.myParticipation.amountDueRwf, String(90000 + firstShare));

  assert.equal((await ctx.request("POST", `/api/group-orders/${orderId}/leave`, { token: first.token })).status, 409);

  await pay(orderId, first, "failed");
  await pay(orderId, first);
  const stillWaiting = await ctx.request("GET", `/api/group-orders/${orderId}`, { token: first.token });
  assert.equal(stillWaiting.body.order.status, "awaiting_payment");
  assert.equal(stillWaiting.body.order.myParticipation.deliveryCode, undefined);

  await pay(orderId, second);
  const ready = await ctx.request("GET", `/api/group-orders/${orderId}`, { token: first.token });
  assert.equal(ready.body.order.status, "ready_for_pickup");
  assert.match(ready.body.order.myParticipation.deliveryCode, /^\d{6}$/);

  const outsider = await ctx.request("GET", `/api/group-orders/${orderId}`, { token: third.token });
  assert.equal(outsider.status, 404);

  const escrow = await payments.escrowSummary(ctx.pool, "group_order", orderId);
  assert.equal(escrow.heldRwf, 150000 + transportCost);

  const deleteListing = await ctx.request("DELETE", `/api/crops/${listingId}`, { token: farmer.token });
  assert.equal(deleteListing.status, 409);

  const cancelled = await ctx.request("POST", `/api/group-orders/${orderId}/cancel`, {
    token: farmer.token,
    body: { reason: "Harvest damaged by hail." },
  });
  assert.equal(cancelled.body.order.status, "cancelled");
  assert.equal(await listingQuantity(listingId), "1000.000");

  await payments.processPendingPayouts();
  assert.equal((await payments.escrowSummary(ctx.pool, "group_order", orderId)).heldRwf, 0);
  const refunds = await ctx.request("GET", "/api/payments/payouts/mine", { token: first.token });
  assert.equal(refunds.body.items[0].kind, "refund");
  assert.equal(refunds.body.items[0].amountRwf, `${90000 + firstShare}.00`);
});

test("a payment that settles after cancellation is refunded", { skip: skipReason }, async () => {
  const { farmer, buyers, hubId, listingId } = await setupMarket();
  const [buyer] = buyers;

  const created = await ctx.request("POST", "/api/group-orders", {
    token: buyer.token,
    body: { listingId, quantity: 100, hubId },
  });
  const orderId = created.body.order.id;
  await ctx.request("POST", `/api/group-orders/${orderId}/confirm`, { token: farmer.token });

  const started = await ctx.request("POST", `/api/group-orders/${orderId}/pay`, { token: buyer.token });
  const repeat = await ctx.request("POST", `/api/group-orders/${orderId}/pay`, { token: buyer.token });
  assert.equal(repeat.body.payment.id, started.body.payment.id, "an in-flight payment is reused, not duplicated");

  await ctx.request("POST", `/api/group-orders/${orderId}/cancel`, { token: farmer.token });
  await ctx.request("POST", `/api/payments/${started.body.payment.id}/simulate`, {
    token: buyer.token,
    body: { outcome: "succeeded" },
  });

  await payments.processPendingPayouts();
  const escrow = await payments.escrowSummary(ctx.pool, "group_order", orderId);
  assert.equal(escrow.heldRwf, 0);
  assert.ok(escrow.collectedRwf > 0);
});
