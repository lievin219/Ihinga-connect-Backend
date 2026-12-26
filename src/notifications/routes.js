import { Router } from "express";
import { pool } from "../db.js";
import { asyncRoute } from "../http.js";
import { authenticate } from "../auth/middleware.js";
import { HttpError } from "../auth/errors.js";
import { parsePagination, requireUuid } from "../lib/validation.js";

const router = Router();

function notification(row) {
  return {
    id: row.id,
    type: row.type,
    title: row.title,
    body: row.body,
    data: row.data,
    read: Boolean(row.read_at),
    smsStatus: row.sms_status,
    createdAt: row.created_at,
  };
}

router.use(authenticate);

router.get("/", asyncRoute(async (request, response) => {
  const { limit, offset } = parsePagination(request.query);
  const unreadOnly = request.query.unread === "true";
  const result = await pool.query(
    `SELECT id, type, title, body, data, read_at, sms_status, created_at
     FROM notifications
     WHERE user_id = $1 AND ($2::boolean = FALSE OR read_at IS NULL)
     ORDER BY created_at DESC, id
     LIMIT $3 OFFSET $4`,
    [request.authUser.id, unreadOnly, limit, offset],
  );
  const unread = await pool.query(
    "SELECT COUNT(*)::int AS count FROM notifications WHERE user_id = $1 AND read_at IS NULL",
    [request.authUser.id],
  );

  response.json({
    items: result.rows.map(notification),
    unreadCount: unread.rows[0].count,
    pagination: { limit, offset },
  });
}));

router.post("/read-all", asyncRoute(async (request, response) => {
  await pool.query(
    "UPDATE notifications SET read_at = NOW() WHERE user_id = $1 AND read_at IS NULL",
    [request.authUser.id],
  );
  response.status(204).end();
}));

router.post("/:notificationId/read", asyncRoute(async (request, response) => {
  const id = requireUuid(request.params.notificationId, "notificationId");
  const result = await pool.query(
    `UPDATE notifications SET read_at = COALESCE(read_at, NOW())
     WHERE id = $1 AND user_id = $2`,
    [id, request.authUser.id],
  );

  if (result.rowCount === 0) {
    throw new HttpError(404, "Notification not found.");
  }

  response.status(204).end();
}));

export default router;
