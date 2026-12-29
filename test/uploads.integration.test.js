import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { setupTestApp, skipReason } from "./helpers/harness.js";

let ctx;
let dir;

before(async () => {
  if (!skipReason) {
    dir = await mkdtemp(path.join(tmpdir(), "ihinga-uploads-"));
    process.env.UPLOAD_DIR = dir;
    ctx = await setupTestApp();
  }
});

after(async () => {
  await ctx?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 1)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 2)]);

async function upload(token, body, type = "image/jpeg") {
  const response = await fetch(`${ctx.baseUrl}/api/uploads`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": type }, body,
  });
  return { status: response.status, body: await response.json() };
}

test("photos are checked, stored and served", { skip: skipReason }, async () => {
  const farmer = await ctx.createUser({ role: "farmer" });
  const noAuth = await fetch(`${ctx.baseUrl}/api/uploads`, { method: "POST", headers: { "content-type": "image/jpeg" }, body: JPEG });
  assert.equal(noAuth.status, 401);

  const fake = await upload(farmer.token, Buffer.from("<html><script>alert(1)</script></html>"));
  assert.equal(fake.status, 400, "the bytes must really be an image");
  assert.equal((await upload(farmer.token, Buffer.from("GIF89a..........."), "image/gif")).status, 415);
  const tooBig = await upload(farmer.token, Buffer.concat([JPEG, Buffer.alloc(5 * 1024 * 1024)]));
  assert.equal(tooBig.status, 413);

  const saved = await upload(farmer.token, PNG, "image/png");
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  assert.match(saved.body.upload.url, /^\/uploads\/[a-z0-9]{32}\.png$/);

  const served = await fetch(`${ctx.baseUrl}${saved.body.upload.url}`);
  assert.equal(served.status, 200);
  assert.equal(served.headers.get("content-type"), "image/png");
  assert.equal(served.headers.get("x-content-type-options"), "nosniff");
  assert.ok(Buffer.from(await served.arrayBuffer()).equals(PNG));
  assert.equal((await fetch(`${ctx.baseUrl}/uploads/../package.json`)).status, 404);
  assert.equal((await fetch(`${ctx.baseUrl}/uploads/${"a".repeat(32)}.jpg`)).status, 404);
});

test("listings take the farmer's own photo only", { skip: skipReason }, async () => {
  const farmer = await ctx.createUser({ role: "farmer" });
  const other = await ctx.createUser({ role: "farmer" });
  const mine = (await upload(farmer.token, JPEG)).body.upload.url;
  const theirs = (await upload(other.token, JPEG)).body.upload.url;

  const stolen = await ctx.request("POST", "/api/crops", {
    token: farmer.token, body: { cropName: "Beans", quantityAvailable: 10, unit: "kg", photoUrl: theirs },
  });
  assert.equal(stolen.status, 400);
  assert.equal((await ctx.request("POST", "/api/crops", {
    token: farmer.token, body: { cropName: "Beans", quantityAvailable: 10, unit: "kg", photoUrl: "javascript:alert(1)" },
  })).status, 400);

  const created = await ctx.request("POST", "/api/crops", {
    token: farmer.token, body: { cropName: "Beans", quantityAvailable: 10, unit: "kg", photoUrl: mine },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.listing.photoUrl, mine);
  const read = await ctx.request("GET", `/api/crops/${created.body.listing.id}`);
  assert.equal(read.body.listing.photoUrl, mine);

  const cleared = await ctx.request("PATCH", `/api/crops/${created.body.listing.id}`, { token: farmer.token, body: { photoUrl: null } });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  assert.equal(cleared.body.listing.photoUrl, null);
});

test("pest reports and fake product reports accept uploaded photos", { skip: skipReason }, async () => {
  const farmer = await ctx.createUser({ role: "farmer", district: "Huye" });
  const url = (await upload(farmer.token, JPEG)).body.upload.url;
  const pest = await ctx.request("POST", "/api/advice/pests", {
    token: farmer.token, body: { cropName: "Cassava", kind: "disease", description: "Leaves are curling", photoUrl: url },
  });
  assert.equal(pest.status, 201, JSON.stringify(pest.body));
  assert.equal(pest.body.report.photoUrl, url);

  const fake = await ctx.request("POST", "/api/verify/reports", {
    token: farmer.token, body: { productName: "NPK 17", description: "Bag looks different", photoUrl: url },
  });
  assert.equal(fake.status, 201, JSON.stringify(fake.body));
  assert.equal(fake.body.report.photoUrl, url);
});
