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

const nextYear = `${new Date().getFullYear() + 1}-12-31`;

function driverBody(overrides = {}) {
  return {
    nationalId: "1199080012345678",
    licenseNumber: "RW-DL-12345",
    licenseExpiresOn: nextYear,
    vehiclePlate: "rad 123 a",
    vehicleType: "pickup",
    capacityKg: 1500,
    isCovered: true,
    insurancePolicyNumber: "INS-998877",
    insuranceExpiresOn: nextYear,
    homeDistrict: "Musanze",
    ...overrides,
  };
}

async function readyOrder({ perishable = false, quantity = 400 } = {}) {
  const admin = await ctx.createUser({ role: "admin", district: "Gasabo" });
  const farmer = await ctx.createUser({ role: "farmer", district: "Musanze" });
  const buyer = await ctx.createUser({ role: "customer", district: "Gasabo" });
  const hub = await ctx.request("POST", "/api/hubs", {
    token: admin.token,
    body: { name: `Hub ${Date.now()}`, district: "Gasabo" },
  });
  const listing = await ctx.request("POST", "/api/crops", {
    token: farmer.token,
    body: { cropName: "Carrots", quantityAvailable: 1000, unit: "kg", pricePerUnitRwf: 250, isPerishable: perishable },
  });
  const order = await ctx.request("POST", "/api/group-orders", {
    token: buyer.token,
    body: { listingId: listing.body.listing.id, quantity, hubId: hub.body.hub.id },
  });
  const orderId = order.body.order.id;
  await ctx.request("POST", `/api/group-orders/${orderId}/confirm`, { token: farmer.token });
  const payment = await ctx.request("POST", `/api/group-orders/${orderId}/pay`, { token: buyer.token });
  await ctx.request("POST", `/api/payments/${payment.body.payment.id}/simulate`, {
    token: buyer.token, body: { outcome: "succeeded" },
  });
  return { admin, farmer, buyer, orderId };
}

