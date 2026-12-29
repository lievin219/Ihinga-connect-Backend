import { randomUUID } from "node:crypto";
import { Router } from "express";
import { pool, withTransaction } from "../db.js";
import { asyncRoute } from "../http.js";
import { authenticate, requireRole } from "../auth/middleware.js";
import { HttpError } from "../auth/errors.js";
import { resolveDistrict } from "../lib/districts.js";
import {
  optionalDecimal,
  optionalText,
  parsePagination,
  rejectUnknownFields,
  requireBoolean,
  requireDate,
  requireEnum,
  requireInteger,
  requireObject,
  requireText,
  requireUuid,
} from "../lib/validation.js";
import { notify, scheduleSmsFlush } from "../notifications/service.js";
import { askQuestion, escalateQuestion } from "./service.js";
import pestsRouter from "./pests.js";

const router = Router();
const TOPICS = ["planting", "fertilizer", "pests", "disease", "harvest", "storage", "marketing", "other"];
const CONTENT_EDITORS = ["agronomist", "admin"];
const ADVISERS = ["agronomist", "government_agent"];

router.use("/pests", pestsRouter);

function article(row, { full = true } = {}) {
  return {
    id: row.id,
    title: row.title,
    ...(full ? { body: row.body } : { excerpt: row.body.slice(0, 200) }),
    crop: row.crop,
    topic: row.topic,
    language: row.language,
    keywords: row.keywords,
    status: row.status,
    reviewed: row.reviewed_by !== null,
    publishedAt: row.published_at,
    updatedAt: row.updated_at,
  };
}

function planting(row) {
  return {
    id: row.id,
    cropName: row.crop_name,
    plantedOn: row.planted_on,
    areaHectares: row.area_hectares,
    district: row.district,
    inputsUsed: row.inputs_used,
    notes: row.notes,
    status: row.status,
    harvestedOn: row.harvested_on,
    harvestQuantityKg: row.harvest_quantity_kg,
    createdAt: row.created_at,
  };
}

function question(row) {
  return {
    id: row.id,
    farmerId: row.farmer_id,
    cropName: row.crop_name,
    body: row.body,
    channel: row.channel,
    language: row.language,
    district: row.district,
    status: row.status,
    createdAt: row.created_at,
    escalatedAt: row.escalated_at,
    answeredAt: row.answered_at,
  };
}

function keywordList(value) {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value) || value.length > 20) {
    throw new HttpError(400, "keywords must be an array of at most 20 words.");
  }

  return value.map((word, index) => requireText(word, `keywords[${index}]`, { max: 40 }).toLowerCase());
}

// ---- Articles ----

router.get("/articles", asyncRoute(async (request, response) => {
  const { limit, offset } = parsePagination(request.query);
  const topic = request.query.topic ? requireEnum(request.query.topic, "topic", TOPICS) : null;
  const language = request.query.language ? requireEnum(request.query.language, "language", ["rw", "en"]) : null;
  const crop = request.query.crop ? requireText(request.query.crop, "crop", { max: 100 }) : null;
  const search = request.query.search ? requireText(request.query.search, "search", { max: 200 }) : null;
  const result = await pool.query(
    `SELECT * FROM advice_articles
     WHERE status = 'published'
       AND ($1::text IS NULL OR topic = $1)
       AND ($2::text IS NULL OR language = $2)
       AND ($3::text IS NULL OR crop IS NULL OR crop ILIKE $3)
       AND ($4::text IS NULL OR search_vector @@ websearch_to_tsquery('simple', $4))
     ORDER BY published_at DESC
     LIMIT $5 OFFSET $6`,
    [topic, language, crop, search, limit, offset],
  );
  response.json({ items: result.rows.map((row) => article(row, { full: false })), pagination: { limit, offset } });
}));

