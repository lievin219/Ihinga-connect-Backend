import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setupTestApp, skipReason } from "./helpers/harness.js";
import { approvedDriver } from "./helpers/flows.js";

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

async function cooperativeWithMembers() {
  const manager = await ctx.createUser({ role: "farmer", district: "Musanze" });
  const members = [
    await ctx.createUser({ role: "farmer", district: "Musanze" }),
    await ctx.createUser({ role: "farmer", district: "Musanze" }),
  ];
  const created = await ctx.request("POST", "/api/cooperatives", {
    token: manager.token, body: { name: `Abahuzamugambi ${manager.id.slice(0, 4)}`, registrationNumber: "RCA-123" },
  });
  assert.equal(created.status, 201);
  const coopId = created.body.cooperative.id;

  for (const member of members) {
    assert.equal((await ctx.request("POST", `/api/cooperatives/${coopId}/join`, { token: member.token })).status, 202);
    await ctx.request("POST", `/api/cooperatives/${coopId}/members/${member.id}`, {
      token: manager.token, body: { action: "approve" },
    });
  }
  return { manager, members, coopId };
}

test("farmers form a cooperative, managers approve members and outsiders see only the public profile", { skip: skipReason }, async () => {
  const { manager, members, coopId } = await cooperativeWithMembers();
  const outsider = await ctx.createUser({ role: "farmer" });

  const listed = await ctx.request("GET", `/api/cooperatives/${coopId}/members`, { token: members[0].token });
  assert.equal(listed.body.items.length, 3);
  assert.equal(listed.body.items[0].phone, undefined, "only managers see member phone numbers");

  const hidden = await ctx.request("GET", `/api/cooperatives/${coopId}/members`, { token: outsider.token });
  assert.equal(hidden.status, 404);

  const notManager = await ctx.request("POST", `/api/cooperatives/${coopId}/members/${members[1].id}`, {
    token: members[0].token, body: { action: "remove" },
  });
  assert.equal(notManager.status, 403);

  const lastManagerLeaves = await ctx.request("POST", `/api/cooperatives/${coopId}/leave`, { token: manager.token });
  assert.equal(lastManagerLeaves.status, 409);

  const mine = await ctx.request("GET", "/api/cooperatives/mine", { token: members[0].token });
  assert.equal(mine.body.items[0].myRole, "member");
});

test("a shared sale pays each contributor in proportion to what they contributed", { skip: skipReason }, async () => {
  const { manager, members, coopId } = await cooperativeWithMembers();
  const admin = await ctx.createUser({ role: "admin", district: "Gasabo" });
  const buyer = await ctx.createUser({ role: "customer", district: "Gasabo" });
  const outsider = await ctx.createUser({ role: "farmer" });

  const invalid = await ctx.request("POST", `/api/cooperatives/${coopId}/listings`, {
    token: manager.token,
    body: { cropName: "Potatoes", unit: "kg", pricePerUnitRwf: 400, contributions: [{ farmerId: outsider.id, quantity: 100 }] },
  });
  assert.equal(invalid.status, 400);

  const shared = await ctx.request("POST", `/api/cooperatives/${coopId}/listings`, {
    token: manager.token,
    body: {
      cropName: "Potatoes",
      unit: "kg",
      pricePerUnitRwf: 400,
      contributions: [
        { farmerId: members[0].id, quantity: 300 },
        { farmerId: members[1].id, quantity: 100 },
      ],
    },
  });
  assert.equal(shared.status, 201);
  assert.equal(shared.body.listing.quantityAvailable, "400.000");
  assert.equal(shared.body.listing.cooperativeId, coopId);
  const listingId = shared.body.listing.id;

  const hub = await ctx.request("POST", "/api/hubs", { token: admin.token, body: { name: "Nyabugogo", district: "Nyarugenge" } });
  const order = await ctx.request("POST", "/api/group-orders", {
    token: buyer.token, body: { listingId, quantity: 200, hubId: hub.body.hub.id },
  });
  const orderId = order.body.order.id;
  await ctx.request("POST", `/api/group-orders/${orderId}/confirm`, { token: manager.token });
  const pay = await ctx.request("POST", `/api/group-orders/${orderId}/pay`, { token: buyer.token });
  await ctx.request("POST", `/api/payments/${pay.body.payment.id}/simulate`, { token: buyer.token, body: { outcome: "succeeded" } });

  const message = await ctx.request("POST", `/api/messages/group_order/${orderId}`, {
    token: buyer.token, body: { body: "Please pack in 50 kg bags." },
  });
  assert.equal(message.status, 201);
  const thread = await ctx.request("GET", `/api/messages/group_order/${orderId}`, { token: manager.token });
  assert.equal(thread.body.items[0].body, "Please pack in 50 kg bags.");
  const notMember = await ctx.request("GET", `/api/messages/group_order/${orderId}`, { token: outsider.token });
  assert.equal(notMember.status, 404);

  const driver = await approvedDriver(ctx, admin);
  const job = (await ctx.request("GET", `/api/transport/orders/${orderId}`, { token: manager.token })).body.job;
  await ctx.request("POST", `/api/transport/jobs/${job.id}/accept`, { token: driver.token });
  await ctx.request("POST", `/api/transport/jobs/${job.id}/pickup`, { token: driver.token, body: { code: job.pickupCode } });
  const view = await ctx.request("GET", `/api/group-orders/${orderId}`, { token: buyer.token });
  await ctx.request("POST", `/api/transport/jobs/${job.id}/deliver`, {
    token: driver.token, body: { code: view.body.order.myParticipation.deliveryCode },
  });
  await payments.processPendingPayouts();

  const first = await ctx.request("GET", "/api/payments/payouts/mine", { token: members[0].token });
  const second = await ctx.request("GET", "/api/payments/payouts/mine", { token: members[1].token });
  const managerPayouts = await ctx.request("GET", "/api/payments/payouts/mine", { token: manager.token });
  assert.equal(first.body.items[0].amountRwf, "60000.00", "300 of 400 kg contributed: 75% of 80,000");
  assert.equal(second.body.items[0].amountRwf, "20000.00");
  assert.equal(managerPayouts.body.items.length, 0, "the manager did not contribute, so receives nothing");

  const dashboard = await ctx.request("GET", `/api/cooperatives/${coopId}/dashboard`, { token: manager.token });
  assert.equal(dashboard.body.orders.delivered, 1);
  assert.equal(dashboard.body.salesDeliveredRwf, "80000.00");
  assert.equal(dashboard.body.memberEarnings.length, 2);

  const memberDashboard = await ctx.request("GET", `/api/cooperatives/${coopId}/dashboard`, { token: members[0].token });
  assert.equal(memberDashboard.status, 403);
});
