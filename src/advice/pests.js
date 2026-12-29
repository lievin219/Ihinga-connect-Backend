import { randomUUID } from "node:crypto";
import { Router } from "express";
import { pool, withTransaction } from "../db.js";
import { asyncRoute } from "../http.js";
import { authenticate, requireRole } from "../auth/middleware.js";
import { HttpError } from "../auth/errors.js";
import { resolveDistrict } from "../lib/districts.js";
import { registerMessages } from "../lib/i18n.js";
import {
  optionalText, parsePagination, rejectUnknownFields, requireEnum, requireObject, requireText, requireUuid,
} from "../lib/validation.js";
import { notify, scheduleSmsFlush } from "../notifications/service.js";
import { validatePhotoReference } from "../uploads/routes.js";

registerMessages({
  en: {
    "pest.reported.title": "{kind} reported on {crop}",
    "pest.reported.body": "A farmer in {district} reported a {kind} on {crop}. {count} similar reports in the last 14 days.",
    "pest.alert.title": "Warning: {kind} on {crop} in {district}",
    "pest.alert.body": "Ihinga: {kind} on {crop} confirmed in {district}. {advice}",
    "pest.dismissed.title": "Your report on {crop} was checked",
    "pest.dismissed.body": "An agronomist checked your report. {note}",
    "pest.kind.pest": "pest",
    "pest.kind.disease": "disease",
    "pest.kind.other": "problem",
  },
  rw: {
    "pest.reported.title": "Hatanzwe raporo ya {kind} kuri {crop}",
    "pest.reported.body": "Umuhinzi wo mu karere ka {district} yatanze raporo ya {kind} kuri {crop}. Raporo {count} zisa mu minsi 14 ishize.",
    "pest.alert.title": "Iburira: {kind} kuri {crop} mu karere ka {district}",
    "pest.alert.body": "Ihinga: {kind} kuri {crop} byemejwe mu karere ka {district}. {advice}",
    "pest.dismissed.title": "Raporo yawe kuri {crop} yasuzumwe",
    "pest.dismissed.body": "Umuhanga mu buhinzi yasuzumye raporo yawe. {note}",
    "pest.kind.pest": "udukoko",
    "pest.kind.disease": "indwara",
    "pest.kind.other": "ikibazo",
  },
});

const KINDS = ["pest", "disease", "other"];
const REPORTERS = ["farmer", "agronomist", "government_agent"];
const REVIEWERS = ["agronomist", "government_agent", "admin"];
const NEARBY_DAYS = 14;

function report(row) {
  return {
    id: row.id,
    cropName: row.crop_name,
    kind: row.kind,
    description: row.description,
    district: row.district,
    sector: row.sector,
    channel: row.channel,
    photoUrl: row.photo_url,
    status: row.status,
    alertId: row.alert_id,
    reviewNote: row.review_note,
    reviewedAt: row.reviewed_at,
    reporter: row.reporter_name ? { id: row.reporter_id, fullName: row.reporter_name } : undefined,
    similarReports: row.similar_reports ?? undefined,
    createdAt: row.created_at,
  };
}

function pestAlert(row) {
  return {
    id: row.id,
    cropName: row.crop_name,
    kind: row.kind,
    district: row.district,
    advice: row.advice,
    farmersAlerted: row.farmers_alerted,
    createdAt: row.created_at,
  };
}

