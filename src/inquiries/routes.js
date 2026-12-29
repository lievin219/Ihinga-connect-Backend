import { randomUUID } from "node:crypto";
import { Router } from "express";
import { pool, withTransaction } from "../db.js";
import { asyncRoute } from "../http.js";
import { authenticate, requireRole } from "../auth/middleware.js";
import { HttpError } from "../auth/errors.js";
import { notify, scheduleSmsFlush } from "../notifications/service.js";
import { parsePagination, rejectUnknownFields, requireObject, requireText, requireUuid } from "../lib/validation.js";
import "./messages.js";

const router = Router();

// Nine or more digits, allowing spaces, dots or dashes between them: phone numbers and
// mobile money accounts. Hidden so buyers and farmers keep the deal and payment in the app.
const CONTACT_PATTERN = /(?:\+?\d[\s.-]?){8,}\d/g;
export const HIDDEN_CONTACT = "[…]";

export function hideContactDetails(text) {
  const hidden = text.replace(CONTACT_PATTERN, HIDDEN_CONTACT);
  return { text: hidden, changed: hidden !== text };
}

function preview(text) {
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

const inquiryColumns = `
  i.id, i.listing_id, i.buyer_id, i.farmer_id, i.last_message_at, i.last_author_id, i.buyer_read_at, i.farmer_read_at,
  i.created_at, c.crop_name, c.is_available, b.full_name AS buyer_name, f.full_name AS farmer_name`;
const inquiryJoins = `
  JOIN crop_listings c ON c.id = i.listing_id
  JOIN users b ON b.id = i.buyer_id
  JOIN users f ON f.id = i.farmer_id`;

function inquiry(row, viewerId) {
  const viewerIsFarmer = row.farmer_id === viewerId;
  const readAt = viewerIsFarmer ? row.farmer_read_at : row.buyer_read_at;
  return {
    id: row.id,
    listing: { id: row.listing_id, cropName: row.crop_name, isAvailable: row.is_available },
    buyer: { id: row.buyer_id, fullName: row.buyer_name },
    farmer: { id: row.farmer_id, fullName: row.farmer_name },
    lastMessageAt: row.last_message_at,
    lastMessage: row.last_body ?? undefined,
    unread: row.last_author_id !== null && row.last_author_id !== viewerId && (!readAt || readAt < row.last_message_at),
    createdAt: row.created_at,
  };
}

async function addMessage(client, current, authorId, rawBody) {
  const { text, changed } = hideContactDetails(requireText(rawBody, "body", { max: 1000 }));
  const id = randomUUID();
  const inserted = await client.query(
    `INSERT INTO inquiry_messages (id, inquiry_id, author_id, body, had_hidden_contact)
     VALUES ($1, $2, $3, $4, $5) RETURNING created_at`,
    [id, current.id, authorId, text, changed],
  );
  const authorIsFarmer = authorId === current.farmer_id;
  await client.query(
    `UPDATE listing_inquiries
     SET last_message_at = $2, last_author_id = $3, ${authorIsFarmer ? "farmer_read_at" : "buyer_read_at"} = $2
     WHERE id = $1`,
    [current.id, inserted.rows[0].created_at, authorId],
  );
  return { id, body: text, contactHidden: changed, createdAt: inserted.rows[0].created_at };
}

async function loadInquiry(db, inquiryId, user, { lock = false } = {}) {
  const result = await db.query(
    `SELECT ${inquiryColumns} FROM listing_inquiries i ${inquiryJoins} WHERE i.id = $1 ${lock ? "FOR UPDATE OF i" : ""}`,
    [inquiryId],
  );
  const row = result.rows[0];
  if (!row || (row.buyer_id !== user.id && row.farmer_id !== user.id && user.role !== "admin")) {
    throw new HttpError(404, "Conversation not found.");
  }
  return row;
}

router.use(authenticate);

// A buyer starts (or continues) the conversation about a listing.
router.post("/", requireRole("customer"), asyncRoute(async (request, response) => {
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["listingId", "body"]);
  const listingId = requireUuid(body.listingId, "listingId");

  const result = await withTransaction(async (client) => {
    const listing = await client.query(
      `SELECT c.id, c.crop_name, c.farmer_id FROM crop_listings c
       JOIN users u ON u.id = c.farmer_id AND u.is_active
       WHERE c.id = $1 AND c.is_available = TRUE`,
      [listingId],
    );
    if (listing.rowCount === 0) {
      throw new HttpError(404, "Available crop listing not found.");
    }
    const { crop_name: cropName, farmer_id: farmerId } = listing.rows[0];
    const created = await client.query(
      `INSERT INTO listing_inquiries (id, listing_id, buyer_id, farmer_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (listing_id, buyer_id) DO NOTHING
       RETURNING id`,
      [randomUUID(), listingId, request.authUser.id, farmerId],
    );
    const isNew = created.rowCount === 1;
    const existing = await client.query(
      "SELECT * FROM listing_inquiries WHERE listing_id = $1 AND buyer_id = $2 FOR UPDATE",
      [listingId, request.authUser.id],
    );
    const message = await addMessage(client, existing.rows[0], request.authUser.id, body.body);
    // Text the farmer for a new conversation only; later messages show in the app.
    await notify(client, {
      userId: farmerId,
      type: isNew ? "inquiry.new" : "inquiry.reply",
      params: { crop: cropName, name: request.authUser.full_name, preview: preview(message.body) },
      data: { inquiryId: existing.rows[0].id, listingId },
      sms: isNew,
    });
    return { inquiryId: existing.rows[0].id, message, isNew };
  });
  scheduleSmsFlush();
  response.status(result.isNew ? 201 : 200).json(result);
}));