router.get("/articles/drafts", authenticate, requireRole(...CONTENT_EDITORS), asyncRoute(async (request, response) => {
  const result = await pool.query(
    "SELECT * FROM advice_articles WHERE status = 'draft' ORDER BY updated_at DESC LIMIT 200",
  );
  response.json({ items: result.rows.map((row) => article(row)) });
}));

router.get("/articles/:articleId", asyncRoute(async (request, response) => {
  const id = requireUuid(request.params.articleId, "articleId");
  const result = await pool.query("SELECT * FROM advice_articles WHERE id = $1 AND status = 'published'", [id]);
  if (result.rowCount === 0) {
    throw new HttpError(404, "Article not found.");
  }

  response.json({ article: article(result.rows[0]) });
}));

router.post("/articles", authenticate, requireRole(...CONTENT_EDITORS), asyncRoute(async (request, response) => {
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["title", "body", "crop", "topic", "language", "keywords"]);
  const result = await pool.query(
    `INSERT INTO advice_articles (id, title, body, crop, topic, language, keywords, author_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING *`,
    [
      randomUUID(),
      requireText(body.title, "title", { min: 3, max: 200 }),
      requireText(body.body, "body", { min: 10, max: 10000 }),
      optionalText(body.crop, "crop", { max: 100 }),
      requireEnum(body.topic, "topic", TOPICS),
      body.language === undefined ? "rw" : requireEnum(body.language, "language", ["rw", "en"]),
      keywordList(body.keywords),
      request.authUser.id,
    ],
  );
  response.status(201).json({ article: article(result.rows[0]) });
}));

// Editing a published article sends it back to draft so it is reviewed again.
router.patch("/articles/:articleId", authenticate, requireRole(...CONTENT_EDITORS), asyncRoute(async (request, response) => {
  const id = requireUuid(request.params.articleId, "articleId");
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["title", "body", "crop", "topic", "language", "keywords", "status"]);
  const updates = {};
  if (Object.hasOwn(body, "title")) updates.title = requireText(body.title, "title", { min: 3, max: 200 });
  if (Object.hasOwn(body, "body")) updates.body = requireText(body.body, "body", { min: 10, max: 10000 });
  if (Object.hasOwn(body, "crop")) updates.crop = optionalText(body.crop, "crop", { max: 100 });
  if (Object.hasOwn(body, "topic")) updates.topic = requireEnum(body.topic, "topic", TOPICS);
  if (Object.hasOwn(body, "language")) updates.language = requireEnum(body.language, "language", ["rw", "en"]);
  if (Object.hasOwn(body, "keywords")) updates.keywords = keywordList(body.keywords);
  if (Object.hasOwn(body, "status")) updates.status = requireEnum(body.status, "status", ["draft", "archived"]);
  const entries = Object.entries(updates);
  if (entries.length === 0) {
    throw new HttpError(400, "At least one article field is required.");
  }

  const current = await pool.query("SELECT status FROM advice_articles WHERE id = $1", [id]);
  if (current.rowCount === 0) {
    throw new HttpError(404, "Article not found.");
  }

  const contentChanged = entries.some(([field]) => field !== "status");
  if (contentChanged) {
    // Changed content must be reviewed again before it is shown to farmers.
    updates.status = updates.status ?? (current.rows[0].status === "published" ? "draft" : current.rows[0].status);
    updates.reviewed_by = null;
  }
  const columns = Object.entries(updates);
  const result = await pool.query(
    `UPDATE advice_articles
     SET ${columns.map(([field], index) => `${field} = $${index + 1}`).join(", ")}, updated_at = NOW()
     WHERE id = $${columns.length + 1}
     RETURNING *`,
    [...columns.map(([, value]) => value), id],
  );

  response.json({ article: article(result.rows[0]) });
}));