/** Records a report and tells the district's advisers. Shared by the API and the SMS command. */
export async function createPestReport(client, { reporterId, cropName, kind, description, district, sector, channel, photoUrl }) {
  const id = randomUUID();
  const inserted = await client.query(
    `INSERT INTO pest_reports (id, reporter_id, crop_name, kind, description, district, sector, channel, photo_url)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
    [id, reporterId, cropName, kind, description, district, sector ?? null, channel, photoUrl ?? null],
  );
  const similar = await client.query(
    `SELECT COUNT(*)::int AS count FROM pest_reports
     WHERE district = $1 AND LOWER(crop_name) = LOWER($2) AND created_at >= NOW() - make_interval(days => $3)`,
    [district, cropName, NEARBY_DAYS],
  );
  // Advisers working in the district; admins when there are none yet.
  let advisers = await client.query(
    "SELECT id FROM users WHERE role IN ('agronomist', 'government_agent') AND district = $1 AND is_active",
    [district],
  );
  if (advisers.rowCount === 0) {
    advisers = await client.query("SELECT id FROM users WHERE role = 'admin' AND is_active");
  }
  await notify(client, advisers.rows.filter((row) => row.id !== reporterId).map((row) => ({
    userId: row.id,
    type: "pest.reported",
    params: { crop: cropName, district, count: similar.rows[0].count },
    localizedParams: { kind: `pest.kind.${kind}` },
    data: { pestReportId: id },
  })));
  return report(inserted.rows[0]);
}

const router = Router();

// Confirmed warnings from the last 60 days. Public, like market prices.
router.get("/alerts", asyncRoute(async (request, response) => {
  const district = request.query.district ? await resolveDistrict(pool, request.query.district) : null;
  const crop = request.query.crop ? requireText(request.query.crop, "crop", { max: 100 }) : null;
  const result = await pool.query(
    `SELECT * FROM pest_alerts
     WHERE created_at >= NOW() - INTERVAL '60 days'
       AND ($1::text IS NULL OR district = $1)
       AND ($2::text IS NULL OR LOWER(crop_name) = LOWER($2))
     ORDER BY created_at DESC LIMIT 50`,
    [district, crop],
  );
  response.json({ items: result.rows.map(pestAlert) });
}));

router.use(authenticate);

router.post("/", requireRole(...REPORTERS), asyncRoute(async (request, response) => {
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["cropName", "kind", "description", "district", "sector", "photoUrl"]);
  const values = {
    cropName: requireText(body.cropName, "cropName", { max: 100 }),
    kind: requireEnum(body.kind, "kind", KINDS),
    description: requireText(body.description, "description", { min: 5, max: 1000 }),
    district: await resolveDistrict(pool, body.district ?? request.authUser.district),
    sector: optionalText(body.sector, "sector", { max: 100 }) ?? request.authUser.sector,
    photoUrl: await validatePhotoReference(pool, body.photoUrl, request.authUser.id),
  };
  const created = await withTransaction((client) => createPestReport(client, {
    ...values, reporterId: request.authUser.id, channel: "web",
  }));
  response.status(201).json({ report: created });
}));

router.get("/mine", asyncRoute(async (request, response) => {
  const result = await pool.query(
    "SELECT * FROM pest_reports WHERE reporter_id = $1 ORDER BY created_at DESC LIMIT 50",
    [request.authUser.id],
  );
  response.json({ items: result.rows.map(report) });
}));

router.get("/queue", requireRole(...REVIEWERS), asyncRoute(async (request, response) => {
  const { limit, offset } = parsePagination(request.query, { defaultLimit: 30 });
  const status = request.query.status ? requireEnum(request.query.status, "status", ["new", "confirmed", "dismissed"]) : "new";
  const district = request.query.district ? await resolveDistrict(pool, request.query.district) : null;
  const result = await pool.query(
    `SELECT r.*, u.full_name AS reporter_name,
            (SELECT COUNT(*)::int FROM pest_reports s
             WHERE s.district = r.district AND LOWER(s.crop_name) = LOWER(r.crop_name)
               AND s.created_at BETWEEN r.created_at - make_interval(days => $5) AND r.created_at + make_interval(days => $5)) AS similar_reports
     FROM pest_reports r JOIN users u ON u.id = r.reporter_id
     WHERE r.status = $1 AND ($2::text IS NULL OR r.district = $2)
     ORDER BY r.created_at DESC LIMIT $3 OFFSET $4`,
    [status, district, limit, offset, NEARBY_DAYS],
  );
  response.json({ items: result.rows.map(report), pagination: { limit, offset } });
}));

/**
 * Confirming creates a warning for the crop in the district and texts farmers growing it there,
 * along with everyone who reported it recently. Their open reports are confirmed together.
 */
router.post("/:reportId/review", requireRole(...REVIEWERS), asyncRoute(async (request, response) => {
  const reportId = requireUuid(request.params.reportId, "reportId");
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["decision", "advice", "note"]);
  const decision = requireEnum(body.decision, "decision", ["confirmed", "dismissed"]);
  const advice = decision === "confirmed" ? requireText(body.advice, "advice", { min: 5, max: 300 }) : null;
  const note = optionalText(body.note, "note", { max: 500 });

  const result = await withTransaction(async (client) => {
    const found = await client.query("SELECT * FROM pest_reports WHERE id = $1 FOR UPDATE", [reportId]);
    const current = found.rows[0];
    if (!current) {
      throw new HttpError(404, "Report not found.");
    }
    if (current.status !== "new") {
      throw new HttpError(409, "This report was already reviewed.");
    }

    if (decision === "dismissed") {
      const updated = await client.query(
        `UPDATE pest_reports SET status = 'dismissed', review_note = $2, reviewed_by = $3, reviewed_at = NOW()
         WHERE id = $1 RETURNING *`,
        [reportId, note, request.authUser.id],
      );
      await notify(client, {
        userId: current.reporter_id,
        type: "pest.dismissed",
        params: { crop: current.crop_name, note: note ?? "" },
        data: { pestReportId: reportId },
      });
      return { report: report(updated.rows[0]), alert: null };
    }

    const alertId = randomUUID();
    await client.query(
      `INSERT INTO pest_alerts (id, crop_name, kind, district, advice, confirmed_by)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [alertId, current.crop_name, current.kind, current.district, advice, request.authUser.id],
    );
    const reports = await client.query(
      `UPDATE pest_reports
       SET status = 'confirmed', alert_id = $1, review_note = $2, reviewed_by = $3, reviewed_at = NOW()
       WHERE (id = $4 OR (status = 'new' AND district = $5 AND LOWER(crop_name) = LOWER($6)
                          AND created_at >= NOW() - make_interval(days => $7)))
       RETURNING id, reporter_id`,
      [alertId, note, request.authUser.id, reportId, current.district, current.crop_name, NEARBY_DAYS],
    );
    const growers = await client.query(
      `SELECT DISTINCT p.farmer_id AS id
       FROM plantings p JOIN users u ON u.id = p.farmer_id AND u.is_active
       WHERE p.status = 'growing' AND LOWER(p.crop_name) = LOWER($1) AND COALESCE(p.district, u.district) = $2`,
      [current.crop_name, current.district],
    );
    const recipients = [...new Set([...growers.rows.map((r) => r.id), ...reports.rows.map((r) => r.reporter_id)])];
    await notify(client, recipients.map((userId) => ({
      userId,
      type: "pest.alert",
      params: { crop: current.crop_name, district: current.district, advice },
      localizedParams: { kind: `pest.kind.${current.kind}` },
      data: { pestAlertId: alertId },
      sms: true,
    })));
    const saved = await client.query(
      "UPDATE pest_alerts SET farmers_alerted = $2 WHERE id = $1 RETURNING *",
      [alertId, recipients.length],
    );
    const updated = await client.query("SELECT * FROM pest_reports WHERE id = $1", [reportId]);
    return { report: report(updated.rows[0]), alert: pestAlert(saved.rows[0]), confirmedReports: reports.rowCount };
  });
  if (result.alert) scheduleSmsFlush();
  response.json(result);
}));

export default router;
