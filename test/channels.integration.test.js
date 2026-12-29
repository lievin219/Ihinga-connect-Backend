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

const KEY = "test-channel-secret";
const BASIC_PHONE = "+250722000111";

async function ussd(text, phoneNumber = BASIC_PHONE) {
  const response = await ctx.request("POST", `/api/channels/ussd?key=${KEY}`, {
    form: { sessionId: "ATUid_1", serviceCode: "*123#", phoneNumber, text },
  });
  assert.equal(response.status, 200);
  return response.body;
}

test("callbacks need the shared secret", { skip: skipReason }, async () => {
  const response = await ctx.request("POST", "/api/channels/ussd?key=wrong", {
    form: { phoneNumber: BASIC_PHONE, text: "" },
  });
  assert.equal(response.status, 403);
});

test("a basic-phone farmer registers over USSD with consent", { skip: skipReason }, async () => {
  assert.match(await ussd(""), /^CON Murakaza neza kuri Ihinga/);
  assert.match(await ussd("1"), /^CON Andika amazina/);
  assert.match(await ussd("1*Mukamana Alice"), /^CON Andika akarere/);
  assert.match(await ussd("1*Mukamana Alice*Atlantis"), /^END Akarere ntikabonetse/);
  assert.match(await ussd("1*Mukamana Alice*nyabihu"), /^CON .*Ndabyemera/s);
  assert.match(await ussd("1*Mukamana Alice*nyabihu*2"), /^END Kwiyandikisha guhagaritswe/);
  assert.match(await ussd("1*Mukamana Alice*nyabihu*1"), /^END Murakaza neza Mukamana Alice/);

  const user = await ctx.pool.query("SELECT role, district, email, privacy_consent_at FROM users WHERE phone = $1", [BASIC_PHONE]);
  assert.equal(user.rows[0].role, "farmer");
  assert.equal(user.rows[0].district, "Nyabihu");
  assert.equal(user.rows[0].email, null);
  assert.ok(user.rows[0].privacy_consent_at);

  assert.match(await ussd(""), /^CON Ihinga\n1\. Ibiciro/);
});

test("the farmer sells, checks prices and codes, asks, and accepts an order from a basic phone", { skip: skipReason }, async () => {
  const farmerId = (await ctx.pool.query("SELECT id FROM users WHERE phone = $1", [BASIC_PHONE])).rows[0].id;

  assert.match(await ussd("2*Irish potatoes*500*350*0"), /^CON Kg 500 za Irish potatoes, 350 RWF\/kg/);
  assert.match(await ussd("2*Irish potatoes*abc"), /^END Andika umubare/);
  assert.match(await ussd("2*Irish potatoes*500*350*0*1"), /^END Umusaruro wawe washyizwe/);
  const listing = await ctx.pool.query("SELECT id, district, unit_weight_kg FROM crop_listings WHERE farmer_id = $1", [farmerId]);
  assert.equal(listing.rows[0].district, "Nyabihu");

  assert.match(await ussd("3*irish potatoes"), /Ihinga 350-350 RWF\/kg/);
  assert.match(await ussd("5*NOT-A-CODE-1"), /^END Kode ntizwi/);
  const check = await ctx.pool.query("SELECT channel FROM verification_checks ORDER BY created_at DESC LIMIT 1");
  assert.equal(check.rows[0].channel, "ussd");

  assert.match(await ussd("4*Ibirayi byanjye birabora, nkore iki?"), /^END Ikibazo cyakiriwe/);
  const question = await ctx.pool.query("SELECT channel, status FROM questions WHERE farmer_id = $1", [farmerId]);
  assert.deepEqual(question.rows[0], { channel: "ussd", status: "escalated" });

  assert.match(await ussd("6"), /^END Nta matumiza/);

  const admin = await ctx.createUser({ role: "admin" });
  const buyer = await ctx.createUser({ role: "customer", district: "Gasabo" });
  const hub = await ctx.request("POST", "/api/hubs", { token: admin.token, body: { name: "Kigali hub", district: "Gasabo" } });
  const order = await ctx.request("POST", "/api/group-orders", {
    token: buyer.token, body: { listingId: listing.rows[0].id, quantity: 200, hubId: hub.body.hub.id },
  });
  assert.equal(order.status, 201);

  assert.match(await ussd("6"), /^CON Amatumiza yawe:\n1\. Irish potatoes 200 kg/);
  assert.match(await ussd("6*1"), /70000 RWF\. Wemera iri tumiza\?/);
  assert.match(await ussd("6*1*1"), /^END Itumiza ryemejwe/);
  const confirmed = await ctx.request("GET", `/api/group-orders/${order.body.order.id}`, { token: buyer.token });
  assert.equal(confirmed.body.order.status, "awaiting_payment");
  assert.match(await ussd("6*1"), /abaguzi barishyura/);

  assert.match(await ussd("7"), /^END Language changed to English/);
  assert.match(await ussd(""), /^CON Ihinga\n1\. Input prices/);
});