router.get("/", asyncRoute(async (request, response) => {
  const { limit, offset } = parsePagination(request.query, { defaultLimit: 30, maxLimit: 100 });
  const result = await pool.query(
    `SELECT ${inquiryColumns},
            (SELECT body FROM inquiry_messages m WHERE m.inquiry_id = i.id ORDER BY created_at DESC LIMIT 1) AS last_body
     FROM listing_inquiries i ${inquiryJoins}
     WHERE i.buyer_id = $1 OR i.farmer_id = $1
     ORDER BY i.last_message_at DESC LIMIT $2 OFFSET $3`,
    [request.authUser.id, limit, offset],
  );
  response.json({ items: result.rows.map((row) => inquiry(row, request.authUser.id)), pagination: { limit, offset } });
}));

router.get("/unread-count", asyncRoute(async (request, response) => {
  const result = await pool.query(
    `SELECT COUNT(*)::int AS count FROM listing_inquiries
     WHERE last_author_id IS NOT NULL AND last_author_id <> $1 AND (
       (farmer_id = $1 AND (farmer_read_at IS NULL OR farmer_read_at < last_message_at))
       OR (buyer_id = $1 AND (buyer_read_at IS NULL OR buyer_read_at < last_message_at)))`,
    [request.authUser.id],
  );
  response.json({ count: result.rows[0].count });
}));

// Reading a conversation marks it read for the viewer.
router.get("/:inquiryId", asyncRoute(async (request, response) => {
  const inquiryId = requireUuid(request.params.inquiryId, "inquiryId");
  const row = await loadInquiry(pool, inquiryId, request.authUser);
  const messages = await pool.query(
    `SELECT m.id, m.body, m.had_hidden_contact, m.created_at, u.id AS author_id, u.full_name
     FROM inquiry_messages m JOIN users u ON u.id = m.author_id
     WHERE m.inquiry_id = $1 ORDER BY m.created_at`,
    [inquiryId],
  );
  if (row.farmer_id === request.authUser.id || row.buyer_id === request.authUser.id) {
    const column = row.farmer_id === request.authUser.id ? "farmer_read_at" : "buyer_read_at";
    await pool.query(`UPDATE listing_inquiries SET ${column} = NOW() WHERE id = $1`, [inquiryId]);
  }
  response.json({
    inquiry: { ...inquiry(row, request.authUser.id), unread: false },
    messages: messages.rows.map((m) => ({
      id: m.id,
      body: m.body,
      contactHidden: m.had_hidden_contact,
      author: { id: m.author_id, fullName: m.full_name },
      createdAt: m.created_at,
    })),
  });
}));

router.post("/:inquiryId/messages", asyncRoute(async (request, response) => {
  const inquiryId = requireUuid(request.params.inquiryId, "inquiryId");
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["body"]);

  const message = await withTransaction(async (client) => {
    const row = await loadInquiry(client, inquiryId, request.authUser, { lock: true });
    if (row.buyer_id !== request.authUser.id && row.farmer_id !== request.authUser.id) {
      throw new HttpError(403, "Only the buyer and the farmer can write here.");
    }
    const saved = await addMessage(client, row, request.authUser.id, body.body);
    const recipient = row.farmer_id === request.authUser.id ? row.buyer_id : row.farmer_id;
    await notify(client, {
      userId: recipient,
      type: "inquiry.reply",
      params: { crop: row.crop_name, name: request.authUser.full_name, preview: preview(saved.body) },
      data: { inquiryId, listingId: row.listing_id },
    });
    return saved;
  });
  response.status(201).json({ message });
}));

export default router;
