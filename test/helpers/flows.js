import assert from "node:assert/strict";

const nextYear = `${new Date().getFullYear() + 1}-12-31`;
let plateCounter = 100;

/** Builds a listing, a hub and a fully paid group order with one buyer. */
export async function paidOrder(ctx, { farmer, quantity = 400, price = 250, crop = "Carrots" } = {}) {
  const admin = await ctx.createUser({ role: "admin", district: "Gasabo" });
  const seller = farmer ?? await ctx.createUser({ role: "farmer", district: "Musanze" });
  const buyer = await ctx.createUser({ role: "customer", district: "Gasabo" });
  const hub = await ctx.request("POST", "/api/hubs", {
    token: admin.token,
    body: { name: `Hub ${plateCounter}`, district: "Gasabo" },
  });
  const listing = await ctx.request("POST", "/api/crops", {
    token: seller.token,
    body: { cropName: crop, quantityAvailable: 1000, unit: "kg", pricePerUnitRwf: price },
  });
  assert.equal(listing.status, 201, JSON.stringify(listing.body));
  const order = await ctx.request("POST", "/api/group-orders", {
    token: buyer.token,
    body: { listingId: listing.body.listing.id, quantity, hubId: hub.body.hub.id },
  });
  const orderId = order.body.order.id;
  await ctx.request("POST", `/api/group-orders/${orderId}/confirm`, { token: seller.token });
  const payment = await ctx.request("POST", `/api/group-orders/${orderId}/pay`, { token: buyer.token });
  await ctx.request("POST", `/api/payments/${payment.body.payment.id}/simulate`, {
    token: buyer.token, body: { outcome: "succeeded" },
  });
  return { admin, farmer: seller, buyer, orderId, listingId: listing.body.listing.id };
}

export async function approvedDriver(ctx, admin, overrides = {}) {
  plateCounter += 1;
  const driver = await ctx.createUser({ role: "driver", district: "Musanze" });
  await ctx.request("PUT", "/api/transport/drivers/me", {
    token: driver.token,
    body: {
      nationalId: "1199080012345678",
      licenseNumber: "RW-DL-12345",
      licenseExpiresOn: nextYear,
      vehiclePlate: `RAC${plateCounter}A`,
      vehicleType: "truck",
      capacityKg: 5000,
      isCovered: true,
      insurancePolicyNumber: "INS-998877",
      insuranceExpiresOn: nextYear,
      homeDistrict: "Musanze",
      ...overrides,
    },
  });
  await ctx.request("POST", `/api/transport/drivers/${driver.id}/review`, {
    token: admin.token, body: { decision: "approved" },
  });
  return driver;
}

/** Runs a paid order through pickup and delivery. */
export async function deliveredOrder(ctx, options) {
  const setup = await paidOrder(ctx, options);
  const driver = await approvedDriver(ctx, setup.admin);
  const job = (await ctx.request("GET", `/api/transport/orders/${setup.orderId}`, { token: setup.farmer.token })).body.job;
  await ctx.request("POST", `/api/transport/jobs/${job.id}/accept`, { token: driver.token });
  await ctx.request("POST", `/api/transport/jobs/${job.id}/pickup`, {
    token: driver.token, body: { code: job.pickupCode },
  });
  const view = await ctx.request("GET", `/api/group-orders/${setup.orderId}`, { token: setup.buyer.token });
  const delivered = await ctx.request("POST", `/api/transport/jobs/${job.id}/deliver`, {
    token: driver.token, body: { code: view.body.order.myParticipation.deliveryCode },
  });
  assert.equal(delivered.status, 200, JSON.stringify(delivered.body));
  return { ...setup, driver, jobId: job.id };
}