test("non-farmers are sent to the app", { skip: skipReason }, async () => {
  const buyer = await ctx.createUser({ role: "customer" });
  assert.match(await ussd("", buyer.phone), /^END Iyi serivisi ni iy'abahinzi/);
});

test("SMS commands: questions from farmers, checks from anyone", { skip: skipReason }, async () => {
  const sms = (from, text) => ctx.request("POST", `/api/channels/sms?key=${KEY}`, {
    form: { from, to: "12345", text, date: new Date().toISOString(), id: "1" },
  });

  assert.equal((await sms(BASIC_PHONE, "ASK how do I store potatoes for longer?")).status, 200);
  const questions = await ctx.pool.query(
    "SELECT q.channel FROM questions q JOIN users u ON u.id = q.farmer_id WHERE u.phone = $1 ORDER BY q.created_at DESC",
    [BASIC_PHONE],
  );
  assert.equal(questions.rows[0].channel, "sms");

  await sms("+250733999888", "genzura FAKE-99999");
  const check = await ctx.pool.query("SELECT channel, result FROM verification_checks ORDER BY created_at DESC LIMIT 1");
  assert.deepEqual(check.rows[0], { channel: "sms", result: "unknown" });

  const before = await ctx.pool.query("SELECT COUNT(*)::int AS count FROM questions");
  await sms("+250733999888", "BAZA unregistered people cannot ask");
  const afterCount = await ctx.pool.query("SELECT COUNT(*)::int AS count FROM questions");
  assert.equal(afterCount.rows[0].count, before.rows[0].count);
});

test("SMS price alerts: set and stop", { skip: skipReason }, async () => {
  const sms = (from, text) => ctx.request("POST", `/api/channels/sms?key=${KEY}`, {
    form: { from, to: "12345", text, date: new Date().toISOString(), id: "2" },
  });
  const farmer = await ctx.createUser({ role: "farmer", district: "Musanze" });
  assert.equal((await sms(farmer.phone, "MENYESHA ibishyimbo 800")).status, 200);
  const set = await ctx.pool.query("SELECT crop_name, district, direction, target_price_per_kg_rwf, is_active FROM price_alerts WHERE user_id = $1", [farmer.id]);
  assert.deepEqual(set.rows[0], { crop_name: "ibishyimbo", district: "Musanze", direction: "above", target_price_per_kg_rwf: "800.00", is_active: true });

  await sms(farmer.phone, "alert beans");
  assert.equal((await ctx.pool.query("SELECT 1 FROM price_alerts WHERE user_id = $1", [farmer.id])).rowCount, 1, "no price, no alert");

  await sms(farmer.phone, "menyesha hagarika");
  const stopped = await ctx.pool.query("SELECT is_active FROM price_alerts WHERE user_id = $1", [farmer.id]);
  assert.equal(stopped.rows[0].is_active, false);
});

test("SMS pest reports from farmers", { skip: skipReason }, async () => {
  const sms = (from, text) => ctx.request("POST", `/api/channels/sms?key=${KEY}`, {
    form: { from, to: "12345", text, date: new Date().toISOString(), id: "3" },
  });
  const farmer = await ctx.createUser({ role: "farmer", district: "Gicumbi" });
  await sms(farmer.phone, "UDUKOKO ibigori amababi afite imyobo");
  const saved = await ctx.pool.query("SELECT crop_name, district, channel, description FROM pest_reports WHERE reporter_id = $1", [farmer.id]);
  assert.deepEqual(saved.rows[0], { crop_name: "ibigori", district: "Gicumbi", channel: "sms", description: "amababi afite imyobo" });
  await sms(farmer.phone, "pest maize");
  assert.equal((await ctx.pool.query("SELECT 1 FROM pest_reports WHERE reporter_id = $1", [farmer.id])).rowCount, 1);
});