// An agronomist reviews and publishes. Authors cannot publish their own article unless they are an admin.
router.post("/articles/:articleId/publish", authenticate, requireRole(...CONTENT_EDITORS), asyncRoute(async (request, response) => {
  const id = requireUuid(request.params.articleId, "articleId");
  const current = await pool.query("SELECT author_id, status FROM advice_articles WHERE id = $1", [id]);
  if (current.rowCount === 0) {
    throw new HttpError(404, "Article not found.");
  }
  if (current.rows[0].author_id === request.authUser.id && request.authUser.role !== "admin") {
    throw new HttpError(403, "Another agronomist must review and publish your article.");
  }

  const result = await pool.query(
    `UPDATE advice_articles
     SET status = 'published', reviewed_by = $2, published_at = COALESCE(published_at, NOW()), updated_at = NOW()
     WHERE id = $1 RETURNING *`,
    [id, request.authUser.id],
  );
  response.json({ article: article(result.rows[0]) });
}));

// ---- Timed tips ----

router.get("/tips", authenticate, requireRole(...CONTENT_EDITORS), asyncRoute(async (request, response) => {
  const crop = request.query.crop ? requireText(request.query.crop, "crop", { max: 100 }) : null;
  const result = await pool.query(
    `SELECT * FROM crop_tips WHERE ($1::text IS NULL OR crop_name ILIKE $1)
     ORDER BY LOWER(crop_name), days_after_planting`,
    [crop],
  );
  response.json({
    items: result.rows.map((row) => ({
      id: row.id,
      cropName: row.crop_name,
      daysAfterPlanting: row.days_after_planting,
      messageRw: row.message_rw,
      messageEn: row.message_en,
      isActive: row.is_active,
    })),
  });
}));

router.post("/tips", authenticate, requireRole(...CONTENT_EDITORS), asyncRoute(async (request, response) => {
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["cropName", "daysAfterPlanting", "messageRw", "messageEn"]);
  const result = await pool.query(
    `INSERT INTO crop_tips (id, crop_name, days_after_planting, message_rw, message_en, created_by)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [
      randomUUID(),
      requireText(body.cropName, "cropName", { max: 100 }),
      requireInteger(body.daysAfterPlanting, "daysAfterPlanting", { min: 0, max: 365 }),
      requireText(body.messageRw, "messageRw", { min: 5, max: 300 }),
      requireText(body.messageEn, "messageEn", { min: 5, max: 300 }),
      request.authUser.id,
    ],
  );
  response.status(201).json({ id: result.rows[0].id });
}));

router.patch("/tips/:tipId", authenticate, requireRole(...CONTENT_EDITORS), asyncRoute(async (request, response) => {
  const id = requireUuid(request.params.tipId, "tipId");
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["isActive"]);
  const result = await pool.query(
    "UPDATE crop_tips SET is_active = $2 WHERE id = $1",
    [id, requireBoolean(body.isActive, "isActive")],
  );
  if (result.rowCount === 0) {
    throw new HttpError(404, "Tip not found.");
  }

  response.status(204).end();
}));

// ---- Plantings ----

router.get("/plantings/mine", authenticate, requireRole("farmer"), asyncRoute(async (request, response) => {
  const result = await pool.query(
    "SELECT * FROM plantings WHERE farmer_id = $1 ORDER BY planted_on DESC LIMIT 200",
    [request.authUser.id],
  );
  response.json({ items: result.rows.map(planting) });
}));

router.post("/plantings", authenticate, requireRole("farmer"), asyncRoute(async (request, response) => {
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["cropName", "plantedOn", "areaHectares", "district", "inputsUsed", "notes"]);
  const plantedOn = requireDate(body.plantedOn, "plantedOn");
  const today = new Date().toISOString().slice(0, 10);
  if (plantedOn > today) {
    throw new HttpError(400, "plantedOn cannot be in the future.");
  }

  const result = await pool.query(
    `INSERT INTO plantings (id, farmer_id, crop_name, planted_on, area_hectares, district, inputs_used, notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
    [
      randomUUID(),
      request.authUser.id,
      requireText(body.cropName, "cropName", { max: 100 }),
      plantedOn,
      optionalDecimal(body.areaHectares, "areaHectares"),
      await resolveDistrict(pool, body.district ?? request.authUser.district).catch(() => null),
      optionalText(body.inputsUsed, "inputsUsed", { max: 500 }),
      optionalText(body.notes, "notes", { max: 1000 }),
    ],
  );
  const upcoming = await pool.query(
    `SELECT days_after_planting, message_rw, message_en,
            TO_CHAR($2::date + days_after_planting, 'YYYY-MM-DD') AS due_on
     FROM crop_tips
     WHERE is_active = TRUE AND LOWER(crop_name) = LOWER($1) AND $2::date + days_after_planting >= CURRENT_DATE
     ORDER BY days_after_planting LIMIT 10`,
    [result.rows[0].crop_name, plantedOn],
  );
  response.status(201).json({
    planting: planting(result.rows[0]),
    upcomingTips: upcoming.rows.map((row) => ({
      dueOn: row.due_on,
      message: request.authUser.preferred_language === "en" ? row.message_en : row.message_rw,
    })),
  });
}));

