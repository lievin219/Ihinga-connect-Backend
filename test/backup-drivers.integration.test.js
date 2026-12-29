import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setupTestApp, skipReason } from "./helpers/harness.js";
import { approvedDriver, paidOrder } from "./helpers/flows.js";

let ctx;
let reassignOverdueJobs;

before(async () => {
  if (!skipReason) {
    ctx = await setupTestApp();
    ({ reassignOverdueJobs } = await import("../src/transport/service.js"));
  }
});

after(async () => {
  await ctx?.close();
});

async function assignedJob() {
  const setup = await paidOrder(ctx);
  const driver = await approvedDriver(ctx, setup.admin);
  const backup = await approvedDriver(ctx, setup.admin);
  const job = (await ctx.request("GET", `/api/transport/orders/${setup.orderId}`, { token: setup.farmer.token })).body.job;
  const accepted = await ctx.request("POST", `/api/transport/jobs/${job.id}/accept`, { token: driver.token });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  return { ...setup, driver, backup, jobId: job.id };
}

test("a missed pickup day releases the driver and alerts backup drivers", { skip: skipReason }, async () => {
  const setup = await assignedJob();
  await ctx.pool.query("UPDATE transport_jobs SET scheduled_date = CURRENT_DATE - 2 WHERE id = $1", [setup.jobId]);
  await ctx.pool.query("DELETE FROM notifications");

  assert.ok(await reassignOverdueJobs() >= 1);
  const job = await ctx.pool.query("SELECT status, driver_id, scheduled_date = CURRENT_DATE AS today FROM transport_jobs WHERE id = $1", [setup.jobId]);
  assert.deepEqual(job.rows[0], { status: "open", driver_id: null, today: true });

  const types = async (userId) => (await ctx.pool.query("SELECT type FROM notifications WHERE user_id = $1", [userId])).rows.map((r) => r.type);
  assert.deepEqual(await types(setup.driver.id), ["transport.no_show"]);
  assert.ok((await types(setup.backup.id)).includes("transport.job_urgent"));
  assert.ok((await types(setup.buyer.id)).includes("transport.reassigning"));
  assert.ok((await types(setup.farmer.id)).includes("transport.reassigning"));

  const record = await ctx.request("GET", `/api/trust/users/${setup.driver.id}`, { token: setup.buyer.token });
  assert.equal(record.body.asDriver.missedPickups, 1);

  const taken = await ctx.request("POST", `/api/transport/jobs/${setup.jobId}/accept`, { token: setup.backup.token });
  assert.equal(taken.status, 200, "the backup driver can take it");
  assert.equal(await reassignOverdueJobs(), 0, "today's job is not overdue");
});

test("withdrawing on the pickup day counts; withdrawing early does not", { skip: skipReason }, async () => {
  const early = await assignedJob();
  await ctx.pool.query("UPDATE transport_jobs SET scheduled_date = CURRENT_DATE + 3 WHERE id = $1", [early.jobId]);
  assert.equal((await ctx.request("POST", `/api/transport/jobs/${early.jobId}/release`, { token: early.driver.token })).status, 204);
  assert.equal((await ctx.pool.query("SELECT 1 FROM driver_no_shows WHERE driver_id = $1", [early.driver.id])).rowCount, 0);
  const alerted = await ctx.pool.query("SELECT 1 FROM notifications WHERE user_id = $1 AND type = 'transport.job_urgent'", [early.backup.id]);
  assert.equal(alerted.rowCount, 1, "other drivers hear about the released job");

  const late = await assignedJob();
  await ctx.pool.query("UPDATE transport_jobs SET scheduled_date = CURRENT_DATE WHERE id = $1", [late.jobId]);
  await ctx.request("POST", `/api/transport/jobs/${late.jobId}/release`, { token: late.driver.token });
  const recorded = await ctx.pool.query("SELECT kind FROM driver_no_shows WHERE driver_id = $1", [late.driver.id]);
  assert.deepEqual(recorded.rows, [{ kind: "late_withdrawal" }]);
});

test("admins are told about a driver with three missed pickups in 90 days", { skip: skipReason }, async () => {
  const first = await assignedJob();
  const driver = first.driver;
  const jobs = [first.jobId];
  for (let i = 0; i < 2; i += 1) {
    const setup = await paidOrder(ctx);
    const job = (await ctx.request("GET", `/api/transport/orders/${setup.orderId}`, { token: setup.farmer.token })).body.job;
    assert.equal((await ctx.request("POST", `/api/transport/jobs/${job.id}/accept`, { token: driver.token })).status, 200);
    jobs.push(job.id);
  }
  await ctx.pool.query("UPDATE transport_jobs SET scheduled_date = CURRENT_DATE - 1 WHERE id = ANY($1::uuid[])", [jobs]);
  await reassignOverdueJobs();

  const flagged = await ctx.pool.query(
    "SELECT n.user_id FROM notifications n JOIN users u ON u.id = n.user_id WHERE n.type = 'transport.unreliable' AND u.id = $1",
    [first.admin.id],
  );
  assert.equal(flagged.rowCount, 1);
  const list = await ctx.request("GET", "/api/transport/drivers?status=approved&limit=100", { token: first.admin.token });
  assert.equal(list.body.items.find((d) => d.userId === driver.id).noShows90Days, 3);
});
