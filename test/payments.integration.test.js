import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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

test("collections settle once, run their handler, and payouts draw down escrow", { skip: skipReason }, async () => {
  const buyer = await ctx.createUser({ role: "customer" });
  const farmer = await ctx.createUser({ role: "farmer" });
  const stranger = await ctx.createUser({ role: "customer" });
  const referenceId = randomUUID();
  const settled = [];

  payments.registerPaymentHandler("test_order", {
    onSucceeded: async (client, payment) => settled.push(["ok", payment.id]),
    onFailed: async (client, payment) => settled.push(["failed", payment.id]),
  });

  const payment = await payments.createPayment(ctx.pool, {
    payerId: buyer.id,
    amountRwf: 15000,
    phone: buyer.phone,
    purpose: "test_order",
    referenceId,
  });
  const initiated = await payments.initiateCollection(payment.id);
  assert.equal(initiated.status, "pending");
  assert.equal(initiated.provider_reference, `mock-${payment.id}`);

  const hidden = await ctx.request("GET", `/api/payments/${payment.id}`, { token: stranger.token });
  assert.equal(hidden.status, 404);

  const confirmed = await ctx.request("POST", `/api/payments/${payment.id}/simulate`, {
    token: buyer.token,
    body: { outcome: "succeeded" },
  });
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.body.payment.status, "succeeded");

  const again = await ctx.request("POST", `/api/payments/${payment.id}/simulate`, {
    token: buyer.token,
    body: { outcome: "failed" },
  });
  assert.equal(again.body.payment.status, "succeeded");
  assert.deepEqual(settled, [["ok", payment.id]]);

  assert.deepEqual(await payments.escrowSummary(ctx.pool, "test_order", referenceId), {
    collectedRwf: 15000, paidOutRwf: 0, heldRwf: 15000,
  });

  await payments.createPayout(ctx.pool, {
    payeeId: farmer.id, amountRwf: 15000, kind: "sale_proceeds", purpose: "test_order", referenceId,
  });
  assert.deepEqual(await payments.processPendingPayouts(), { succeeded: 1, pending: 0, failed: 0, error: 0 });
  assert.equal((await payments.escrowSummary(ctx.pool, "test_order", referenceId)).heldRwf, 0);

  const payouts = await ctx.request("GET", "/api/payments/payouts/mine", { token: farmer.token });
  assert.equal(payouts.body.items[0].status, "succeeded");
  assert.equal(payouts.body.items[0].kind, "sale_proceeds");

  const mine = await ctx.request("GET", "/api/payments/mine", { token: buyer.token });
  assert.equal(mine.body.items.length, 1);
});

test("forged MTN callbacks cannot settle a mock payment", { skip: skipReason }, async () => {
  const buyer = await ctx.createUser({ role: "customer" });
  const payment = await payments.createPayment(ctx.pool, {
    payerId: buyer.id, amountRwf: 500, phone: buyer.phone, purpose: "test_order", referenceId: randomUUID(),
  });
  await payments.initiateCollection(payment.id);

  const callback = await ctx.request("POST", "/api/payments/callbacks/mtn", {
    body: { externalId: payment.id, status: "SUCCESSFUL" },
  });
  assert.equal(callback.status, 200);
  const stored = await ctx.pool.query("SELECT status FROM payments WHERE id = $1", [payment.id]);
  assert.equal(stored.rows[0].status, "pending");
});