router.patch("/plantings/:plantingId", authenticate, requireRole("farmer"), asyncRoute(async (request, response) => {
  const id = requireUuid(request.params.plantingId, "plantingId");
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["status", "harvestedOn", "harvestQuantityKg", "notes"]);
  const status = body.status === undefined ? null : requireEnum(body.status, "status", ["growing", "harvested", "failed"]);
  const result = await pool.query(
    `UPDATE plantings
     SET status = COALESCE($3, status),
         harvested_on = COALESCE($4::date, CASE WHEN $3 = 'harvested' THEN COALESCE(harvested_on, CURRENT_DATE) ELSE harvested_on END),
         harvest_quantity_kg = COALESCE($5, harvest_quantity_kg),
         notes = COALESCE($6, notes),
         updated_at = NOW()
     WHERE id = $1 AND farmer_id = $2
     RETURNING *`,
    [
      id,
      request.authUser.id,
      status,
      body.harvestedOn === undefined ? null : requireDate(body.harvestedOn, "harvestedOn"),
      optionalDecimal(body.harvestQuantityKg, "harvestQuantityKg"),
      optionalText(body.notes, "notes", { max: 1000 }),
    ],
  );
  if (result.rowCount === 0) {
    throw new HttpError(404, "Planting not found.");
  }

  response.json({ planting: planting(result.rows[0]) });
}));

// ---- Questions ----

router.post("/questions", authenticate, requireRole("farmer"), asyncRoute(async (request, response) => {
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["body", "cropName"]);
  const { question: created, matches } = await withTransaction(async (client) => askQuestion(client, {
    farmerId: request.authUser.id,
    body: requireText(body.body, "body", { min: 5, max: 2000 }),
    cropName: optionalText(body.cropName, "cropName", { max: 100 }),
    channel: "web",
    language: request.authUser.preferred_language,
    district: await resolveDistrict(client, request.authUser.district).catch(() => null),
  }));
  scheduleSmsFlush();
  response.status(201).json({
    question: question(created),
    suggestedArticles: matches.map((row) => ({ id: row.id, title: row.title, topic: row.topic, crop: row.crop })),
  });
}));

router.get("/questions/mine", authenticate, asyncRoute(async (request, response) => {
  const result = await pool.query(
    "SELECT * FROM questions WHERE farmer_id = $1 ORDER BY created_at DESC LIMIT 100",
    [request.authUser.id],
  );
  response.json({ items: result.rows.map(question) });
}));

router.get("/questions/queue", authenticate, requireRole(...ADVISERS, "admin"), asyncRoute(async (request, response) => {
  const { limit, offset } = parsePagination(request.query);
  const district = request.authUser.role === "government_agent" ? request.authUser.district : null;
  const result = await pool.query(
    `SELECT * FROM questions
     WHERE status = 'escalated' AND ($1::text IS NULL OR district = $1)
     ORDER BY escalated_at, id LIMIT $2 OFFSET $3`,
    [district, limit, offset],
  );
  response.json({ items: result.rows.map(question), pagination: { limit, offset } });
}));