async function approvedDriver(admin, overrides) {
  const driver = await ctx.createUser({ role: "driver", district: "Musanze" });
  const created = await ctx.request("PUT", "/api/transport/drivers/me", {
    token: driver.token,
    body: driverBody({ vehiclePlate: `RAD${Math.floor(Math.random() * 900 + 100)}B`, ...overrides }),
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const reviewed = await ctx.request("POST", `/api/transport/drivers/${driver.id}/review`, {
    token: admin.token, body: { decision: "approved" },
  });
  assert.equal(reviewed.body.profile.verificationStatus, "approved");
  return driver;
}

test("drivers register, get verified, and only then see jobs", { skip: skipReason }, async () => {
  const admin = await ctx.createUser({ role: "admin" });
  const driver = await ctx.createUser({ role: "driver", district: "Musanze" });

  const expired = await ctx.request("PUT", "/api/transport/drivers/me", {
    token: driver.token, body: driverBody({ insuranceExpiresOn: "2020-01-01" }),
  });
  assert.equal(expired.status, 400);

  const created = await ctx.request("PUT", "/api/transport/drivers/me", { token: driver.token, body: driverBody() });
  assert.equal(created.status, 200);
  assert.equal(created.body.profile.vehiclePlate, "RAD123A");
  assert.equal(created.body.profile.verificationStatus, "pending");

  const blocked = await ctx.request("GET", "/api/transport/jobs", { token: driver.token });
  assert.equal(blocked.status, 403);

  const queue = await ctx.request("GET", "/api/transport/drivers?status=pending", { token: admin.token });
  assert.ok(queue.body.items.some((p) => p.userId === driver.id));

  await ctx.request("POST", `/api/transport/drivers/${driver.id}/review`, {
    token: admin.token, body: { decision: "approved" },
  });
  const allowed = await ctx.request("GET", "/api/transport/jobs", { token: driver.token });
  assert.equal(allowed.status, 200);

  const edited = await ctx.request("PUT", "/api/transport/drivers/me", {
    token: driver.token, body: driverBody({ capacityKg: 3000 }),
  });
  assert.equal(edited.body.profile.verificationStatus, "pending", "edits go back to verification");
});

test("a paid order becomes a job that a driver picks up and delivers, releasing escrow", { skip: skipReason }, async () => {
  const { admin, farmer, buyer, orderId } = await readyOrder();
  const driver = await approvedDriver(admin);
  const smallDriver = await approvedDriver(admin, { capacityKg: 100 });

  const forBuyer = await ctx.request("GET", `/api/transport/orders/${orderId}`, { token: buyer.token });
  assert.equal(forBuyer.status, 200);
  assert.equal(forBuyer.body.job.status, "open");
  assert.equal(forBuyer.body.job.pickupCode, undefined);
  const forFarmer = await ctx.request("GET", `/api/transport/orders/${orderId}`, { token: farmer.token });
  const pickupCode = forFarmer.body.job.pickupCode;
  assert.match(pickupCode, /^\d{6}$/);
  const jobId = forFarmer.body.job.id;

  const tooSmall = await ctx.request("GET", "/api/transport/jobs", { token: smallDriver.token });
  assert.equal(tooSmall.body.items.length, 0);
  assert.equal((await ctx.request("POST", `/api/transport/jobs/${jobId}/accept`, { token: smallDriver.token })).status, 409);

  const open = await ctx.request("GET", "/api/transport/jobs", { token: driver.token });
  assert.equal(open.body.items.length, 1);
  assert.equal(open.body.items[0].farmer, undefined, "farmer contact stays hidden until a driver is assigned");

  const accepted = await ctx.request("POST", `/api/transport/jobs/${jobId}/accept`, { token: driver.token });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.job.farmer.phone, farmer.phone);

  const buyerInbox = await ctx.request("GET", "/api/notifications", { token: buyer.token });
  assert.ok(buyerInbox.body.items.some((n) => n.type === "transport.assigned"));

  const wrongPickup = await ctx.request("POST", `/api/transport/jobs/${jobId}/pickup`, {
    token: driver.token, body: { code: pickupCode === "000000" ? "111111" : "000000" },
  });
  assert.equal(wrongPickup.status, 400);
  const attempts = await ctx.pool.query("SELECT pickup_code_attempts FROM transport_jobs WHERE id = $1", [jobId]);
  assert.equal(attempts.rows[0].pickup_code_attempts, 1, "wrong attempts are counted");

  const picked = await ctx.request("POST", `/api/transport/jobs/${jobId}/pickup`, {
    token: driver.token, body: { code: pickupCode },
  });
  assert.equal(picked.body.job.status, "picked_up");
  const inTransit = await ctx.request("GET", `/api/group-orders/${orderId}`, { token: buyer.token });
  assert.equal(inTransit.body.order.status, "in_transit");
  const deliveryCode = inTransit.body.order.myParticipation.deliveryCode;

  const cancelLate = await ctx.request("POST", `/api/group-orders/${orderId}/cancel`, { token: farmer.token });
  assert.equal(cancelLate.status, 409, "orders cannot be cancelled once picked up");

  const delivered = await ctx.request("POST", `/api/transport/jobs/${jobId}/deliver`, {
    token: driver.token, body: { code: deliveryCode, photoUrl: "https://example.com/proof.jpg" },
  });
  assert.equal(delivered.status, 200);
  assert.equal(delivered.body.job.status, "delivered");

  await payments.processPendingPayouts();
  const farmerPayouts = await ctx.request("GET", "/api/payments/payouts/mine", { token: farmer.token });
  assert.equal(farmerPayouts.body.items[0].kind, "sale_proceeds");
  assert.equal(farmerPayouts.body.items[0].amountRwf, "100000.00");
  const driverPayouts = await ctx.request("GET", "/api/payments/payouts/mine", { token: driver.token });
  assert.equal(driverPayouts.body.items[0].kind, "transport_fee");
  assert.equal((await payments.escrowSummary(ctx.pool, "group_order", orderId)).heldRwf, 0);

  const order = await ctx.request("GET", `/api/group-orders/${orderId}`, { token: buyer.token });
  assert.equal(order.body.order.status, "delivered");
});

test("perishable loads need covered vehicles, capacity is shared, and cancelling frees the driver", { skip: skipReason }, async () => {
  const first = await readyOrder({ perishable: true, quantity: 600 });
  const second = await readyOrder({ quantity: 500 });
  const openTruck = await approvedDriver(first.admin, { isCovered: false, capacityKg: 2000 });
  const driver = await approvedDriver(first.admin, { capacityKg: 1000 });

  const firstJob = (await ctx.request("GET", `/api/transport/orders/${first.orderId}`, { token: first.farmer.token })).body.job;
  const secondJob = (await ctx.request("GET", `/api/transport/orders/${second.orderId}`, { token: second.farmer.token })).body.job;

  assert.equal((await ctx.request("POST", `/api/transport/jobs/${firstJob.id}/accept`, { token: openTruck.token })).status, 409);
  assert.equal((await ctx.request("POST", `/api/transport/jobs/${firstJob.id}/accept`, { token: driver.token })).status, 200);

  const suggestions = await ctx.request("GET", "/api/transport/jobs/suggestions", { token: driver.token });
  assert.equal(suggestions.body.items.length, 0, "500 kg more does not fit in the remaining 400 kg");
  assert.equal((await ctx.request("POST", `/api/transport/jobs/${secondJob.id}/accept`, { token: driver.token })).status, 409);

  const cancelled = await ctx.request("POST", `/api/group-orders/${first.orderId}/cancel`, { token: first.farmer.token });
  assert.equal(cancelled.status, 200);
  const driverInbox = await ctx.request("GET", "/api/notifications", { token: driver.token });
  assert.ok(driverInbox.body.items.some((n) => n.type === "transport.cancelled"));

  assert.equal((await ctx.request("POST", `/api/transport/jobs/${secondJob.id}/accept`, { token: driver.token })).status, 200);
});
