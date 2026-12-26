import { randomUUID } from "node:crypto";
import { Router } from "express";
import { pool } from "../db.js";
import { asyncRoute } from "../http.js";
import { authenticate } from "../auth/middleware.js";
import { HttpError } from "../auth/errors.js";
import { parsePagination, rejectUnknownFields, requireEnum, requireObject, requireText, requireUuid } from "../lib/validation.js";

const router = Router();
const CONTEXTS = ["group_order", "input_group_order", "cooperative"];

// Who belongs to each automatically formed group.
const membershipChecks = {
  group_order: `
    SELECT 1 FROM group_orders o WHERE o.id = $1 AND (
      o.farmer_id = $2
      OR EXISTS (SELECT 1 FROM group_order_participants p
                 WHERE p.group_order_id = o.id AND p.buyer_id = $2 AND p.status IN ('joined', 'paid'))
      OR EXISTS (SELECT 1 FROM transport_jobs j
                 WHERE j.group_order_id = o.id AND j.driver_id = $2 AND j.status <> 'cancelled'))`,
  input_group_order: `
    SELECT 1 FROM input_group_orders g WHERE g.id = $1 AND (
      g.seller_id = $2
      OR EXISTS (SELECT 1 FROM input_group_order_members m
                 WHERE m.order_id = g.id AND m.farmer_id = $2 AND m.status IN ('joined', 'collected')))`,
  cooperative: `
    SELECT 1 FROM cooperative_members m
    WHERE m.cooperative_id = $1 AND m.user_id = $2 AND m.status = 'active'`,
};

async function requireGroupMember(request) {
  const contextType = requireEnum(request.params.contextType, "contextType", CONTEXTS);
  const contextId = requireUuid(request.params.contextId, "contextId");
  const result = await pool.query(membershipChecks[contextType], [contextId, request.authUser.id]);
  if (result.rowCount === 0 && request.authUser.role !== "admin") {
    throw new HttpError(404, "Group not found.");
  }

  return { contextType, contextId };
}

router.use(authenticate);

router.get("/:contextType/:contextId", asyncRoute(async (request, response) => {
  const { contextType, contextId } = await requireGroupMember(request);
  const { limit, offset } = parsePagination(request.query, { defaultLimit: 50, maxLimit: 200 });
  const result = await pool.query(
    `SELECT m.id, m.body, m.created_at, u.id AS author_id, u.full_name, u.role
     FROM group_messages m JOIN users u ON u.id = m.author_id
     WHERE m.context_type = $1 AND m.context_id = $2
     ORDER BY m.created_at DESC LIMIT $3 OFFSET $4`,
    [contextType, contextId, limit, offset],
  );
  response.json({
    items: result.rows.map((row) => ({
      id: row.id,
      body: row.body,
      author: { id: row.author_id, fullName: row.full_name, role: row.role },
      createdAt: row.created_at,
    })),
    pagination: { limit, offset },
  });
}));

router.post("/:contextType/:contextId", asyncRoute(async (request, response) => {
  const { contextType, contextId } = await requireGroupMember(request);
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["body"]);
  const result = await pool.query(
    `INSERT INTO group_messages (id, context_type, context_id, author_id, body)
     VALUES ($1, $2, $3, $4, $5) RETURNING id, created_at`,
    [randomUUID(), contextType, contextId, request.authUser.id, requireText(body.body, "body", { max: 1000 })],
  );
  response.status(201).json({ message: { id: result.rows[0].id, createdAt: result.rows[0].created_at } });
}));

export default router;