router.get("/questions/:questionId", authenticate, asyncRoute(async (request, response) => {
  const id = requireUuid(request.params.questionId, "questionId");
  const result = await pool.query("SELECT * FROM questions WHERE id = $1", [id]);
  const row = result.rows[0];
  const user = request.authUser;
  if (!row || (row.farmer_id !== user.id && ![...ADVISERS, "admin"].includes(user.role))) {
    throw new HttpError(404, "Question not found.");
  }

  const [answers, suggestions] = await Promise.all([
    pool.query(
      `SELECT a.id, a.body, a.created_at, u.full_name, u.role
       FROM question_answers a JOIN users u ON u.id = a.author_id
       WHERE a.question_id = $1 ORDER BY a.created_at`,
      [id],
    ),
    pool.query(
      "SELECT * FROM advice_articles WHERE id = ANY($1) AND status = 'published'",
      [row.suggested_article_ids],
    ),
  ]);
  response.json({
    question: question(row),
    answers: answers.rows.map((a) => ({
      id: a.id, body: a.body, author: { fullName: a.full_name, role: a.role }, createdAt: a.created_at,
    })),
    suggestedArticles: suggestions.rows.map((a) => article(a)),
  });
}));

// The farmer says whether the suggested advice solved the problem; if not, an agronomist takes over.
router.post("/questions/:questionId/feedback", authenticate, requireRole("farmer"), asyncRoute(async (request, response) => {
  const id = requireUuid(request.params.questionId, "questionId");
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["resolved"]);
  const resolved = requireBoolean(body.resolved, "resolved");

  const updated = await withTransaction(async (client) => {
    const result = await client.query("SELECT * FROM questions WHERE id = $1 AND farmer_id = $2 FOR UPDATE", [id, request.authUser.id]);
    const row = result.rows[0];
    if (!row) {
      throw new HttpError(404, "Question not found.");
    }
    if (!["suggested", "answered"].includes(row.status)) {
      throw new HttpError(409, "This question is not waiting for your feedback.");
    }

    if (resolved) {
      await client.query("UPDATE questions SET status = 'resolved', updated_at = NOW() WHERE id = $1", [id]);
    } else {
      await escalateQuestion(client, row);
    }
    return (await client.query("SELECT * FROM questions WHERE id = $1", [id])).rows[0];
  });
  scheduleSmsFlush();
  response.json({ question: question(updated) });
}));

router.post("/questions/:questionId/answers", authenticate, requireRole(...ADVISERS), asyncRoute(async (request, response) => {
  const id = requireUuid(request.params.questionId, "questionId");
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["body"]);
  const answer = requireText(body.body, "body", { min: 2, max: 4000 });

  const updated = await withTransaction(async (client) => {
    const result = await client.query("SELECT * FROM questions WHERE id = $1 FOR UPDATE", [id]);
    const row = result.rows[0];
    if (!row) {
      throw new HttpError(404, "Question not found.");
    }
    if (["resolved", "closed"].includes(row.status)) {
      throw new HttpError(409, "This question is closed.");
    }

    await client.query(
      "INSERT INTO question_answers (id, question_id, author_id, body) VALUES ($1, $2, $3, $4)",
      [randomUUID(), id, request.authUser.id, answer],
    );
    await client.query(
      "UPDATE questions SET status = 'answered', answered_at = NOW(), updated_at = NOW() WHERE id = $1",
      [id],
    );
    await notify(client, {
      userId: row.farmer_id,
      type: "advice.answered",
      params: { answer: answer.length > 300 ? `${answer.slice(0, 297)}...` : answer },
      data: { questionId: id },
      sms: true,
    });
    return (await client.query("SELECT * FROM questions WHERE id = $1", [id])).rows[0];
  });
  scheduleSmsFlush();
  response.status(201).json({ question: question(updated) });
}));

export default router;
