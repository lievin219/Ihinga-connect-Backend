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

test("sellers are checked against the official registry", { skip: skipReason }, async () => {
  const gov = await ctx.createUser({ role: "government" });
  const imported = await ctx.request("POST", "/api/verify/registry", {
    token: gov.token,
    body: {
      source: "Agriculture authority list, 2027",
      sellers: [
        { licenseNumber: "agd-001", businessName: "Musanze Agro Dealers", district: "Musanze" },
        { licenseNumber: "AGD-002", businessName: "Old Shop", validUntil: "2020-01-01" },
      ],
    },
  });
  assert.equal(imported.body.imported, 2);

  const byLicense = await ctx.request("GET", "/api/verify/sellers?query=AGD-001");
  assert.equal(byLicense.body.officialRegistry[0].businessName, "Musanze Agro Dealers");
  assert.equal(byLicense.body.officialRegistry[0].isCurrent, true);

  const expired = await ctx.request("GET", "/api/verify/sellers?query=old shop");
  assert.equal(expired.body.officialRegistry[0].isCurrent, false);

  const seller = await ctx.createUser({ role: "input_seller", district: "Musanze" });
  await ctx.request("PUT", "/api/inputs/sellers/me", {
    token: seller.token, body: { businessName: "Musanze Agro Dealers", licenseNumber: "AGD-001" },
  });
  const crossCheck = await ctx.request("GET", "/api/verify/sellers?query=musanze agro");
  assert.equal(crossCheck.body.ihingaSellers[0].onOfficialRegistry, true);

  const farmer = await ctx.createUser({ role: "farmer" });
  const denied = await ctx.request("POST", "/api/verify/registry", {
    token: farmer.token, body: { sellers: [{ licenseNumber: "X-1", businessName: "Fake" }] },
  });
  assert.equal(denied.status, 403);
});

test("product codes report genuine, recalled, expired or unknown and every check is logged", { skip: skipReason }, async () => {
  const gov = await ctx.createUser({ role: "government" });
  const product = await ctx.request("POST", "/api/inputs/products", {
    token: gov.token, body: { name: "NPK 17-17-17", category: "fertilizer", unit: "50 kg bag" },
  });
  const productId = product.body.product.id;
  const nextYear = `${new Date().getFullYear() + 1}-06-30`;

  const registered = await ctx.request("POST", "/api/verify/codes", {
    token: gov.token,
    body: { productId, batchNumber: "B-77", expiresOn: nextYear, codes: ["npk-0001-aa", "NPK-0002-AA"] },
  });
  assert.deepEqual(registered.body, { registered: 2, skippedExisting: 0 });
  await ctx.request("POST", "/api/verify/codes", {
    token: gov.token, body: { productId, batchNumber: "B-01", expiresOn: "2021-01-01", codes: ["NPK-OLD-0001"] },
  });

  const farmer = await ctx.createUser({ role: "farmer", district: "Huye" });
  const genuine = await ctx.request("GET", "/api/verify/products/npk-0001-aa", { token: farmer.token });
  assert.equal(genuine.body.result, "genuine");
  assert.equal(genuine.body.product.name, "NPK 17-17-17");

  assert.equal((await ctx.request("GET", "/api/verify/products/NPK-OLD-0001")).body.result, "expired");
  assert.equal((await ctx.request("GET", "/api/verify/products/FAKE-12345")).body.result, "unknown");

  const recall = await ctx.request("POST", "/api/verify/recalls", {
    token: gov.token, body: { productId, batchNumber: "B-77" },
  });
  assert.equal(recall.body.recalled, 2);
  assert.equal((await ctx.request("GET", "/api/verify/products/NPK-0002-AA")).body.result, "recalled");

  const logged = await ctx.pool.query("SELECT result, district FROM verification_checks ORDER BY created_at");
  assert.equal(logged.rowCount, 4);
  assert.equal(logged.rows[0].district, "Huye");
});

test("fake product reports reach the right government staff and the reporter hears back", { skip: skipReason }, async () => {
  const localAgent = await ctx.createUser({ role: "government_agent", district: "Rwamagana" });
  const otherAgent = await ctx.createUser({ role: "government_agent", district: "Rubavu" });
  const farmer = await ctx.createUser({ role: "farmer", district: "Rwamagana" });

  const missing = await ctx.request("POST", "/api/verify/reports", {
    token: farmer.token, body: { description: "Bags look different from usual." },
  });
  assert.equal(missing.status, 400);

  const created = await ctx.request("POST", "/api/verify/reports", {
    token: farmer.token,
    body: { sellerName: "Roadside seller", productName: "Maize seed", description: "Seed did not germinate at all." },
  });
  assert.equal(created.status, 201);
  const reportId = created.body.report.id;

  const localInbox = await ctx.request("GET", "/api/notifications", { token: localAgent.token });
  assert.ok(localInbox.body.items.some((n) => n.type === "counterfeit.new"));
  const otherInbox = await ctx.request("GET", "/api/notifications", { token: otherAgent.token });
  assert.equal(otherInbox.body.items.length, 0);

  const otherList = await ctx.request("GET", "/api/verify/reports", { token: otherAgent.token });
  assert.equal(otherList.body.items.length, 0);
  const notTheirs = await ctx.request("PATCH", `/api/verify/reports/${reportId}`, {
    token: otherAgent.token, body: { status: "investigating" },
  });
  assert.equal(notTheirs.status, 404);

  const confirmed = await ctx.request("PATCH", `/api/verify/reports/${reportId}`, {
    token: localAgent.token, body: { status: "confirmed", note: "Seller's stock seized." },
  });
  assert.equal(confirmed.body.report.status, "confirmed");

  const farmerInbox = await ctx.request("GET", "/api/notifications", { token: farmer.token });
  assert.ok(farmerInbox.body.items.some((n) => n.type === "counterfeit.updated"));

  const stats = await ctx.request("GET", "/api/verify/stats?days=7", { token: localAgent.token });
  assert.ok(stats.body.reports.some((r) => r.district === "Rwamagana" && r.status === "confirmed"));
});
