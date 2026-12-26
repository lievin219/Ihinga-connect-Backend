import { HttpError } from "../auth/errors.js";
import { splitProportionally } from "../lib/money.js";
import { setSaleProceedsSplitter } from "../transport/service.js";

export async function membership(db, cooperativeId, userId) {
  const result = await db.query(
    "SELECT role, status FROM cooperative_members WHERE cooperative_id = $1 AND user_id = $2",
    [cooperativeId, userId],
  );
  return result.rows[0] ?? null;
}

export async function requireActiveMember(db, cooperativeId, user) {
  const member = await membership(db, cooperativeId, user.id);
  if (user.role !== "admin" && member?.status !== "active") {
    throw new HttpError(404, "Cooperative not found.");
  }

  return member;
}

export async function requireManager(db, cooperativeId, user) {
  const member = await membership(db, cooperativeId, user.id);
  if (member?.status !== "active" || member.role !== "manager") {
    throw new HttpError(403, "Only a cooperative manager can do this.");
  }

  return member;
}

// Proceeds of a shared sale are split between contributors by the quantity each contributed.
setSaleProceedsSplitter(async (client, order, netProceeds) => {
  const contributions = await client.query(
    "SELECT farmer_id, quantity FROM listing_contributions WHERE listing_id = $1 ORDER BY farmer_id",
    [order.listing_id],
  );
  if (contributions.rowCount === 0) {
    return [{ payeeId: order.farmer_id, amountRwf: netProceeds }];
  }

  const parts = splitProportionally(netProceeds, contributions.rows.map((row) => row.quantity));
  return contributions.rows.map((row, index) => ({ payeeId: row.farmer_id, amountRwf: parts[index] }));
});
