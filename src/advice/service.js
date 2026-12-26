import { randomUUID } from "node:crypto";
import { registerMessages } from "../lib/i18n.js";
import { notify } from "../notifications/service.js";

registerMessages({
  en: {
    "advice.suggested.title": "Advice for your question",
    "advice.suggested.body": "We found agronomist-reviewed advice: {titles}. Open Ihinga to read it, or ask for an agronomist.",
    "advice.escalated.title": "Question sent to an agronomist",
    "advice.escalated.body": "An agronomist will answer your question soon.",
    "advice.answered.title": "Your question was answered",
    "advice.answered.body": "Agronomist: {answer}",
    "advice.queue.title": "New farmer question",
    "advice.queue.body": "A farmer in {district} asked about {crop}: {question}",
  },
  rw: {
    "advice.suggested.title": "Inama ku kibazo cyawe",
    "advice.suggested.body": "Twabonye inama zemejwe n'abahanga mu buhinzi: {titles}. Fungura Ihinga uzisome, cyangwa usabe umujyanama.",
    "advice.escalated.title": "Ikibazo cyoherejwe ku mujyanama",
    "advice.escalated.body": "Umujyanama mu buhinzi azagusubiza vuba.",
    "advice.answered.title": "Ikibazo cyawe cyasubijwe",
    "advice.answered.body": "Umujyanama: {answer}",
    "advice.queue.title": "Ikibazo gishya cy'umuhinzi",
    "advice.queue.body": "Umuhinzi wo mu karere ka {district} yabajije kuri {crop}: {question}",
  },
});

/** Minimum full-text rank for an article to be suggested instead of asking a person. */
function matchThreshold() {
  const value = Number(process.env.ADVICE_MATCH_THRESHOLD ?? 0.3);
  return Number.isFinite(value) && value > 0 ? value : 0.3;
}

// Common English words that would otherwise match almost every article.
// Kinyarwanda stopwords should be added by the Kinyarwanda content specialist.
const STOPWORDS = new Set([
  "the", "and", "are", "what", "how", "why", "when", "who", "can", "for", "with", "this", "that",
  "have", "has", "from", "our", "your", "does", "should", "will", "not", "but", "they", "them",
  "there", "then", "which", "was", "were", "been", "into", "about", "keep", "get",
]);

/** Meaningful words of three or more letters, joined as an OR query for to_tsquery. */
export function toOrQuery(text) {
  const words = [...new Set(
    text.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/)
      .filter((word) => word.length >= 3 && !STOPWORDS.has(word)),
  )].slice(0, 30);
  return words.length === 0 ? null : words.join(" | ");
}

export async function findMatchingArticles(db, { text, crop = null, language = null, limit = 3 }) {
  const query = toOrQuery(`${text} ${crop ?? ""}`);
  if (!query) {
    return [];
  }

  const result = await db.query(
    `SELECT id, title, crop, topic, language,
            ts_rank(search_vector, to_tsquery('simple', $1)) AS rank
     FROM advice_articles
     WHERE status = 'published'
       AND search_vector @@ to_tsquery('simple', $1)
       AND ($2::text IS NULL OR crop IS NULL OR crop ILIKE $2)
     ORDER BY (language = COALESCE($3, language)) DESC, rank DESC
     LIMIT $4`,
    [query, crop, language, limit],
  );
  return result.rows.map((row) => ({ ...row, rank: Number(row.rank) }));
}

async function notifyAdvisers(db, question) {
  const advisers = await db.query(
    `SELECT id FROM users
     WHERE is_active = TRUE AND (role = 'agronomist' OR (role = 'government_agent' AND district = $1))
     LIMIT 50`,
    [question.district],
  );
  await notify(db, advisers.rows.map((row) => ({
    userId: row.id,
    type: "advice.queue",
    params: {
      district: question.district ?? "?",
      crop: question.crop_name ?? "-",
      question: question.body.slice(0, 80),
    },
    data: { questionId: question.id },
  })));
}

export async function escalateQuestion(db, question) {
  await db.query(
    `UPDATE questions SET status = 'escalated', escalated_at = NOW(), updated_at = NOW() WHERE id = $1`,
    [question.id],
  );
  await notify(db, {
    userId: question.farmer_id,
    type: "advice.escalated",
    data: { questionId: question.id },
    sms: question.channel !== "web",
  });
  await notifyAdvisers(db, question);
}

/**
 * Records a farmer's question. Confident matches with reviewed articles are suggested at once;
 * otherwise the question goes to the agronomist queue. Used by the web API, SMS and USSD.
 */
export async function askQuestion(db, { farmerId, body, cropName = null, channel = "web", language = "rw", district = null }) {
  const id = randomUUID();
  const matches = (await findMatchingArticles(db, { text: body, crop: cropName, language }))
    .filter((article) => article.rank >= matchThreshold());

  const inserted = await db.query(
    `INSERT INTO questions (id, farmer_id, crop_name, body, channel, language, district, status, suggested_article_ids)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING *`,
    [id, farmerId, cropName, body, channel, language, district,
      matches.length > 0 ? "suggested" : "escalated", matches.map((article) => article.id)],
  );
  const question = inserted.rows[0];

  if (matches.length > 0) {
    await notify(db, {
      userId: farmerId,
      type: "advice.suggested",
      params: { titles: matches.map((article) => article.title).join("; ").slice(0, 100) },
      data: { questionId: id },
      sms: channel !== "web",
    });
  } else {
    await escalateQuestion(db, question);
  }

  return { question: (await db.query("SELECT * FROM questions WHERE id = $1", [id])).rows[0], matches };
}

/** Sends crop-calendar tips that are due for growing plantings. Tips more than 3 days late are skipped. */
export async function sendDueTips(db) {
  const due = await db.query(
    `SELECT p.id AS planting_id, p.farmer_id, t.id AS tip_id, t.message_rw, t.message_en, p.crop_name
     FROM plantings p
     JOIN crop_tips t ON LOWER(t.crop_name) = LOWER(p.crop_name) AND t.is_active = TRUE
     JOIN users u ON u.id = p.farmer_id AND u.is_active = TRUE
     WHERE p.status = 'growing'
       AND t.days_after_planting <= CURRENT_DATE - p.planted_on
       AND t.days_after_planting >= CURRENT_DATE - p.planted_on - 3
       AND NOT EXISTS (SELECT 1 FROM tip_deliveries d WHERE d.planting_id = p.id AND d.tip_id = t.id)
     LIMIT 1000`,
  );

  for (const row of due.rows) {
    await db.query(
      "INSERT INTO tip_deliveries (planting_id, tip_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
      [row.planting_id, row.tip_id],
    );
    await notify(db, {
      userId: row.farmer_id,
      type: "advice.tip",
      localized: {
        rw: { title: `Inama: ${row.crop_name}`, body: row.message_rw },
        en: { title: `Tip: ${row.crop_name}`, body: row.message_en },
      },
      data: { plantingId: row.planting_id, tipId: row.tip_id },
      sms: true,
    });
  }

  return due.rowCount;
}
